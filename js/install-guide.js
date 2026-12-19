// T-008: ホーム画面に追加されていないときはデータを入力させない
//
// なぜ必要か（根拠: docs/adr/0002-ios-data-persistence.md）:
//   1) ブラウザのタブで開いたままだと、一定期間操作がないとストレージが消える
//   2) ホーム画面アプリのデータはブラウザのデータと分離される
//      → ブラウザのタブで入力したデータはホーム画面アプリから見えない（移せない）
//   入力してから気づくと手遅れなので、入力させる前に止めて手順を案内する。
//   条件は「ホーム画面のアイコンから開いているか」だけで、ブラウザの種類は条件ではない
//   （iOS 16.4 以降は他社ブラウザも「ホーム画面に追加」を提供でき、同じ共有シートが開く / 裁定#98）。
//
// 設計方針:
//   - ブラウザAPIに触る部分を最小にし、判定・文言の組み立ては純粋関数として export する
//     （テストはスタブに頼らず純粋関数を直接検証できる）
//   - APIを読めない環境（古いブラウザ / Node）では「判定不能 = block」に倒す
//     （安全側。入力させないことが目的なので、誤って通すより誤って止める方を選ぶ）
//   - パソコンで「アプリとしてインストール」した場合はスタンドアロン判定が真になり pass する。
//     これは受容された挙動で、OSやブラウザの種類で分岐して塞がない（裁定#99）。
//     ただしそのデータはiPhoneからは見えないので、案内文（gate__pc）でその事実を伝える
//   - OSやブラウザの種類で分岐しない。ホーム画面から起動していなければ常に block
//   - 例外が出ても起動を止めない（app.js は init を最初に呼ぶので、投げると後続の init が全部死ぬ）

// 隠す対象の ctx.els キー。この5つで固定する。
// installGate / backupBanner / toolsBackup は意図的に隠さない:
// ブラウザのタブで入力してしまったデータを JSON で救い出す導線を残すため。
const HIDDEN_TARGETS = ['totals', 'alerts', 'list', 'form', 'toolsIcs'];

const PERSIST_GRANTED = 'データ保存: 許可済み';
const PERSIST_DENIED = 'データ保存: 未許可（JSONの書き出しを忘れないでください）';

// ブラウザでは window、それ以外（テスト・Node）では globalThis を既定の参照先にする。
// 未宣言でも typeof は例外にならないので、この形で安全に見分けられる。
function defaultView() {
  if (typeof window === 'object' && window) return window;
  if (typeof globalThis === 'object' && globalThis) return globalThis;
  return undefined;
}

function resolveView(view) {
  const scope = view === undefined ? defaultView() : view;
  return scope && typeof scope === 'object' ? scope : undefined;
}

// 「ホーム画面（スタンドアロン）から起動しているか」。
// 判定材料は2つで、どちらかが真なら standalone とみなす:
//   - navigator.standalone === true … iOS Safari の独自プロパティ
//   - window.matchMedia('(display-mode: standalone)').matches … 標準のメディアクエリ
// どちらも読めなければ false（= 判定不能は安全側へ）。
export function isStandalone(view) {
  const scope = resolveView(view);
  if (!scope) return false;

  try {
    if (scope.navigator && scope.navigator.standalone === true) return true;
  } catch (e) {
    // プロパティの読み出し自体が失敗する環境では判定材料にしない
  }

  try {
    if (typeof scope.matchMedia === 'function') {
      const query = scope.matchMedia('(display-mode: standalone)');
      if (query && query.matches === true) return true;
    }
  } catch (e) {
    // matchMedia が投げる環境でも起動を止めない
  }

  return false;
}

// 純粋関数。standalone が「厳密に true」のときだけ通す。
// true 以外（undefined / null / false / 真値だが真偽値でない値 / 引数なし）はすべて block。
// 「ホーム画面に追加されていないのに入力できてしまう」状態を作らないため、
// 判定材料が信用できない形で来たら通さない。
export function gateDecision(input) {
  const standalone = input && typeof input === 'object' ? input.standalone : undefined;
  return standalone === true ? 'pass' : 'block';
}

// 純粋関数。block のときに hidden 属性を付ける ctx.els のキー一覧。
// 呼ぶたびに新しい配列を返す（呼び出し側の書き換えが次の呼び出しに波及しないため）。
export function hiddenTargets() {
  return HIDDEN_TARGETS.slice();
}

