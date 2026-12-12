// T-004: 期日の自動繰り越しと警告判定（純粋ロジック）
//
// 方針（requirements 1-10 / 裁定#7）:
//   - 保存されるのは「アンカー（基準となる更新日）とサイクル」だけ。画面に出す次回更新日は
//     常に「今日以降で最も近い更新日」を計算して求める派生値であり、保存値を書き換えない
//   - 今日の日付は必ず引数（todayISO）で受け取る。現在時刻を自分で読まない
//     （DOM・localStorage・通信・現在時刻への暗黙の依存をこのモジュールは持たない）
//   - 日付はすべて 'YYYY-MM-DD' 文字列で受け渡す。内部計算は Date.UTC の日数差だけを使い、
//     ローカルタイムゾーンの影響を受けない
//
// 大文字小文字・空白の扱い（他モジュールと同じ線引き）:
//   - 列挙値（monthly / yearly / stopped）はJSが区別するので区別して照合する。
//     'Monthly' は不正値として扱う（既定値へ寄せない）
//   - 日付文字列は 'YYYY-MM-DD' 丁度のみを受ける。前後の空白は不正とする
//     （入力の trim は js/model.js の責務。ここに空白付きが届くのは呼び出し側の誤り）
//
// 繰り越しは「アンカーからのオフセット」でのみ計算する。
// 直前の結果に1期ずつ足す実装にしない（月末がずれて元の日に戻らなくなる）

// サイクル別の警告日数の既定値を決めるのはこのモジュールの責務（2026-11-24 明確化）。
// js/model.js は warnDaysOverride を null のまま保持するだけでこの値を知らない
export const DEFAULT_WARN_DAYS = { monthly: 7, yearly: 30 };

// 1期の長さ（か月）。年額は「12か月後」として扱い、同じクリップ規則を効かせる
const MONTHS_MONTHLY = 1;
const MONTHS_YEARLY = 12;

// 'YYYY-MM-DD' の4桁年のみを扱うため、計算結果の年もこの範囲に限る
// （範囲外は再度パースできない文字列になるので null にする）
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;

// 繰り越しの上限は独立した定数として持たず、宣言した年の範囲から導出する（裁定#70）。
// 独立した定数（旧実装の固定の期数）にすると「宣言する範囲」と「実際に繰り越せる範囲」が
// 別々に動けてしまい、年の範囲内なのに次回更新日が出ない項目ができる。
// ここを導出にしておけば、MIN_YEAR / MAX_YEAR を変えれば上限も一緒に動く。
// 値は「宣言範囲の全幅の月数」。1期が months か月のサイクルでは、これを months で割った期数が上限になる
const MAX_CARRY_MONTHS = (MAX_YEAR - MIN_YEAR + 1) * 12;

// 警告日数の上書きとして受け付ける範囲（この外と非整数は上書きとして採用しない / 裁定#66）
const WARN_DAYS_MIN = 0;
const WARN_DAYS_MAX = 365;

const MS_PER_DAY = 86400000;

