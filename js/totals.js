// T-010: 月額合計の2モードとトライアル増額の表示。ctx.els.totals に描画する
//
// 方針（チケット T-010 / requirements 1-6・1-3・1-2・1-10 / 1-1-b）:
//   - 金額の集計は純粋関数（monthlyNormalized / thisMonthDue / upcomingTrialIncrease /
//     buildTotalsViewModel）に閉じ込め、DOM に触る範囲は「出来上がった文字列を並べる」だけにする
//   - 当月判定とトライアル判定は js/dates.js の isDueInMonth / isTrial をそのまま使う。
//     繰り越し（requirements 1-10）もトライアルの境界もここで再実装しない。
//     保存フラグ（トライアル中の真偽）やアンカーを直接見ない。トライアル中かどうかは
//     「今日 < トライアル終了日」の計算で決まるので、終了日を過ぎた項目はPOの操作なしに合計へ入る
//   - 「今月の支払額」は、支払い済みの分も含めた今月の総額（裁定#112 / T-019）。
//     登録内容からの計算であって、支払いの記録ではない（裁定#114）
//   - 金額は日本円のみ（requirements 1-1-b / PO決定 2026-12-13）。通貨換算も外部参照もしない。
//     入力値は「請求される税込額」（requirements 1-2）なので、税の内訳計算もしない
//   - 今日の日付は描画のたびに読み直し、純粋関数には引数で渡す（裁定#76）。
//     可視に戻ったとき（visibilitychange）も描き直す。純粋関数側は時計もタイムゾーンも読まない
//   - 枠は現地日付（端末の暦日 / 裁定#75）。toISOString() の先頭10文字は「今日」にしない
//   - ctx.els.totals の hidden 属性とインラインの display には触らない。
//     ホーム画面追加前のゲート（T-008 / 裁定#52）がこの要素を隠すので、
//     描画のために隠しを解除すると「入力させない」という前提を破る
//   - 画面モジュール同士は import しない（裁定#78）。'\u00A5' 付きの整形はこのファイルで持つ
//
// 端数の扱い（このファイルの1箇所で決める / チケット「計算の仕様」）:
//   - 平準化した月額は、月額と年額を**整数のまま別々に足し、最後に1回だけ割って丸める**
//     （Math.round((月額の合計 * 12 + 年額の合計) / 12)）。
//     各件を丸めてから足すと、年額100が3件で 8 + 8 + 8 = 24 になり、実際の年額合計（300円 = 月25円）
//     と1円ずれる。合計後に丸めれば 300 / 12 = 25 になり、ずれは合計で最大0.5円に収まる。
//     1件ずつ12で割った小数を足すのも不可。誤差がたまり、年額 14460 + 18460 + 9350
//     （42270 / 12 = 3522.5 → 3523）が 3522.4999... になって 3522 に倒れる（波8レビュー M3）
//   - Math.round は「.5 を大きい側へ」倒す（金額は0以上の整数なので、負数側の丸め方は問題にならない）。
//     floor / ceil / trunc ではなく四捨五入なのは、平準化した月額が「実力値の目安」であり、
//     上にも下にも寄せない値が目的だから（requirements 1-6 (a)）
//   - 今月の支払額（b）は請求される整数の金額をそのまま足すので端数が出ない。丸めを通さない
//   - 「来月から増える額」も (a) と同じ平準化・同じ丸め方にそろえる（モード間で読み替えが起きないように）

import { isDueInMonth, isTrial } from './dates.js';

// 画面に出す固定文字列。ここを変えるとボタンの文言と見出しが同時に変わる
const LABEL_NORMALIZED = '平準化した月額';
const LABEL_THIS_MONTH = '今月の支払額';
const TRIAL_HEAD = '来月から増える額: ';
const TRIAL_COUNT_HEAD = '（トライアル';
const TRIAL_COUNT_TAIL = '件）';

// モードの識別子。未知の値は 'normalized' として扱う（チケット「計算の仕様」）
const MODE_NORMALIZED = 'normalized';
const MODE_THIS_MONTH = 'thisMonth';

