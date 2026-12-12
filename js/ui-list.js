// T-007: 一覧と警告の表示。ctx.els.alerts と ctx.els.list に描画する
//
// 方針（チケット T-007 / requirements 1-4・1-5・1-8・1-10）:
//   - 分類・並び・表示文字列の組み立ては純粋関数 buildListViewModel に閉じ込め、DOM に触る範囲は
//     「出来上がった行を並べる」だけにする（DOM生成時に計算しない）
//   - 判定は js/dates.js をそのまま使う。alertState / nextRenewalDate / isTrial / sortByDueAsc /
//     daysUntilDue を再実装しない。しきい値（警告日数）もこのファイルには書かない
//   - 画面に出す次回更新日は「今日から見た次の更新日」の計算値だけ。保存されたアンカーを
//     そのまま表示しない。計算結果を保存データへ書き戻さない（requirements 1-10）
//   - 更新日より後になったことを示す枠・ラベル・日数の表示は作らない（禁止トークンのため原文は書かない）
//     （PO決定 2026-11-24。有効な項目の更新日は自動で繰り越されるので過去にならない）
//   - 今日の日付は描画のたびに読み直し、buildListViewModel には引数で渡す（裁定#76）。
//     可視に戻ったとき（visibilitychange）も描き直す。常駐したPWAで日付が変わっても分類が追従する。
//     このモジュールの純粋関数側は現在時刻を自分で読まない
//   - ctx.els.alerts / ctx.els.list の hidden 属性とインラインの display には触らない。
//     ホーム画面追加前のゲート（T-008 / 裁定#52）がこの2要素を隠すので、
//     描画のために隠しを解除すると「入力させない」という前提を破る
//
// 大文字小文字・空白・値の形の扱い（他モジュールと同じ線引き）:
//   - 列挙値（active / stopped / monthly / yearly）はJSが区別するのでそのまま照合する。
//     'Active' や 'Monthly' を既知の値へ寄せない（裁定#59 の向き）
//   - 表示用の文字列は組み立てるだけで、入力の trim（js/model.js の責務）をやり直さない
//   - 壊れた項目1件で画面全体を落とさない（裁定#60）。値の形が合わないものは空文字の表示に倒す

import { alertState, daysUntilDue, isTrial, nextRenewalDate, sortByDueAsc } from './dates.js';

// 画面に出す固定文字列。ここを変えると見出しとラベルが同時に変わる
const LABEL_TODAY = '本日更新';
const LABEL_WARN = 'まもなく更新';
const LABEL_EMPTY = 'まだ登録がありません';
const LABEL_EDIT = '編集';
const LABEL_TRIAL = 'トライアル中';
const LABEL_STOPPED_HEAD = '停止済み（';
const LABEL_STOPPED_TAIL = '件）';
const LABEL_DAYS_HEAD = 'あと';
const LABEL_DAYS_TAIL = '日';

// 通貨記号は U+00A5（半角）。全角の U+FFE5 と見分けがつかなくなるのでエスケープで書く
const YEN = '\u00A5';
// 3桁区切り。Intl に頼らず自前で区切る（結果を固定するため）
const GROUP_SIZE = 3;
const GROUP_SEPARATOR = ',';

// イベント規約（T-001 で確定）
const EVENT_CHANGED = 'subscan:changed';
const EVENT_EDIT = 'subscan:edit';
// 背面から戻った時点が requirements 1-10 の「開いた時点」にあたる（裁定#76）
const EVENT_VISIBILITY = 'visibilitychange';
// visibilitychange は隠れた側でも飛ぶ。doc の状態を見て可視の側だけ描き直す
const VISIBILITY_HIDDEN = 'hidden';

const STATUS_ACTIVE = 'active';
const STATUS_STOPPED = 'stopped';
const CYCLE_LABELS = { monthly: '月', yearly: '年' };

// --- 小さな純粋ヘルパー ---

function isNil(value) {
  return value === null || value === undefined;
}

// オブジェクト以外（null / 配列 / 文字列 / undefined）は空オブジェクトに倒す。
// 呼び出し側が何を渡しても参照で落ちないようにするための入口
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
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