// \d はASCIIの0-9のみに一致する。全角数字（２０２６）は不正値になる
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// その年月の日数。month は 1〜12。範囲外・整数でない入力は null
export function daysInMonth(year, month) {
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null;
  if (month < 1 || month > 12) return null;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

// 'YYYY-MM-DD' を { year, month, day } にする。不正なら null
function parseISO(iso) {
  if (typeof iso !== 'string') return null;
  const matched = ISO_DATE.exec(iso);
  if (matched === null) return null;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (year < MIN_YEAR || year > MAX_YEAR) return null;
  if (month < 1 || month > 12) return null;
  const last = daysInMonth(year, month);
  if (last === null || day < 1 || day > last) return null;
  return { year, month, day };
}

function formatISO(year, month, day) {
  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// 日付文字列として正しいか（このモジュール内の判定用）
function isValidISO(iso) {
  return parseISO(iso) !== null;
}

// 妥当な 'YYYY-MM-DD' は桁数が揃っているので、辞書順の比較が日付順の比較と一致する
function isOnOrAfter(aISO, bISO) {
  return aISO >= bISO;
}

// toISO - fromISO の日数。同日は0。不正な日付文字列が渡されたら null
export function diffDays(fromISO, toISO) {
  const from = parseISO(fromISO);
  const to = parseISO(toISO);
  if (from === null || to === null) return null;
  const fromMs = Date.UTC(from.year, from.month - 1, from.day);
  const toMs = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((toMs - fromMs) / MS_PER_DAY);
}

// anchorISO の n か月後。アンカーの「日」を保持し、その月に存在しない日は月の最終日にクリップする。
// 例: '2026-01-31' の1か月後は '2026-02-28'、2か月後は '2026-03-31'（31日に戻る）
// 不正入力（日付文字列・整数でない n・4桁年の範囲外）は null
export function addMonthsClip(anchorISO, n) {
  const anchor = parseISO(anchorISO);
  if (anchor === null) return null;
  if (!Number.isInteger(n)) return null;

  const totalMonths = anchor.year * 12 + (anchor.month - 1) + n;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12 + 1;
  if (year < MIN_YEAR || year > MAX_YEAR) return null;

  const last = daysInMonth(year, month);
  if (last === null) return null;
  // クリップは「その月の最終日まで」。元の日（anchor.day）は保持したまま毎回アンカーから計算するので、
  // 2月で28日になっても3月は31日に戻る
  return formatISO(year, month, Math.min(anchor.day, last));
}

function asItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  return item;
}

// 繰り越しの基準日。トライアル終了日があればそれを基準にする
// （終了日が新しいアンカーになる / requirements 1-10）
export function anchorFor(item) {
  const source = asItem(item);
  if (source === null) return null;
  return source.trialEndDate ?? source.renewalAnchor ?? null;
}

// トライアル中かどうか。保存フラグではなく終了日から計算して判定する。
// 終了日当日は false（通常課金扱い）
export function isTrial(item, todayISO) {
  const source = asItem(item);
  if (source === null) return false;
  const end = source.trialEndDate;
  if (end === null || end === undefined) return false;
  if (!isValidISO(end) || !isValidISO(todayISO)) return false;
  return todayISO < end;
}

// 1期の長さ（か月）。'monthly' / 'yearly' 以外は null
function monthsPerCycle(cycle) {
  if (cycle === 'monthly') return MONTHS_MONTHLY;
  if (cycle === 'yearly') return MONTHS_YEARLY;
  return null;
}

// 今日以降で最も近い更新日（'YYYY-MM-DD'）。不正入力は null
export function nextRenewalDate(item, todayISO) {
  const source = asItem(item);
  if (source === null) return null;
  if (!isValidISO(todayISO)) return null;

  const anchor = anchorFor(item);
  if (!isValidISO(anchor)) return null;

  // 停止したものは繰り越さない。保存されているアンカーをそのまま返す
  if (source.status === 'stopped') return anchor;
  // トライアル中は繰り越さない（1回限りのイベント）
  if (isTrial(source, todayISO)) return source.trialEndDate;

  const months = monthsPerCycle(source.cycle);
  if (months === null) return null;

  // 「今日以上」を満たし得ない k は算術で飛ばす（裁定#70）。
  // addMonthsClip の結果の年月は常に「アンカーの年月 ＋ months * k」であり、月末クリップは
  // 日だけを動かして年月を動かさない。年月が今日の年月より前になる k は辞書順で必ず今日より小さいので、
  // 飛ばしても「最初に今日以上になった日」は変わらない。
  // floor なので飛ばしすぎない（months * startK <= monthDiff。つまり startK の候補は今日の年月を越えない）
  const anchorParts = parseISO(anchor);
  const todayParts = parseISO(todayISO);
  const monthDiff =
    (todayParts.year - anchorParts.year) * 12 + (todayParts.month - anchorParts.month);
  const startK = Math.max(0, Math.floor(monthDiff / months));
  // 上限は宣言範囲の全幅から導出する（MAX_CARRY_MONTHS）。独立した定数を持たない
  const maxK = Math.ceil(MAX_CARRY_MONTHS / months);

  // k を増やしながら「アンカーの k 期後」を毎回アンカーから計算する。
  // 最初に今日以上になった日が次回更新日（今日ちょうどはそのまま今日を返す）
  for (let k = startK; k <= maxK; k += 1) {
    const candidate = addMonthsClip(anchor, months * k);
    // 候補の年が4桁の範囲を越えた（返すべき値が 'YYYY-MM-DD' として存在しない / 裁定#71）。
    // 候補の年月は k について単調に増えるので、ここから先も求まらない
    if (candidate === null) return null;
    if (isOnOrAfter(candidate, todayISO)) return candidate;
  }
  return null;
}

// 警告日数。個別の上書きがあればそれを、無ければサイクル別の既定値を返す。
// サイクルが不正なら null（プロトタイプ由来の値を拾わないよう列挙値だけを見る）
export function warnDaysFor(item) {
  const source = asItem(item);
  if (source === null) return null;
  const override = source.warnDaysOverride;
  if (override !== null && override !== undefined) {
    // 上書き値を素通ししない（裁定#66）。0〜365の整数以外は上書きとして採用せず null を返す。
    // 既定値へ黙って差し替えないのは、上書きしたつもりの値が無視されていることに
    // 気付けなくなるため（裁定#58「寛容にすると上流のバグを隠す」と同じ向き）
    if (!Number.isInteger(override)) return null;
    if (override < WARN_DAYS_MIN || override > WARN_DAYS_MAX) return null;
    return override;
  }
  if (source.cycle === 'monthly') return DEFAULT_WARN_DAYS.monthly;
  if (source.cycle === 'yearly') return DEFAULT_WARN_DAYS.yearly;
  return null;
}

// 次回更新日までの日数。不正入力は null
export function daysUntilDue(item, todayISO) {
  return diffDays(todayISO, nextRenewalDate(item, todayISO));
}

// 'today' / 'warn' / 'none' の3値のいずれか。
// 「更新日を過ぎています」に相当する戻り値は作らない（裁定#7 / requirements 1-10）
export function alertState(item, todayISO) {
  const days = daysUntilDue(item, todayISO);
  if (days === null) return 'none';
  if (days === 0) return 'today';
  const warnDays = Number.isInteger(warnDaysFor(item)) ? warnDaysFor(item) : null;
  if (warnDays !== null && days > 0 && days <= warnDays) return 'warn';
  return 'none';
}

// 次回更新日の年月が todayISO の年月と一致するか
export function isDueInMonth(item, todayISO) {
  const next = nextRenewalDate(item, todayISO);
  if (next === null || !isValidISO(todayISO)) return false;
  return next.slice(0, 7) === todayISO.slice(0, 7);
}

// daysUntilDue の昇順に並べた新しい配列を返す（元配列を破壊しない）。
// 同じ日のものは元の順序を保ち、daysUntilDue が null の要素は末尾にまとめる
export function sortByDueAsc(items, todayISO) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item, index) => ({ item, index, days: daysUntilDue(item, todayISO) }))
    .sort((a, b) => {
      if (a.days === null && b.days === null) return a.index - b.index;
      if (a.days === null) return 1;
      if (b.days === null) return -1;
      // 同値のときは入力順（index）で決める。エンジンの安定ソートに依存しない
      return a.days - b.days || a.index - b.index;
    })
    .map((entry) => entry.item);
}

// T-001 の契約（js/ の各モジュールは init を export する）を満たすための空実装。
// このモジュールは純粋関数だけを提供し、起動時にすることはない（裁定#25 / #46）
export function init(ctx) {}