// 通貨記号は U+00A5（半角）。全角の U+FFE5 と見分けがつかなくなるのでエスケープで書く
const YEN = '\u00A5';
// 3桁区切り。Intl に頼らず自前で区切る（結果を固定するため）
const GROUP_SIZE = 3;
const GROUP_SEPARATOR = ',';

// 年額を平準化するときの割る数。requirements 1-6 (a) の「年額を12で割って足す」
const MONTHS_PER_YEAR = 12;

const STATUS_ACTIVE = 'active';
const CYCLE_MONTHLY = 'monthly';
const CYCLE_YEARLY = 'yearly';

// イベント規約（T-001 で確定）
const EVENT_CHANGED = 'subscan:changed';
// 背面から戻った時点が requirements 1-10 の「開いた時点」にあたる（裁定#76）
const EVENT_VISIBILITY = 'visibilitychange';
// visibilitychange は隠れた側でも飛ぶ。doc の状態を見て可視の側だけ描き直す
const VISIBILITY_HIDDEN = 'hidden';

// --- 小さな純粋ヘルパー ---

function isNil(value) {
  return value === null || value === undefined;
}

// オブジェクト以外（null / 配列 / 文字列 / undefined）は空オブジェクトに倒す。
// 呼び出し側が何を渡しても参照で落ちないようにするための入口
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// 金額として足してよい値だけを通す。壊れた1件で画面全体を落とさない（裁定#60）ので、
// 整数でないものは「0円として扱う」のではなく、加算の対象から外す
function amountOf(item) {
  const amount = plainObject(item).amount;
  if (typeof amount !== 'number' || !Number.isInteger(amount)) return null;
  return amount;
}

// 1桁ずつ見て区切りを挟む。正規表現にしないのは、桁数の境目を目で追えるようにするため
function groupDigits(digits) {
  let out = '';
  for (let i = 0; i < digits.length; i += 1) {
    const remaining = digits.length - i - 1;
    out += digits[i];
    if (remaining > 0 && remaining % GROUP_SIZE === 0) out += GROUP_SEPARATOR;
  }
  return out;
}

// '\u00A5' + 3桁区切りの形。整数以外（null / 文字列 / 小数 / NaN）は空文字にする
export function formatAmount(amount) {
  if (typeof amount !== 'number' || !Number.isInteger(amount)) return '';
  const sign = amount < 0 ? '-' : '';
  return sign + YEN + groupDigits(String(Math.abs(amount)));
}

// 合計の対象かどうか。有効（active）で、かつトライアル中でないもの。
// トライアル中は (a)(b) どちらの合計にも入れず「来月から増える額」へ回す（requirements 1-3）
function countsInTotal(item, todayISO) {
  if (plainObject(item).status !== STATUS_ACTIVE) return false;
  return !isTrial(item, todayISO);
}

// 「来月から増える額」の対象。有効（active）で、かつトライアル中のもの
function countsInTrial(item, todayISO) {
  if (plainObject(item).status !== STATUS_ACTIVE) return false;
  return isTrial(item, todayISO);
}

// 月額と年額を整数のまま別々に足し、最後に1回だけ割って四捨五入する（上の「端数の扱い」）。
// 1件ずつ丸めてから足す形に変えると、年額100が3件で24になる。
// サイクルが列挙値でないものは対象外。'Monthly' のような想定外の値を monthly へ寄せない（裁定#59 の向き）
function sumNormalized(items, todayISO, include) {
  let monthlyTotal = 0;
  let yearlyTotal = 0;
  for (const item of asArray(items)) {
    if (!include(item, todayISO)) continue;
    const amount = amountOf(item);
    if (amount === null) continue;
    const cycle = plainObject(item).cycle;
    if (cycle === CYCLE_MONTHLY) monthlyTotal += amount;
    else if (cycle === CYCLE_YEARLY) yearlyTotal += amount;
  }
  return Math.round((monthlyTotal * MONTHS_PER_YEAR + yearlyTotal) / MONTHS_PER_YEAR);
}