// '¥1,000' の形。整数以外（null / 文字列 / 小数 / NaN）は空文字にする
export function formatAmount(amount) {
  if (typeof amount !== 'number' || !Number.isInteger(amount)) return '';
  const sign = amount < 0 ? '-' : '';
  return sign + YEN + groupDigits(String(Math.abs(amount)));
}

// '月' / '年'。列挙値を明示的に照合する（添字参照はプロトタイプ汚染の経路 / 裁定#59）
export function formatCycle(cycle) {
  if (cycle === 'monthly') return CYCLE_LABELS.monthly;
  if (cycle === 'yearly') return CYCLE_LABELS.yearly;
  return '';
}

// '本日更新' / 'あと3日'。日数が無い（停止済み・判定不能）ものと負の日数は空文字。
// 負の日数に文字列を与えないのは、更新日より後になったことを示す表示を作らないため（PO決定 2026-11-24）
export function formatDays(days) {
  if (!Number.isInteger(days) || days < 0) return '';
  if (days === 0) return LABEL_TODAY;
  return LABEL_DAYS_HEAD + String(days) + LABEL_DAYS_TAIL;
}

// 1行分の表示用データ。文字列までここで作り切る
function buildRow(item, todayISO) {
  const source = plainObject(item);
  const stopped = source.status === STATUS_STOPPED;
  const due = nextRenewalDate(source, todayISO);
  const trial = isTrial(source, todayISO);
  // 停止済みは残り日数を出さない（凍結された最後の更新日を出すだけ）
  const days = stopped ? null : daysUntilDue(source, todayISO);
  return {
    id: source.id,
    name: source.name,
    amountLabel: formatAmount(source.amount),
    cycleLabel: formatCycle(source.cycle),
    dueLabel: typeof due === 'string' ? due : '',
    daysLabel: formatDays(days),
    isTrial: trial,
    trialLabel: trial ? LABEL_TRIAL : '',
  };
}

// 一覧の表示モデル。items（store の全件）と todayISO から、グループ分け・並び・表示文字列を作る。
// 入力配列とその要素は書き換えない（並びは sortByDueAsc が新しい配列を返す）
export function buildListViewModel(items, todayISO) {
  const list = Array.isArray(items) ? items : [];
  const active = [];
  const stoppedItems = [];

  for (const item of list) {
    const status = plainObject(item).status;
    // 列挙値をそのまま照合する。'Active' のような想定外の値はどちらにも入れない
    // （既定値へ寄せると、年額を月額と見なすような黙った読み替えと同じ穴になる）
    if (status === STATUS_STOPPED) stoppedItems.push(item);
    else if (status === STATUS_ACTIVE) active.push(item);
  }

  const groups = { today: [], warn: [], normal: [] };
  for (const item of sortByDueAsc(active, todayISO)) {
    // しきい値の判定は js/dates.js の alertState が正。ここで日数を比べない
    const state = alertState(item, todayISO);
    if (state === 'today') groups.today.push(buildRow(item, todayISO));
    else if (state === 'warn') groups.warn.push(buildRow(item, todayISO));
    else groups.normal.push(buildRow(item, todayISO));
  }

  const stopped = sortByDueAsc(stoppedItems, todayISO).map((item) => buildRow(item, todayISO));

  return {
    today: groups.today,
    warn: groups.warn,
    normal: groups.normal,
    stopped,
    stoppedCount: stopped.length,
    activeCount: groups.today.length + groups.warn.length + groups.normal.length,
  };
}

// --- 今日の日付 ---

function pad(value, width) {
  return String(value).padStart(width, '0');
}

const YEAR_WIDTH = 4;
const PART_WIDTH = 2;

