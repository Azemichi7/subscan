// T-010 / T-024 / T-026: 月払い・年間・今月の支払額の合計と、トライアル増額の表示。ctx.els.totals に描画する
//
// 方針（チケット T-010・T-024・T-026 / requirements 1-6・1-3・1-2・1-10 / 1-1-b）:
//   - 金額の集計は純粋関数（cycleTotals / thisMonthDue / upcomingTrialIncrease /
//     buildTotalsViewModel）に閉じ込め、DOM に触る範囲は「出来上がった文字列を並べる」だけにする
//   - 月払いと年払いは別々に足し、3つの合計を同時に出す。年払いを12で割った額は
//     画面のどこにも出さない（裁定#121）。整数のまま足し、年間の合計は月払い×12を足すだけなので、端数は出ない
//   - 2行目は「年間の合計」＝ 月払いの合計 × 12 ＋ 年払いの合計（T-026 / PO決定 2026-12-31）。
//     1年にいくら払うかを出す行で、年払いの契約だけの合計は画面に出さない。
//     「来月から増える額」は月払い側と年払い側を分けたまま（T-026 の報告すること）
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

import { isDueInMonth, isTrial } from './dates.js';

// 画面に出す固定文字列
const LABEL_MONTHLY = '月払いの合計';
const LABEL_ANNUAL = '年間の合計';
const LABEL_THIS_MONTH = '今月の支払額';
const UNIT_MONTHLY = '／月';
const UNIT_YEARLY = '／年';
const TRIAL_HEAD = '来月から増える額: ';
const TRIAL_JOINER = ' と ';
const TRIAL_COUNT_HEAD = '（トライアル';
const TRIAL_COUNT_TAIL = '件）';

// 通貨記号は U+00A5（半角）。全角の U+FFE5 と見分けがつかなくなるのでエスケープで書く
const YEN = '\u00A5';
// 3桁区切り。Intl に頼らず自前で区切る（結果を固定するため）
const GROUP_SIZE = 3;
const GROUP_SEPARATOR = ',';

// 年間の合計で月払いにかける月数。割り算をしないので、丸めも端数も出ない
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
// トライアル中はどの合計にも入れず「来月から増える額」へ回す（requirements 1-3）
function countsInTotal(item, todayISO) {
  if (plainObject(item).status !== STATUS_ACTIVE) return false;
  return !isTrial(item, todayISO);
}

// 「来月から増える額」の対象。有効（active）で、かつトライアル中のもの
function countsInTrial(item, todayISO) {
  if (plainObject(item).status !== STATUS_ACTIVE) return false;
  return isTrial(item, todayISO);
}

// 月払いと年払いを、整数のまま別々に足す。
// サイクルが列挙値でないものは対象外。'Monthly' のような想定外の値を monthly へ寄せない（裁定#59 の向き）
function sumByCycle(items, todayISO, include) {
  let monthly = 0;
  let yearly = 0;
  for (const item of asArray(items)) {
    if (!include(item, todayISO)) continue;
    const amount = amountOf(item);
    if (amount === null) continue;
    const cycle = plainObject(item).cycle;
    if (cycle === CYCLE_MONTHLY) monthly += amount;
    else if (cycle === CYCLE_YEARLY) yearly += amount;
  }
  return { monthly, yearly };
}

// (a) 月払いの合計と年払いの合計（requirements 1-6）。
// 年払いの合計は、2行目の「年間の合計」と「来月から増える額」の材料として使う
export function cycleTotals(items, todayISO) {
  return sumByCycle(items, todayISO, countsInTotal);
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

// トライアル中のぶんを (a) と同じ足し方で分けた「来月から増える額」（requirements 1-3）
export function upcomingTrialIncrease(items, todayISO) {
  return sumByCycle(items, todayISO, countsInTrial);
}

// 「来月から増える額」の件数。金額が壊れていても件数には数える
// （合計に出ない項目が0件と表示されると、何件あるのかが分からなくなるため）
function trialCounts(items, todayISO) {
  const counts = { total: 0, monthly: 0, yearly: 0 };
  for (const item of asArray(items)) {
    if (!countsInTrial(item, todayISO)) continue;
    counts.total += 1;
    const cycle = plainObject(item).cycle;
    if (cycle === CYCLE_MONTHLY) counts.monthly += 1;
    else if (cycle === CYCLE_YEARLY) counts.yearly += 1;
  }
  return counts;
}

// トライアルが1件以上ある払い方だけを並べる。0件なら空文字（行自体を出さない）
function buildTrialLabel(trial, counts) {
  if (counts.total === 0) return '';
  const parts = [];
  // どちらの払い方でもない項目しか無いときは、金額の無い文にせず「¥0／月」を出す
  if (counts.monthly > 0 || counts.yearly === 0) {
    parts.push(formatAmount(trial.monthly) + UNIT_MONTHLY);
  }
  if (counts.yearly > 0) parts.push(formatAmount(trial.yearly) + UNIT_YEARLY);
  return TRIAL_HEAD + parts.join(TRIAL_JOINER) + TRIAL_COUNT_HEAD + String(counts.total) + TRIAL_COUNT_TAIL;
}

function buildRow(key, label, amount, unit) {
  return { key, label, amount, amountLabel: formatAmount(amount) + unit };
}

// 画面に出す文字列までここで作り切る。入力配列とその要素は書き換えない。
// 合計の行は0件でも省かない（¥0 と出す）
export function buildTotalsViewModel(items, todayISO) {
  const totals = cycleTotals(items, todayISO);
  const trial = upcomingTrialIncrease(items, todayISO);
  // 1年に払う額。整数の掛け算と足し算だけで出す（T-026 条件7）
  const annual = totals.monthly * MONTHS_PER_YEAR + totals.yearly;
  return {
    rows: [
      buildRow('monthly', LABEL_MONTHLY, totals.monthly, UNIT_MONTHLY),
      buildRow('annual', LABEL_ANNUAL, annual, UNIT_YEARLY),
      buildRow('thisMonth', LABEL_THIS_MONTH, thisMonthDue(items, todayISO), ''),
    ],
    trial,
    trialLabel: buildTrialLabel(trial, trialCounts(items, todayISO)),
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
  // 1回の描画の中では1回しか読まない（3つの合計と増額が同じ日付でそろう）
  const readToday = typeof todayFn === 'function' ? () => String(todayFn()) : defaultTodayISO;

  let lastModel = null;
  let lastTodayISO = '';

  function readItems() {
    if (typeof store.listAll !== 'function') return [];
    const list = store.listAll();
    return Array.isArray(list) ? list : [];
  }

  function render() {
    const todayISO = readToday();
    lastTodayISO = todayISO;
    const model = buildTotalsViewModel(readItems(), todayISO);
    lastModel = model;

    clearChildren(root);

    // 何の合計なのかを金額と同じ行に並べて出す（ラベル無しの数字を作らない）
    const main = createNode(doc, 'div', 'totals-main', '');
    for (const row of model.rows) {
      const line = createNode(doc, 'div', 'totals-row', '');
      line.appendChild(createNode(doc, 'p', 'totals-label', row.label));
      line.appendChild(createNode(doc, 'p', 'totals-amount', row.amountLabel));
      main.appendChild(line);
    }
    root.appendChild(main);

    // 0件のときは行自体を出さない（空の行で余白だけが増えないように）
    if (model.trialLabel !== '') {
      root.appendChild(createNode(doc, 'p', 'totals-trial', model.trialLabel));
    }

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
    model: () => lastModel,
  };
}