// (a) 平準化した月額。年額は12か月で割った分として入れる（requirements 1-6）
export function monthlyNormalized(items, todayISO) {
  return sumNormalized(items, todayISO, countsInTotal);
}

// todayISO の月の1日。文字列でなければ '' を返す（isDueInMonth が不正な日付として false にする）
function firstDayOfMonth(todayISO) {
  return typeof todayISO === 'string' ? todayISO.slice(0, 8) + '01' : '';
}

// (b) 今月の支払額。更新日が当月にある分を、支払い済みかどうかもサイクルも問わず足す
// （requirements 1-6 / 裁定#112）。
// 当月かどうかの判定は js/dates.js の isDueInMonth が正。今日ではなく当月1日を渡すので、
// 「1日以降で最初の更新日」が当月かどうかを見ることになり、更新日が今日より前でも入る（裁定#113）。
// 停止・トライアルの判定は今日のまま。保存されたアンカーをここで見ない
export function thisMonthDue(items, todayISO) {
  const monthStartISO = firstDayOfMonth(todayISO);
  let total = 0;
  for (const item of asArray(items)) {
    if (!countsInTotal(item, todayISO)) continue;
    if (!isDueInMonth(item, monthStartISO)) continue;
    const amount = amountOf(item);
    if (amount === null) continue;
    // 請求される整数の金額をそのまま足す。端数が出ないので丸めを通さない
    total += amount;
  }
  return total;
}

// トライアル中のぶんを (a) と同じ平準化で足した「来月から増える額」（requirements 1-3）
export function upcomingTrialIncrease(items, todayISO) {
  return sumNormalized(items, todayISO, countsInTrial);
}

// 「来月から増える額」の件数。金額が壊れていても件数には数える
// （合計に出ない項目が0件と表示されると、何件あるのかが分からなくなるため）
function trialCount(items, todayISO) {
  let count = 0;
  for (const item of asArray(items)) {
    if (countsInTrial(item, todayISO)) count += 1;
  }
  return count;
}

// 未知の mode は 'normalized' として扱う
function normalizeMode(mode) {
  return mode === MODE_THIS_MONTH ? MODE_THIS_MONTH : MODE_NORMALIZED;
}

// 画面に出す文字列までここで作り切る。入力配列とその要素は書き換えない
export function buildTotalsViewModel(items, todayISO, mode) {
  const current = normalizeMode(mode);
  const amount =
    current === MODE_THIS_MONTH ? thisMonthDue(items, todayISO) : monthlyNormalized(items, todayISO);
  const trialAmount = upcomingTrialIncrease(items, todayISO);
  const count = trialCount(items, todayISO);
  return {
    mode: current,
    label: current === MODE_THIS_MONTH ? LABEL_THIS_MONTH : LABEL_NORMALIZED,
    amount,
    amountLabel: formatAmount(amount),
    trialAmount,
    // 0件なら行自体を出さない（出す中身があるときだけの枠 / T-007 と同じ流儀）
    trialLabel:
      count === 0
        ? ''
        : TRIAL_HEAD + formatAmount(trialAmount) + TRIAL_COUNT_HEAD + String(count) + TRIAL_COUNT_TAIL,
  };
}

// --- 今日の日付 ---

function pad(value, width) {
  return String(value).padStart(width, '0');
}

const YEAR_WIDTH = 4;
const PART_WIDTH = 2;

// ローカル日付を 'YYYY-MM-DD' にする（裁定#75）。UTCへ寄せると日本時間の午前9時前が前日になる
export function toTodayISO(date) {
  if (isNil(date) || typeof date.getFullYear !== 'function') return '';
  const value = date.getTime();
  if (typeof value === 'number' && Number.isNaN(value)) return '';
  return (
    pad(date.getFullYear(), YEAR_WIDTH) +
    '-' +
    pad(date.getMonth() + 1, PART_WIDTH) +
    '-' +
    pad(date.getDate(), PART_WIDTH)
  );
}

function defaultTodayISO() {
  return toTodayISO(new Date());
}

// --- DOM ---

function createNode(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className !== undefined && className !== '') node.className = className;
  if (text !== undefined && text !== '') node.textContent = String(text);
  return node;
}

