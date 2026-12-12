// T-002: データモデル・バリデーション・バックアップJSONの純粋ロジック
//
// 方針（チケット T-002 / requirements 1-10）:
//   - DOM・保存層・通信を一切使わない。入力から出力だけを決める純粋関数で構成する
//   - 保存するのは「基準となる更新日（アンカー）」のみ。表示用に計算で求める派生値は
//     このスキーマに持たせない（計算は T-004 の js/dates.js が担当する）
//   - 未知のキーは normalize が FIELDS のキーだけで戻り値を組み立てるので落ちる（派生値・将来のキーが混ざっても保存が壊れない）
//   - FIELDS は export して「スキーマ定義の正」とし、normalize の戻り値のキー集合との完全一致をテストで突き合わせる
//   - 不正値は既定値へ潰さず原値を保持する。コードが16種に無い項目（id / paymentMethod / memo）だけが例外（2026-11-29 裁定）
//   - validate は原則として項目ごとに独立して検証する。項目をまたぐ検査は trialEndDate と renewalAnchor の
//     一致検査の1件だけ（2026-12-07 裁定#77。詳細は validate の該当箇所のコメント）
//
// 検査を書くときの共通方針（4変形を最初から洗う）:
//   1) 大文字小文字: 列挙値（monthly / active / subscan-backup）とキー名はJSが区別するので区別して照合する
//   2) 空白: 文字列はすべて trim する（trim() は半角空白・タブ・改行・全角空白(U+3000)を落とす）。
//      金額は前後の trim だけを許し、途中の空白は amount.invalid にする（2026-11-29 裁定）
//   3) 記号: 金額は , ， ¥ ￥ 円 と全角数字を許容し、日付の区切りは - のみ（/ や . は不可）
//   4) 値の形: 空文字 / null / undefined / 0 / 負値 / 極端に大きい値 / 型違い / 境界値をすべて明示的に分岐する
//
// 日付は new Date() の自動繰り上げを信じない。年月日に分解して突き合わせる（2026-02-30 を弾くため）

export const SCHEMA_VERSION = 1;

// バリデーションが返し得るコードの全集合（16種）。追加・改名しない
export const ERROR_CODES = Object.freeze([
  'name.required',
  'name.tooLong',
  'amount.required',
  'amount.invalid',
  'cycle.invalid',
  'renewalAnchor.required',
  'renewalAnchor.invalid',
  'paymentMethod.tooLong',
  'memo.tooLong',
  'startDate.invalid',
  'trialEndDate.invalid',
  'status.invalid',
  'warnDaysOverride.invalid',
  'schema.version',
  'schema.kind',
  'schema.items',
]);

const BACKUP_KIND = 'subscan-backup';

// スキーマのキー一覧（スキーマ定義の正）。normalize はこの順・この集合でだけ値を組み立てる。
// 受け入れ条件が「normalize の戻り値のキー集合と FIELDS の完全一致」を検査するので、
// ここを書き換えるとスキーマとコードのズレが機械的に落ちる（2026-11-29 裁定）
export const FIELDS = Object.freeze([
  'id',
  'name',
  'amount',
  'cycle',
  'renewalAnchor',
  'paymentMethod',
  'memo',
  'startDate',
  'trialEndDate',
  'status',
  'warnDaysOverride',
  'createdAt',
  'updatedAt',
]);

// バックアップの meta の既知キー（現在は lastBackupAt の1つ / 2026-12-07 裁定#83）。
// 同じキー集合は js/store.js の defaultMeta() にもある。外部入力の境界はここ1箇所に置き、
// store の内部呼び出しは信頼する（裁定#86）ので、store 側は変更しない。
// 2箇所に分かれる重複の歯止めとして、test/model.test.js がキー集合の一致を機械検査する（裁定#57）
const META_FIELDS = Object.freeze(['lastBackupAt']);

// 瞬間として受け付ける形。toISOString() が作る形（YYYY-MM-DDThh:mm:ss.sssZ）だけ。
// 暦日だけの値・オフセット付き・秒やミリ秒の欠けた値は受けない
// （meta に保存するのは瞬間であって暦日ではない / 裁定#75）
const INSTANT_SHAPE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

const CYCLES = Object.freeze(['monthly', 'yearly']);
const STATUSES = Object.freeze(['active', 'stopped']);
const DEFAULT_STATUS = 'active';

const NAME_MAX = 60;
const PAYMENT_METHOD_MAX = 30;
const MEMO_MAX = 200;
const AMOUNT_MAX = 9999999;
const WARN_DAYS_MAX = 365;