// ローカル日付を 'YYYY-MM-DD' にする。UTCへ寄せると日本時間の午前9時前が前日になる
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
  const alertsRoot = els.alerts;
  const listRoot = els.list;
  if (isNil(alertsRoot) || isNil(listRoot)) return null;
  if (isNil(doc) || typeof doc.createElement !== 'function') return null;

  const store = plainObject(context.store);
  // 今日の日付は描画のたびに読み直す（裁定#76）。init で1回だけ取ると、
  // ホーム画面から開いた PWA が常駐したまま日付が変わったとき、前日の基準で分類し続ける。
  // 1回の描画の中では1回しか読まない（分類と残り日数が同じ日付でそろう）
  const readToday = typeof todayFn === 'function' ? () => String(todayFn()) : defaultTodayISO;

  let lastModel = null;
  let lastTodayISO = '';

  function readItems() {
    if (typeof store.listAll !== 'function') return [];
    const list = store.listAll();
    return Array.isArray(list) ? list : [];
  }

  function dispatchEdit(id) {
    if (typeof doc.dispatchEvent !== 'function') return false;
    try {
      doc.dispatchEvent(new CustomEvent(EVENT_EDIT, { detail: { id } }));
      return true;
    } catch (e) {
      // 沈黙させない（裁定#44）。画面は壊さず、詳細は console まで。外部へは一切送らない
      console.error('編集を開始できませんでした', String((e && e.message) || e));
      return false;
    }
  }

  function buildRowNode(row) {
    const node = createNode(doc, 'li', 'row', '');

    const head = createNode(doc, 'div', 'row-head', '');
    head.appendChild(createNode(doc, 'span', 'row-name', row.name));
    if (row.trialLabel !== '') head.appendChild(createNode(doc, 'span', 'row-trial', row.trialLabel));
    node.appendChild(head);

    const meta = createNode(doc, 'div', 'row-meta', '');
    meta.appendChild(createNode(doc, 'span', 'row-amount', row.amountLabel));
    meta.appendChild(createNode(doc, 'span', 'row-cycle', row.cycleLabel));
    meta.appendChild(createNode(doc, 'span', 'row-due', row.dueLabel));
    if (row.daysLabel !== '') meta.appendChild(createNode(doc, 'span', 'row-days', row.daysLabel));
    node.appendChild(meta);

    // type を明示する。form 要素の中に置かれても送信ボタンにならない（裁定#62 と同じ向き）
    const button = createNode(doc, 'button', 'row-edit', LABEL_EDIT);
    button.setAttribute('type', 'button');
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', () => dispatchEdit(row.id));
    }
    node.appendChild(button);
    return node;
  }

  function buildRowList(rows, className) {
    const ul = createNode(doc, 'ul', className, '');
    for (const row of rows) ul.appendChild(buildRowNode(row));
    return ul;
  }

  // 該当0件の枠は出さない（requirements 1-4 の「別枠」は、出す中身があるときだけの枠）
  function appendGroup(root, rows, title, className) {
    if (rows.length === 0) return null;
    const group = createNode(doc, 'section', className, '');
    group.appendChild(createNode(doc, 'h2', 'group-title', title));
    group.appendChild(buildRowList(rows, 'rows'));
    root.appendChild(group);
    return group;
  }

  // 停止済みは折りたたんで出す。0件のときは枠自体を出さない
  function appendStopped(root, rows, count) {
    if (count === 0) return null;
    const details = createNode(doc, 'details', 'stopped', '');
    details.appendChild(
      createNode(doc, 'summary', 'stopped-title', LABEL_STOPPED_HEAD + String(count) + LABEL_STOPPED_TAIL),
    );
    details.appendChild(buildRowList(rows, 'rows'));
    root.appendChild(details);
    return details;
  }

  function render() {
    const todayISO = readToday();
    lastTodayISO = todayISO;
    const model = buildListViewModel(readItems(), todayISO);
    lastModel = model;

    clearChildren(alertsRoot);
    clearChildren(listRoot);

    // 本日更新を最上部、その次に事前警告（requirements 1-4）
    appendGroup(alertsRoot, model.today, LABEL_TODAY, 'alert-group alert-today');
    appendGroup(alertsRoot, model.warn, LABEL_WARN, 'alert-group alert-warn');

    if (model.activeCount === 0 && model.stoppedCount === 0) {
      // 「1件も登録が無い」ときだけの案内。停止済みだけが残っている状態は登録ありとして扱う
      listRoot.appendChild(createNode(doc, 'p', 'list-empty', LABEL_EMPTY));
      return model;
    }

    listRoot.appendChild(buildRowList(model.normal, 'rows list-rows'));
    appendStopped(listRoot, model.stopped, model.stoppedCount);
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
    render,
    onChanged,
    onVisibilityChange,
    dispatchEdit,
    model: () => lastModel,
  };
}