// 純粋関数。block のときに installGate へ描画する内容。
// すべて静的な文字列で、外部から受け取った値を一切埋め込まない。
export function gateHtml() {
  return [
    '<div class="gate">',
    '<h2 class="gate__title">このアプリはホーム画面に追加してから使ってください</h2>',
    '<p class="gate__lead">ホーム画面に追加しないまま使うと、入力したデータはあとで消えます。そのため、この画面では入力できないようにしています。</p>',
    '<ol class="gate__steps">',
    '<li>ブラウザの共有ボタン（四角から上向きの矢印）を押す。SafariでもChromeでもかまいません</li>',
    '<li>「ホーム画面に追加」を選ぶ</li>',
    '<li>追加されたアイコンから開く</li>',
    '</ol>',
    '<p class="gate__warn">警告: ブラウザのタブのまま入力したデータは、ホーム画面アプリからは見えません。必ずアイコンから開いて入力してください。</p>',
    '<p class="gate__rescue">すでにこの画面で入力してしまった場合は、下の「JSONを書き出す（ダウンロード）」で保存してから、ホーム画面アプリで読み込んでください。</p>',
    '<p class="gate__pc">パソコンのブラウザでも「アプリとしてインストール」すると、この案内は出ずに入力できてしまいます。ただしパソコンで入れたデータは、iPhoneからは見えません（あとから同期されることもありません）。パソコンで入れてしまったときは、パソコン側で「JSONを書き出す（ダウンロード）」を押して保存し、そのファイルをiPhoneのホーム画面アプリの「JSONを読み込む」から読み込んでください。ふだんの入力は、iPhoneのホーム画面アプリで行ってください。</p>',
    '</div>',
  ].join('');
}

// 純粋関数。永続化要求の結果を表す1行。
// 許可されたと確認できた場合（厳密に true）だけ「許可済み」。それ以外は「未許可」。
export function persistMessage(granted) {
  return granted === true ? PERSIST_GRANTED : PERSIST_DENIED;
}

// navigator.storage.persist() を要求する。
// 戻り値:
//   null            … APIが無い（何もしない。表示する結果が存在しない）
//   Promise<boolean>… 要求できた。許可されたかどうか（reject・例外・非真偽値は false 扱い）
export function requestPersist(view) {
  const scope = resolveView(view);
  if (!scope) return null;

  let persist;
  try {
    if (!scope.navigator || !scope.navigator.storage) return null;
    if (typeof scope.navigator.storage.persist !== 'function') return null;
    persist = scope.navigator.storage.persist;
  } catch (e) {
    return null;
  }

  try {
    const result = persist.call(scope.navigator.storage);
    return Promise.resolve(result).then(
      (granted) => granted === true,
      () => false,
    );
  } catch (e) {
    // APIはあるが呼び出しが失敗した。結果は「未許可」として扱う（バックアップを促す側に倒す）
    return Promise.resolve(false);
  }
}

// 永続化の結果を installGate 内の1行として表示する。
// 戻り値は表示が終わったことを示す Promise（APIが無ければ null）。
export function renderPersistLine(gate, view) {
  const pending = requestPersist(view);
  if (!pending) return null;
  return pending.then((granted) => {
    appendLine(gate, persistMessage(granted));
    return granted;
  });
}

function appendLine(gate, text) {
  if (!gate) return;
  const doc = gate.ownerDocument;
  if (!doc || typeof doc.createElement !== 'function') return;
  if (typeof gate.appendChild !== 'function') return;
  const line = doc.createElement('p');
  line.className = 'gate__persist';
  line.textContent = text;
  gate.appendChild(line);
}

// 要素を隠す。2段構えにする（裁定#52）:
//   1) hidden 属性 … チケットが要求する形。css/gate.css の [hidden] で display:none !important になる
//   2) インラインの display:none !important … 他のCSSが
//      `#form { display: block !important; }` のように id セレクタで打ち消すと、
//      属性セレクタ [hidden]（詳細度10）は id セレクタ（詳細度100）に**読み込み順を問わず負ける**。
//      インラインの !important はどのスタイルシートにも勝つので、これが最後の歯止めになる。
// 片方が失敗しても、もう片方は必ず試す（1要素の失敗で残りの要素を取りこぼさない）。
function hideElement(el) {
  try {
    if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
  } catch (e) {
    /* 属性を付けられなくても、インライン側は試す */
  }
  try {
    if (el.style && typeof el.style.setProperty === 'function') {
      el.style.setProperty('display', 'none', 'important');
    }
  } catch (e) {
    /* インラインを付けられなくても、属性側は済んでいる */
  }
}

function hideInputs(els) {
  for (const key of hiddenTargets()) {
    const el = els[key];
    if (el) hideElement(el);
  }
}

// app.js が最初に呼ぶ初期化。第2引数は判定の参照先（既定は window / globalThis）。
// 何が起きても throw しない（後続モジュールの init を止めないため）。
export function init(ctx, view) {
  const els = ctx && typeof ctx === 'object' && ctx.els && typeof ctx.els === 'object' ? ctx.els : {};
  const gate = els.installGate || null;
  const decision = gateDecision({ standalone: isStandalone(view) });

  if (decision === 'block') {
    // 入力を隠す方を先に行う。描画で失敗しても「入力できてしまう」状態を作らない。
    try {
      hideInputs(els);
    } catch (e) {
      /* hideElement が要素ごとに失敗を吸収するため通常ここには来ない。最後の歯止めとして残す */
    }
    try {
      if (gate && typeof gate.innerHTML === 'string') gate.innerHTML = gateHtml();
    } catch (e) {
      /* 描画に失敗しても起動を止めない */
    }
  }

  let persist = null;
  try {
    persist = renderPersistLine(gate, view);
    if (persist) persist = persist.catch(() => false);
  } catch (e) {
    persist = null;
  }

  return { decision, persist };
}