// 日付の年の範囲。js/dates.js の MIN_YEAR / MAX_YEAR と同じ値にそろえる（2026-12-01 裁定 / 波4レビュー Major 1）。
//
// なぜ1000以上か:
//   js/dates.js は 1000〜9999 の外の年を「計算できない」として null に倒す。
//   ここで '0999-12-31' のような1000未満の4桁年を通すと、validate を通って保存できた項目について
//   次回更新日・残り日数が出せない（nextRenewal 系が null、警告状態が none になる）。
//   つまり「保存できるのに次回更新日を表示できない項目」ができる。入口で弾けるものを通さない。
//   JSONの読み込み経路（readBackup）からは実際に入り得る。
//
// 暦の判定（各月の日数・閏年規則・年の範囲）は相互 import 禁止のため js/dates.js にも別実装がある。
// T-004 の test/date-consistency.test.js が両者の一致を検査しているので、片方だけ変えない。
// 上限は書式の \d{4} でも担保されるが、dates.js と同じ形（上下両端の明示）に保つために書く。
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;

// --- 小さな純粋ヘルパー ---

// 全角数字(U+FF10-U+FF19)を半角へ寄せる
function toHalfWidthDigits(text) {
  return text.replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

// 文字列以外は既定の空文字に倒す。文字列は trim する
function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// 文字列はtrimし、文字列以外は値をそのまま残す（検証で型違いとして弾けるようにする）
function trimOrKeep(value, fallback) {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return fallback;
  return value;
}

// 未入力とみなすもの: null / undefined / 空白のみの文字列
function isMissing(value) {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim() === '';
}

// サロゲートペア（絵文字など）を1文字として数える
function countChars(text) {
  return Array.from(text).length;
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return table[month - 1];
}

// YYYY-MM-DD のみ受け付け、実在する日付かを年月日の突き合わせで確認する。
// 年は MIN_YEAR〜MAX_YEAR のみ（上のコメントの理由。日付3項目すべてに同じ範囲を使い、項目ごとに暦の定義を変えない）
function isValidDateString(value) {
  if (typeof value !== 'string') return false;
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (matched === null) return false;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  return true;
}

// meta の瞬間（lastBackupAt）を読む。読めなければ null。
//
// なぜ null に倒すか（2026-12-07 裁定#83）:
//   lastBackupAt は項目データではなくアプリの備忘で、読めない値の唯一正しい読み方は「分からない」。
//   null は「まだ書き出していない」＝催促する側へ倒れるので、バックアップの催促が止まらない（裁定#66 と同型）。
//   倒した結果はバナーという画面に出る状態になるため、気付けない失敗にはならない（裁定#44）。
//
// 暦の判定は isValidDateString を使い回す。各月の日数・閏年規則・年の範囲を
// このファイルに3つ目の実装として書かない（裁定#57）。
// 時刻は時・分・秒の範囲を自分で明示して弾く。Date の解釈に委ねないのは2つの理由から:
//   - Date は 24:00 を翌日へ、暦に無い日付（2月30日・閏年でない年の2月29日）を翌月へ黙って繰り上げるので、
//     解釈が成功したことは「読めた」ことの根拠にならない
//   - 形と暦と時刻の範囲がそろえばその文字列は一意の瞬間に決まるため、
//     ここに Date の解釈を足しても結果が変わらない。到達しないガードは振る舞いのテストで守れない（裁定#24）
// 受け付けた値について「Date の解釈が有限である」ことは test/model.test.js が機械で確かめる。
// 文字列の前後の空白は落として照合する（trim は model の責務 / 裁定#58）
function asInstantOrNull(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const matched = INSTANT_SHAPE.exec(text);
  if (matched === null) return null;
  if (!isValidDateString(matched[1])) return null;
  if (Number(matched[2]) > 23) return null;
  if (Number(matched[3]) > 59) return null;
  if (Number(matched[4]) > 59) return null;
  return text;
}

// バックアップの meta を境界で検証する（2026-12-07 裁定#83）。
//   - 既知キー（META_FIELDS）だけを残す。未知キーは落とす
//     （normalize が項目の未知キーを落とすのと同じ扱い。version 不一致は schema.version が既に弾く）
//   - 瞬間として読めない値は null に倒す
//   - エラーコードは返さない。meta が原因で取り込みを失敗させない
//     （取り込みは requirements 1-9 の最後の防波堤で、備忘の1項目が壊れているだけで
//      数十件の復元を拒むのは守るべきものを守らない / 裁定#49・#60 と同じ向き）
// 戻り値は既知キーだけで新しいオブジェクトを組み立てるので、JSON由来の own __proto__ キーもここで落ちる
function normalizeMeta(value) {
  const source = asPlainObject(value) ?? {};
  const result = {};
  for (const key of META_FIELDS) result[key] = asInstantOrNull(source[key]);
  return result;
}

// 金額の解釈。戻り値の state は 'missing' / 'invalid' / 'ok' の3値
function parseAmount(input) {
  if (input === null || input === undefined) return { state: 'missing' };
  if (typeof input === 'number') {
    if (!Number.isInteger(input)) return { state: 'invalid' };
    if (input < 0 || input > AMOUNT_MAX) return { state: 'invalid' };
    return { state: 'ok', value: input === 0 ? 0 : input };
  }
  if (typeof input !== 'string') return { state: 'invalid' };
  // カンマと通貨記号は桁の並びを変えないので位置を問わず除去する。
  // 空白は前後の trim だけ。途中に空白が残れば /^\d+$/ に落ちて amount.invalid になる
  // （'10 00' を 1000 と読むのは利用者の意図を黙って誤読することになるため / 2026-11-29 裁定）
  const cleaned = toHalfWidthDigits(input)
    .replace(/[,\uFF0C]/g, '')
    .replace(/[\u00A5\uFFE5\u5186]/g, '')
    .trim();
  if (cleaned === '') return { state: 'missing' };
  if (!/^\d+$/.test(cleaned)) return { state: 'invalid' };
  const value = Number(cleaned);
  if (!Number.isSafeInteger(value) || value > AMOUNT_MAX) return { state: 'invalid' };
  return { state: 'ok', value };
}

// 警告日数の個別上書き。未入力は既定の null、0 は有効な値
function parseWarnDays(input) {
  if (isMissing(input)) return { state: 'missing' };
  if (typeof input === 'number') {
    if (!Number.isInteger(input)) return { state: 'invalid' };
    if (input < 0 || input > WARN_DAYS_MAX) return { state: 'invalid' };
    return { state: 'ok', value: input === 0 ? 0 : input };
  }
  if (typeof input !== 'string') return { state: 'invalid' };
  const cleaned = toHalfWidthDigits(input).trim();
  if (!/^\d+$/.test(cleaned)) return { state: 'invalid' };
  const value = Number(cleaned);
  if (!Number.isSafeInteger(value) || value > WARN_DAYS_MAX) return { state: 'invalid' };
  return { state: 'ok', value };
}

function createId() {
  return globalThis.crypto.randomUUID();
}

function asPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

// T-001 の初期化規約（js/ の各モジュールは init を export する）。modelは純粋関数のみで初期化は不要
export function init(ctx) {}

// 既定値を埋めた新規オブジェクト。id は未指定なら生成する
export function newSubscription(partial = {}) {
  const source = asPlainObject(partial) ?? {};
  return normalize({
    name: '',
    amount: null,
    cycle: '',
    renewalAnchor: '',
    paymentMethod: '',
    memo: '',
    startDate: null,
    trialEndDate: null,
    status: DEFAULT_STATUS,
    warnDaysOverride: null,
    createdAt: '',
    updatedAt: '',
    ...source,
  });
}

// 正規化。FIELDS のキーだけで戻り値を組み立てるので、スキーマに無いキーは落ちる。
// 解釈できない値は「直さずそのまま残す」ことで validate(normalize(x)) が validate(x) と同じ指摘を返す
export function normalize(input) {
  const source = asPlainObject(input) ?? {};

  const id = trimString(source.id);
  const amount = parseAmount(source.amount);
  const warnDays = parseWarnDays(source.warnDaysOverride);

  const values = {
    id: id === '' ? createId() : id,
    // name.invalid は16種に無いが、非文字列も原値を保持する（validate が name.required を返すので黙って通らない）
    name: trimOrKeep(source.name, ''),
    amount: amount.state === 'ok' ? amount.value : amount.state === 'missing' ? null : source.amount,
    cycle: trimOrKeep(source.cycle, ''),
    renewalAnchor: trimOrKeep(source.renewalAnchor, ''),
    paymentMethod: trimString(source.paymentMethod),
    memo: trimString(source.memo),
    startDate: isMissing(source.startDate) ? null : trimOrKeep(source.startDate, null),
    trialEndDate: isMissing(source.trialEndDate) ? null : trimOrKeep(source.trialEndDate, null),
    // status.invalid が16種にあるので、非文字列も既定値へ潰さず原値を保持する（cycle と同じ扱い / 2026-11-29 裁定）
    status: isMissing(source.status) ? DEFAULT_STATUS : trimOrKeep(source.status, DEFAULT_STATUS),
    warnDaysOverride:
      warnDays.state === 'ok'
        ? warnDays.value
        : warnDays.state === 'missing'
          ? null
          : source.warnDaysOverride,
    createdAt: trimOrKeep(source.createdAt, ''),
    updatedAt: trimOrKeep(source.updatedAt, ''),
  };

  // 戻り値は FIELDS の順・FIELDS の集合でだけ組み立てる。
  // スキーマに無いキー（派生値・将来のキー）は values に入らないので、ここで落ちる
  const result = {};
  for (const key of FIELDS) result[key] = values[key];
  return result;
}

// 1件の検証。戻り値は { ok, errors: [{ field, code }] }
// createdAt / updatedAt は値の設定が T-005 の責務で、専用のエラーコードを持たないため
// normalize による文字列化のみで扱う（コード一覧を16種に固定するため増やさない）
export function validate(input) {
  const source = asPlainObject(input) ?? {};
  const errors = [];
  const push = (field, code) => errors.push({ field, code });

  const name = trimString(source.name);
  if (name === '') push('name', 'name.required');
  else if (countChars(name) > NAME_MAX) push('name', 'name.tooLong');

  const amount = parseAmount(source.amount);
  if (amount.state === 'missing') push('amount', 'amount.required');
  else if (amount.state === 'invalid') push('amount', 'amount.invalid');

  // cycle は既定値を持たない必須項目。未指定も cycle.invalid で扱う
  if (!CYCLES.includes(trimString(source.cycle))) push('cycle', 'cycle.invalid');

  if (isMissing(source.renewalAnchor)) push('renewalAnchor', 'renewalAnchor.required');
  else if (!isValidDateString(source.renewalAnchor)) push('renewalAnchor', 'renewalAnchor.invalid');

  if (countChars(trimString(source.paymentMethod)) > PAYMENT_METHOD_MAX) {
    push('paymentMethod', 'paymentMethod.tooLong');
  }
  if (countChars(trimString(source.memo)) > MEMO_MAX) push('memo', 'memo.tooLong');

  // 任意の日付。未入力は既定の null として許す
  if (!isMissing(source.startDate) && !isValidDateString(source.startDate)) {
    push('startDate', 'startDate.invalid');
  }
  // trialEndDate だけは項目をまたいで見る（2026-12-07 裁定#77）。
  // 不変条件は「trialEndDate が null、または trialEndDate と renewalAnchor が同値」。
  // これは js/ui-form.js の保存規則そのもの（トライアルONなら両者を同値にし、OFFなら終了日を null に落とす）なので
  // フォーム経由では必ず満たされ、破れるのは JSON 読み込み経路だけ。
  // 放置すると js/dates.js の基準日選択が「終了日があればそれを優先」の順で効くため、古い終了日が基準に残り、
  // 一覧に出る日付が黙って別の日になる（実測: 終了日 '2025-01-01' / アンカー '2026-12-15' / 月額 / 今日 '2026-12-07'
  // で、正しい '2026-12-15' ではなく '2027-01-01' が出る。つまり今月の更新が一覧から消え、警告も出ない）。
  // 表示側で辻褄を合わせず入口で弾く。コードは既存の trialEndDate.invalid を使い16種を増やさない（裁定#40・#64 と同じ扱い）。
  // 暦の判定を先に見て else if でつなぐのは、1項目に同じコードを2回積まないため
  if (!isMissing(source.trialEndDate)) {
    if (!isValidDateString(source.trialEndDate)) {
      push('trialEndDate', 'trialEndDate.invalid');
    } else if (trimString(source.trialEndDate) !== trimString(source.renewalAnchor)) {
      push('trialEndDate', 'trialEndDate.invalid');
    }
  }

  // 非文字列の status も status.invalid にする（既定値へ黙って倒さない / 2026-11-29 裁定）
  const status = source.status;
  if (!isMissing(status) && !(typeof status === 'string' && STATUSES.includes(status.trim()))) {
    push('status', 'status.invalid');
  }

  if (parseWarnDays(source.warnDaysOverride).state === 'invalid') {
    push('warnDaysOverride', 'warnDaysOverride.invalid');
  }

  return { ok: errors.length === 0, errors };
}

// バックアップJSONの組み立て
export function buildBackup(items, meta = {}) {
  const list = Array.isArray(items) ? items : [];
  return {
    kind: BACKUP_KIND,
    version: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    meta: asPlainObject(meta) ?? {},
    items: list.map((item) => normalize(item)),
  };
}

// バックアップJSONの読み取り。1件でも不正なら部分取り込みをせず ok: false
export function readBackup(obj) {
  const source = asPlainObject(obj);
  const errors = [];

  if (source === null || trimString(source.kind) !== BACKUP_KIND) {
    errors.push({ field: 'kind', code: 'schema.kind' });
  }
  if (source === null || source.version !== SCHEMA_VERSION) {
    errors.push({ field: 'version', code: 'schema.version' });
  }

  const rawItems = source === null ? null : source.items;
  if (!Array.isArray(rawItems)) {
    errors.push({ field: 'items', code: 'schema.items' });
  } else {
    rawItems.forEach((item, index) => {
      for (const error of validate(item).errors) {
        errors.push({ field: error.field, code: error.code, index });
      }
    });
  }

  if (errors.length > 0) return { ok: false, items: [], meta: {}, errors };

  return {
    ok: true,
    items: rawItems.map((item) => normalize(item)),
    meta: normalizeMeta(source.meta),
    errors: [],
  };
}