// 中身だけ入れ替える。hidden 属性とインラインの display には触らない（T-008 が隠した状態を壊さない）
function clearChildren(el) {
  if (!isNil(el) && typeof el.innerHTML === 'string') el.innerHTML = '';
}

// --- 初期化 ---

// 第2・第3引数は裁定#46（既定値つきの追加引数と戻り値を持ってよい）に沿ったテスト用の差し替え口。
// app.js は init(ctx) の1引数で呼び、戻り値は使わない
export function init(ctx, doc = globalThis.document, todayFn = defaultTodayISO) {
  const context = plainObject(ctx);
  const els = plainObject(context.els);
  const root = els.totals;
  if (isNil(root)) return null;
  if (isNil(doc) || typeof doc.createElement !== 'function') return null;

  const store = plainObject(context.store);
  // 今日の日付は描画のたびに読み直す（裁定#76）。init で1回だけ取ると、
  // ホーム画面から開いた PWA が常駐したまま日付が変わったとき、前日の基準で合計し続ける。
  // 1回の描画の中では1回しか読まない（2つのモードと増額が同じ日付でそろう）
  const readToday = typeof todayFn === 'function' ? () => String(todayFn()) : defaultTodayISO;

  // 選択中のモードはメモリ上だけで持つ（localStorage に保存しない / チケット「表示」）
  let mode = MODE_NORMALIZED;
  let lastModel = null;
  let lastTodayISO = '';

  function readItems() {
    if (typeof store.listAll !== 'function') return [];
    const list = store.listAll();
    return Array.isArray(list) ? list : [];
  }

  function buildModeButton(target, text, isCurrent) {
    // type を明示する。form 要素の中に置かれても送信ボタンにならない（裁定#62 と同じ向き）
    const button = createNode(doc, 'button', 'totals-mode', text);
    button.setAttribute('type', 'button');
    // 選択中は色だけに頼らず、支援技術にも状態を渡す（裁定#111 の向き）
    button.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
    if (isCurrent) button.className = 'totals-mode totals-mode-on';
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', () => {
        mode = target;
        render();
      });
    }
    return button;
  }

  function render() {
    const todayISO = readToday();
    lastTodayISO = todayISO;
    const model = buildTotalsViewModel(readItems(), todayISO, mode);
    lastModel = model;

    clearChildren(root);

    // どちらのモードの数字なのかを金額と同じ枠に並べて出す（ラベル無しの数字を作らない）
    const main = createNode(doc, 'div', 'totals-main', '');
    main.appendChild(createNode(doc, 'p', 'totals-label', model.label));
    main.appendChild(createNode(doc, 'p', 'totals-amount', model.amountLabel));
    root.appendChild(main);

    // 0件のときは行自体を出さない（空の行で余白だけが増えないように）
    if (model.trialLabel !== '') {
      root.appendChild(createNode(doc, 'p', 'totals-trial', model.trialLabel));
    }

    const modes = createNode(doc, 'div', 'totals-modes', '');
    modes.appendChild(
      buildModeButton(MODE_NORMALIZED, LABEL_NORMALIZED, model.mode === MODE_NORMALIZED),
    );
    modes.appendChild(
      buildModeButton(MODE_THIS_MONTH, LABEL_THIS_MONTH, model.mode === MODE_THIS_MONTH),
    );
    root.appendChild(modes);

    return model;
  }

  const onChanged = () => render();
  // 可視に戻ったときだけ描き直す。隠れた側では何もしない
  const onVisibilityChange = () => {
    if (doc.visibilityState === VISIBILITY_HIDDEN) return;
    render();
  };

  // addEventListener が無い環境では付けない（起動を止めない / 裁定#44）
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener(EVENT_CHANGED, onChanged);
    doc.addEventListener(EVENT_VISIBILITY, onVisibilityChange);
  }

  render();

  return {
    todayISO: () => lastTodayISO,
    mode: () => mode,
    render,
    onChanged,
    onVisibilityChange,
    model: () => lastModel,
  };
}
