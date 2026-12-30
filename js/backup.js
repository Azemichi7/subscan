// T-009: JSONの書き出し / 読み込みと、バックアップ催促バナー（js/backup.js）
//
// なぜ必須か（根拠: docs/adr/0002-ios-data-persistence.md / requirements 1-9）:
//   ホーム画面に追加しても、OSのストレージ逼迫による削除は防げない。
//   navigator.storage.persist() も「許可されやすくなる」だけで保証ではない。
//   だからJSONの書き出しは「あったら良い機能」ではなく、データ消失に対する最後の防波堤である。
//   書き出しを忘れないように、起動時に経過日数を出して促す。
//
// 設計方針:
//   - 判定と文言の組み立ては純粋関数として export する（偽DOMに頼らず直接検証できる）
//   - 書き出しは端末内で完結する。外へ送る手段を一切書かない（検査: test/no-network.test.js / 受け入れ条件3）
//   - 削除系のストレージAPIを呼ばない（検査: 受け入れ条件4）。取り込みは store.replaceAll の全件置き換えだけ
//   - 暦の判定を自分で書かない。日付の妥当性と日数差は js/dates.js の diffDays に委ねる
//     （model.js と dates.js の重複は相互 import 禁止ゆえの必然だが、3つ目の実装を増やす理由は無い / 裁定#57）
//   - 例外を沈黙させない（裁定#44）。失敗は画面の1行と console.error の両方に出す。外部へは送らない
//   - ブラウザAPI（Blob / URL / confirm / setTimeout / 時計）は init の第2引数で差し替えられる
//     （既定値つきの追加引数と戻り値は裁定#46 で認められている。app.js は init(ctx) の1引数で呼ぶ）
//
// 「今日」の扱い（2026-12-07 / 裁定#75）:
//   アプリ全体の「今日」は現地日付（端末の暦日）に揃える。toISOString() の先頭10文字はUTCの暦日なので
//   「今日」にしない。それをしていたため、日本時間の 00:00〜09:00 の9時間だけ js/ui-list.js の
//   一覧と暦日が1日ずれていた（波5の実害。本ツールの価値は更新日の当日に気づけることなので、
//   端末のカレンダーとずれると当日に気づけない）。
//   一方で、保存する時刻（lastBackupAt）は瞬間＝UTC の ISO 文字列のまま変えない
//   （瞬間を記録する値として正しく、タイムゾーンをまたいでも曖昧にならない）。ゆえに二段になる:
//     ファイル名の日付 … 時計の瞬間 → 現地の暦日
//     経過日数        … 保存された瞬間 → 現地の暦日、を今日の暦日と引き算する
//   backupFileName / bannerState は暦日（'YYYY-MM-DD'）を引数で受ける純粋関数のままで、
//   時計もタイムゾーンも読まない。現地の暦日を作るのは toLocalDateISO / localDayOf と init の中だけ。
//   書き出した直後に「1日経過」と出るずれは、保存された瞬間も同じ現地枠で暦日に直すことで防ぐ
//   （ファイル名・バナー・記録の3者が同じ瞬間から生まれ、数えるときの枠も同じ）。
//
// 検査を書くときの4変形:
//   1) 大文字小文字: 'subscan-backup' / 'monthly' などの列挙値はJSが区別するので区別して照合する。
//      ISO文字列の時刻区切り（T / t）とタイムゾーン指定（Z / z）は RFC 3339 が小文字も許すため両方受ける
//   2) 空白: 受け取った日付文字列は trim してから照合する。JSON本文の前後の空白は JSON.parse が許す
//   3) 記号・引用符: 日付の区切りは - のみ（/ や . は不正）。ファイル名は検証済みの日付しか埋め込まない
//   4) 値の形: 空文字 / null / undefined / 型違い / 負値 / 非整数 / 暦に無い日付 / 未来の日時を明示的に分岐する

import { buildBackup, readBackup } from './model.js';
import { diffDays } from './dates.js';

const FILE_PREFIX = 'subscan-backup-';
const FILE_EXT = '.json';
// 日付が読めないときに埋める語。検証を通った 'YYYY-MM-DD' 以外をファイル名に入れない
// （経路に入ってくるのは時計が壊れている場合だけだが、名前に任意の文字列を通さない）
const FILE_UNKNOWN_DATE = 'unknown';
const JSON_MIME = 'application/json';
const FILE_ACCEPT = 'application/json,.json';

// 催促を強める日数。要件に数値の指定が無いためこのチケットで固定した（変更はPO判断 / T-009 仕様）
const WARN_DAYS = 30;

// objectURL を解放するまでの待ち時間。click の直後に解放すると、
// ダウンロードが始まる前にURLが消える端末がある
const REVOKE_DELAY_MS = 1000;

// 画面に並べるエラーの上限。これを超えたら「ほか」で打ち切る（1件ずつ全部出すと読めない）
const MAX_SHOWN_ERRORS = 5;

const FILE_INPUT_ID = 'backup-file';

// 読み込みで全件が置き換わったことを知らせるイベント（T-021）。受け手は js/ui-form.js（編集を終える）。
// 画面モジュール同士は import しないので document を経由する（裁定#78）
const EVENT_IMPORTED = 'subscan:imported';

// 操作名。テスト側は裁定#23 に沿って期待値を自分で持つので、ここは export しない
const LABEL_EXPORT = 'JSONを書き出す（ダウンロード）';
const LABEL_IMPORT = 'JSONを読み込む';

// バナーの文言は4種で固定（T-009 仕様の表）。日数以外の値を埋め込まない
const TEXT_NEVER = 'まだJSONを書き出していません。書き出しておくとデータを失いません';
const TEXT_TODAY = '最終バックアップ: 本日';
const textElapsed = (days) => `最終バックアップから${days}日経過`;
const textElapsedWarn = (days) => `最終バックアップから${days}日経過。書き出しをおすすめします`;

// 3文目は実機で通った手順（T-013 のPOゲート / 2026-12-25）。確認できたのはその端末・その設定だけなので、
// 違う画面が出たときの逃げ道（4文目以降）と必ず組で残す（裁定#109）。
// 書くのは「どう操作すると選べるか」までで、「どこに入るか」は断定しない
const LEAD_TEXT =
  '書き出したJSONは端末の中だけに保存されます（どこにも送りません）。'
  + '「ファイル」アプリに残しておけば、データが消えても元に戻せます。'
  + '書き出すとファイルのプレビュー画面が開くので、「次の方法で開く...」から'
  + '「ファイルに保存」を選ぶと、保存先のフォルダを選べます。'
  + 'この画面の出方は端末の設定によって変わります。'
  + '違う画面が出たときは、書き出したあとに表示されるファイル名（subscan-backup-日付.json）で'
  + '「ファイル」アプリから探し、好きなフォルダへ移動してください。';
const IMPORT_HINT = '読み込むと、いまの一覧は選んだファイルの内容で全件置き換わります';
const IMPORT_FAILED_HEAD = '読み込めませんでした（データは変更していません）: ';
const IMPORT_FAILED_UNKNOWN = '読み込めませんでした（データは変更していません）';
const IMPORT_CANCELLED = '取り込みをやめました（データは変更していません）';
const IMPORT_READ_FAILED = 'ファイルを読めませんでした（データは変更していません）';
const IMPORT_UNSUPPORTED = 'この端末ではファイルの読み込みに対応していません。書き出しだけ利用できます';
const CONFIRM_UNSUPPORTED = '確認の表示ができないため取り込みを中止しました（データは変更していません）';
const EXPORT_FAILED = '書き出せませんでした';
const EXPORT_UNSUPPORTED = 'この端末ではファイルの書き出しに対応していません';
const META_NOT_SAVED = ' / 最終バックアップ日時は保存できませんでした';

// エラーコード1件 → 日本語1行。model.js の16種に、この経路だけで出るコードを足したもの
const MESSAGES = Object.freeze({
  'file.parse': 'ファイルがJSONとして壊れています',
  'schema.kind': 'このファイルはサブスク台帳のバックアップではありません',
  'schema.version': 'バックアップの形式のバージョンが合いません',
  'schema.items': 'バックアップの項目一覧が壊れています',
  'name.required': 'サービス名が入っていません',
  'name.tooLong': 'サービス名が長すぎます（60文字まで）',
  'amount.required': '金額が入っていません',
  'amount.invalid': '金額が数値として読めません（0〜9999999）',
  'cycle.invalid': '請求サイクルの値が不正です（monthly / yearly）',
  'renewalAnchor.required': '次回更新日が入っていません',
  'renewalAnchor.invalid': '次回更新日が実在する日付ではありません',
  'paymentMethod.tooLong': '支払い方法が長すぎます（30文字まで）',
  'memo.tooLong': 'メモが長すぎます（200文字まで）',
  'startDate.invalid': '開始日が実在する日付ではありません',
  // 裁定#77 以降このコードは「暦として存在しない日付」と「終了日が次回更新日（アンカー）と一致しない」の
  // 2原因を指す。読み込み失敗の説明が出るのはこの経路だけなので、原因を両方並べる（裁定#81。コードは増やさない）
  'trialEndDate.invalid': 'トライアル終了日が実在する日付でないか、次回更新日と一致していません',
  'status.invalid': '状態の値が不正です（active / stopped）',
  'warnDaysOverride.invalid': '警告日数の値が不正です（0〜365）',
  'id.duplicate': '同じIDの項目が重複しています',
  'storage.quota': '端末の空き容量が足りません。不要な項目を整理してから読み込んでください',
});

// --- 小さな純粋ヘルパー ---

// オブジェクト以外（null / 配列 / 文字列 / undefined）は空オブジェクトに倒す
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// 'YYYY-MM-DD' または 'YYYY-MM-DDThh:mm...' の暦日部分。読めなければ空文字。
// 暦として存在するかの判定は js/dates.js に委ねる（diffDays は不正な日付に null を返すので、
// 同じ日付を2つ渡して 0 が返るかどうかで妥当性が分かる）
const ISO_DATE_HEAD = /^(\d{4}-\d{2}-\d{2})(?:[Tt].*)?$/;
export function isoDatePart(value) {
  if (typeof value !== 'string') return '';
  const matched = ISO_DATE_HEAD.exec(value.trim());
  if (matched === null) return '';
  return diffDays(matched[1], matched[1]) === 0 ? matched[1] : '';
}

// 0以上の整数だけを件数として受ける。負値・非整数・型違いは0に倒す
function countOf(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

// --- 純粋関数（受け入れ条件2が直接検証する） ---

// 書き出すファイル名。例: backupFileName('2026-11-23') === 'subscan-backup-2026-11-23.json'
export function backupFileName(todayISO) {
  const date = isoDatePart(todayISO);
  return FILE_PREFIX + (date === '' ? FILE_UNKNOWN_DATE : date) + FILE_EXT;
}

// 最終バックアップからの経過日数。数えられないときは null（時計 / 記録のどちらが壊れていても null）。
// 記録が今日より後のときは負の値を返す。符号を落とさないのは、呼び出し側が
// 「今日より後」と「数えられない」を区別して倒せるようにするため（この関数は module 内部だけで使う）
function elapsedDays(lastBackupAt, todayISO) {
  const from = isoDatePart(lastBackupAt);
  const to = isoDatePart(todayISO);
  if (from === '' || to === '') return null;
  return diffDays(from, to);
}

// 催促バナーの状態。{ level: 'none' | 'info' | 'warn', days: 整数 | null, text: 文字列 }
// 日数を数えられないとき（記録が無い / 記録が読めない / 時計が読めない）と、
// 記録が今日より後のときは、すべて「書き出した証拠が無い」側 = warn に倒す
// （促す方向が安全側。文言は4種に増やさない。days は null か0以上で、負の日数は外に出さない）。
//
// 未来の記録を「直前に書き出した」側（none / 「本日」）へ倒していた旧実装は、
// 読み込んだJSONの meta に未来の日時が1つ入るだけで**催促が永久に止まる**（裁定#84 の実測）。
// 瞬間として読める値なので境界（裁定#83）では止まらず、今日を知らない純粋関数にしか判定できない。
// 催促はデータ消失に対する最後の防波堤（ADR 0002）であり、止まることが最も避けたい状態なので、
// 失うもの（時計が暦日をまたいで巻き戻った直後に none ではなく warn が出る）の側を受け入れる
export function bannerState(lastBackupAt, todayISO) {
  const days = elapsedDays(lastBackupAt, todayISO);
  if (days === null || days < 0) return { level: 'warn', days: null, text: TEXT_NEVER };
  if (days === 0) return { level: 'none', days: 0, text: TEXT_TODAY };
  if (days < WARN_DAYS) return { level: 'info', days, text: textElapsed(days) };
  return { level: 'warn', days, text: textElapsedWarn(days) };
}

// 書き出すJSON本文。整形は JSON.stringify(obj, null, 2)（人が読める形で端末に残す）
export function backupJsonText(items, meta) {
  return JSON.stringify(buildBackup(items, meta), null, 2);
}

function failedPlan(errors) {
  // 不正なときは items を持たせない（部分取り込みの経路を作らない）
  return { ok: false, items: [], meta: {}, confirmText: '', errors };
}

// 取り込みの計画。画面を触らず、置き換えの可否と確認文だけを決める
export function importPlan(text, currentCount) {
  const current = countOf(currentCount);
  // 文字列以外はファイルを読めなかったのと同じ扱い（経路の誤りを既定値で隠さない）
  if (typeof text !== 'string') return failedPlan([{ field: 'file', code: 'file.parse' }]);

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // 沈黙ではない: 構造化したエラーとして返し、呼び出し側が画面に出す
    return failedPlan([{ field: 'file', code: 'file.parse' }]);
  }

  const read = plainObject(readBackup(parsed));
  if (read.ok !== true) {
    const errors = Array.isArray(read.errors) && read.errors.length > 0
      ? read.errors
      : [{ field: 'file', code: 'file.parse' }];
    return failedPlan(errors);
  }

  const items = Array.isArray(read.items) ? read.items : [];
  return {
    ok: true,
    items,
    meta: plainObject(read.meta),
    // 読み込むと編集は終わる（裁定#116）。書きかけも消えることをここで伝え、2回は聞かない（T-023 E4）
    confirmText:
      `現在の${current}件を、読み込んだ${items.length}件で置き換えます。`
      + '編集中の項目があれば、保存していない入力も消えます。よろしいですか？',
    errors: [],
  };
}

// 未知のコードも必ず画面に出す（黙って捨てない / 裁定#44）。
// プロトタイプ由来のキー（'constructor' 等）を拾わないよう自分のキーだけを見る（裁定#59）
function messageFor(code) {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(MESSAGES, code)) {
    const message = MESSAGES[code];
    if (typeof message === 'string' && message !== '') return message;
  }
  const shown = typeof code === 'string' && code !== '' ? code : '不明';
  return `取り込めない内容があります（${shown}）`;
}

function errorLine(error) {
  const source = plainObject(error);
  const index = source.index;
  // readBackup の index は0始まり。人に見せるときは1始まりにする
  const head = Number.isInteger(index) && index >= 0 ? `${index + 1}件目: ` : '';
  return head + messageFor(source.code);
}

// エラー配列 → 画面に出す1行。同じ文言は1回だけ、上限を超えたら打ち切る
export function importErrorText(errors) {
  const list = Array.isArray(errors) ? errors : [];
  const lines = [];
  for (const error of list) {
    const line = errorLine(error);
    if (!lines.includes(line)) lines.push(line);
  }
  if (lines.length === 0) return '';
  const shown = lines.slice(0, MAX_SHOWN_ERRORS);
  const rest = lines.length > shown.length ? ' ほかにもエラーがあります' : '';
  return IMPORT_FAILED_HEAD + shown.join(' / ') + rest;
}

// --- 瞬間 → 現地の暦日（この節だけがタイムゾーンを読む） ---
//
// js/ui-list.js の toTodayISO と同じ規則をここにも書く。import しないのは
// 画面モジュール同士の import が禁止されているから（裁定#78 の線引き）。
// 重複を注記で済ませず、「同じ瞬間に同じ文字列を返す」ことを test/backup.test.js が機械検査する
// （ずれたら落ちる検査 / 裁定#57・#58。一致を主張する範囲はテスト側に明記してある）

const YEAR_WIDTH = 4;
const PART_WIDTH = 2;

function pad(value, width) {
  return String(value).padStart(width, '0');
}

// Date（瞬間）→ 現地（端末）の暦日 'YYYY-MM-DD'。Date でない / Invalid Date なら空文字。
// getFullYear / getMonth / getDate で組む。toISOString() の先頭10文字はUTCの暦日なので使わない（裁定#75）
export function toLocalDateISO(date) {
  if (date === null || date === undefined || typeof date.getFullYear !== 'function') return '';
  const value = date.getTime();
  if (typeof value !== 'number' || Number.isNaN(value)) return '';
  return (
    pad(date.getFullYear(), YEAR_WIDTH)
    + '-'
    + pad(date.getMonth() + 1, PART_WIDTH)
    + '-'
    + pad(date.getDate(), PART_WIDTH)
  );
}

// 時刻つきのISO文字列（瞬間）の形。タイムゾーンは Z か ±hh:mm を必須にする。
// オフセットの無い '2026-12-06T17:30' は現地時刻として解釈される仕様で、
// 保存された値がどちらの枠かを言い当てられないので受けない（推測で補わない / 裁定#66 の向き）
const INSTANT = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// 文字列 / Date → 瞬間を表す Date。読めなければ null。
// new Date(任意の文字列) は実装依存の解釈をするので、必ず形を照合してから渡す。
//
// 形の照合だけでは暦の検査にならない: JS の Date は存在しない日付を**黙って繰り越す**。
//   new Date('2026-02-30T00:00:00.000Z') → 2026-03-02T00:00:00.000Z（Invalid Date にならない）
// これを通すと、壊れた記録が「2日後の実在する日付」として壊れていない扱いになる。
// ゆえに Date を作る**前**に暦日の妥当性を確かめる。判定は自分で書かず js/dates.js に委ねる
//（isoDatePart が diffDays で見ている / 判断ログ3・5 と同じ理由）
function toInstant(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!INSTANT.test(text)) return null;
  // 暦として存在しない日付（'2026-02-30T...' / '2027-02-29T...' / '2026-04-31T...'）をここで落とす
  if (isoDatePart(text) === '') return null;
  const date = new Date(text);
  // 月・日が範囲外（'2026-13-01T...'）ならここで Invalid Date になる
  return Number.isNaN(date.getTime()) ? null : date;
}

// 保存されている lastBackupAt → 現地の暦日 'YYYY-MM-DD'。読めなければ空文字。
// 暦日だけの値（'2026-11-23'）はすでに暦日なので枠をずらさない。
// JSONの読み込み経路は裁定#83 で境界になり、js/model.js の readBackup が meta の既知キーだけを残して
// 瞬間として読めない値を null に倒す。それでもここで形を確かめるのは、js/store.js の
// setMeta / replaceAll が渡された meta を検証しないため（裁定#86 が受容した限界）で、
// store を直接書く経路からは任意の値が残り得る。二重の歯止めとして残す
export function localDayOf(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  // 暦日だけの値も暦の検査を通す（new Date('2026-02-30') も同じく繰り越す）
  if (DATE_ONLY.test(text)) return isoDatePart(text);
  const date = toInstant(text);
  return date === null ? '' : toLocalDateISO(date);
}

// --- 画面（DOM） ---

function logError(label, detail) {
  // 端末のコンソールにだけ出す。外へは出さない
  if (console && typeof console.error === 'function') console.error('backup: ' + label, detail);
}

function createNode(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

// 一時的に作る <a> を見せない。hidden 属性とインラインの display:none !important の両方（裁定#52）
function hideElement(el) {
  if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
  const style = el.style;
  if (style !== null && typeof style === 'object' && typeof style.setProperty === 'function') {
    style.setProperty('display', 'none', 'important');
  }
}

// 書き出し / 読み込みの操作一式。文言はすべて静的で、外から受けた値を混ぜない
function buildTools(doc) {
  const wrapper = createNode(doc, 'div', 'backup', '');
  wrapper.appendChild(createNode(doc, 'h2', 'backup__title', 'データの持ち出し（JSON）'));
  wrapper.appendChild(createNode(doc, 'p', 'backup__lead', LEAD_TEXT));

  const exportButton = doc.createElement('button');
  // type を明示する。将来 form 要素の中に置かれても送信ボタンにならない（裁定#62 と同じ向き）
  exportButton.setAttribute('type', 'button');
  exportButton.className = 'backup__export';
  exportButton.textContent = LABEL_EXPORT;
  const actions = createNode(doc, 'div', 'backup__buttons', '');
  actions.appendChild(exportButton);
  wrapper.appendChild(actions);

  // 読み込みは <input type="file"> を隠さずそのまま見せ、ラベルを操作名にする。
  // 隠した input を button から click() で起こす形は、iOS で開かないことがあるうえ
  // display:none との相性問題を抱える。見せておけば分岐も隠し方の問題も発生しない
  const picker = createNode(doc, 'div', 'backup__picker', '');
  const label = createNode(doc, 'label', 'backup__file-label', LABEL_IMPORT);
  label.setAttribute('for', FILE_INPUT_ID);
  const fileInput = doc.createElement('input');
  fileInput.setAttribute('type', 'file');
  fileInput.setAttribute('id', FILE_INPUT_ID);
  fileInput.setAttribute('accept', FILE_ACCEPT);
  fileInput.className = 'backup__file';
  picker.appendChild(label);
  picker.appendChild(fileInput);
  picker.appendChild(createNode(doc, 'p', 'backup__hint', IMPORT_HINT));
  wrapper.appendChild(picker);

  const status = createNode(doc, 'p', 'backup__status', '');
  status.setAttribute('role', 'status');
  wrapper.appendChild(status);

  const error = createNode(doc, 'p', 'backup__error', '');
  error.setAttribute('role', 'alert');
  wrapper.appendChild(error);

  return { wrapper, exportButton, fileInput, status, error };
}

// app.js が呼ぶ初期化。第2引数はテスト用の差し替え口で、既定値は実行環境のもの（裁定#46）
export function init(ctx, options = {}) {
  const opts = plainObject(options);
  const context = plainObject(ctx);
  const els = plainObject(context.els);
  const doc = opts.doc === undefined ? globalThis.document : opts.doc;
  const scope = plainObject(opts.view === undefined ? globalThis : opts.view);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date().toISOString();
  const store = plainObject(context.store);
  const refresh = typeof context.refresh === 'function' ? context.refresh : () => {};

  if (doc === null || doc === undefined || typeof doc.createElement !== 'function') return null;

  const root = els.toolsBackup === undefined || els.toolsBackup === null ? null : els.toolsBackup;
  const bannerEl =
    els.backupBanner === undefined || els.backupBanner === null ? null : els.backupBanner;

  // 失敗しても起動を止めず、何が起きたかは必ず残す（裁定#44）
  function safely(label, run, fallback) {
    try {
      return run();
    } catch (err) {
      logError(label, err);
      return fallback;
    }
  }

  // 時計は描画・書き出しのたびに読み直す（init で1回取得して使い回さない / 裁定#76）。
  // 1回の読み取りから「保存する瞬間」と「現地の暦日」の両方を作る
  // （別々に読むと、ファイル名と記録が違う瞬間から生まれる経路ができる）
  function readClock() {
    const raw = safely('now', () => nowFn(), '');
    const date = toInstant(raw);
    if (date === null) {
      // 時計が読めない。推測で日付を作らず、暦日を空にして催促側（warn）へ倒す。
      // 沈黙させない（裁定#44）
      logError('now', raw);
      return { instant: typeof raw === 'string' ? raw : String(raw), today: '' };
    }
    return { instant: date.toISOString(), today: toLocalDateISO(date) };
  }

  const listItems = () => {
    const list = safely(
      'listAll',
      () => (typeof store.listAll === 'function' ? store.listAll() : []),
      [],
    );
    return Array.isArray(list) ? list : [];
  };

  const readMeta = () =>
    plainObject(
      safely('getMeta', () => (typeof store.getMeta === 'function' ? store.getMeta() : {}), {}),
    );

  let tools = null;
  if (root !== null) {
    tools = buildTools(doc);
    // 先に空にしてから差し込む（逆順にすると、代入で子要素が消えて何も表示されない）
    if (typeof root.innerHTML === 'string') root.innerHTML = '';
    if (typeof root.appendChild === 'function') root.appendChild(tools.wrapper);
  }

  const setText = (el, text) => {
    if (el !== null && el !== undefined) el.textContent = String(text);
  };
  const setStatus = (text) => setText(tools === null ? null : tools.status, text);
  const setError = (text) => setText(tools === null ? null : tools.error, text);

  // バナーを描き直す。todayISO（現地の暦日）を省略すると時計を読み直す（裁定#76）
  function showBanner(todayISO) {
    const today = todayISO === undefined ? readClock().today : String(todayISO);
    // 保存されているのは瞬間（UTC）。日数を数える直前に現地の暦日へ直す（裁定#75）。
    // 先頭10文字を切るとUTCの暦日になり、日本時間の朝に書き出しても「1日経過」になる
    const state = bannerState(localDayOf(readMeta().lastBackupAt), today);
    if (bannerEl !== null) {
      const node = createNode(doc, 'p', 'backup-banner backup-banner--' + state.level, state.text);
      if (typeof bannerEl.innerHTML === 'string') bannerEl.innerHTML = '';
      if (typeof bannerEl.appendChild === 'function') bannerEl.appendChild(node);
    }
    return state;
  }

  function scheduleRevoke(urlApi, url) {
    const revoke = () => safely('revoke', () => urlApi.revokeObjectURL(url), null);
    const timer = typeof scope.setTimeout === 'function' ? scope.setTimeout : null;
    if (timer === null) {
      revoke();
      return;
    }
    let scheduled = false;
    try {
      timer.call(scope, revoke, REVOKE_DELAY_MS);
      scheduled = true;
    } catch (err) {
      logError('revoke', err);
    }
    if (!scheduled) revoke();
  }

  // 端末へのダウンロード。objectURL は必ず解放する
  function saveFile(json, name) {
    const BlobCtor = scope.Blob;
    const urlApi = scope.URL;
    const usable =
      typeof BlobCtor === 'function'
      && urlApi !== null
      && urlApi !== undefined
      && typeof urlApi.createObjectURL === 'function'
      && typeof urlApi.revokeObjectURL === 'function';
    if (!usable) {
      logError('save', 'Blob / URL が使えない環境です');
      return { ok: false, code: 'env.save', message: EXPORT_UNSUPPORTED };
    }

    let url = '';
    let anchor = null;
    try {
      const blob = new BlobCtor([json], { type: JSON_MIME });
      url = String(urlApi.createObjectURL(blob));
      anchor = doc.createElement('a');
      anchor.href = url;
      anchor.download = name;
      hideElement(anchor);
      const body = doc.body === null || doc.body === undefined ? null : doc.body;
      let parent = null;
      if (root !== null && typeof root.appendChild === 'function') parent = root;
      else if (body !== null && typeof body.appendChild === 'function') parent = body;
      if (parent !== null) parent.appendChild(anchor);
      if (typeof anchor.click !== 'function') throw new Error('a.click が使えない環境です');
      anchor.click();
      return { ok: true, url, name };
    } catch (err) {
      logError('save', err);
      return { ok: false, code: 'save.failed', message: EXPORT_FAILED };
    } finally {
      if (anchor !== null) {
        safely(
          'detach',
          () => {
            if (typeof anchor.remove === 'function') anchor.remove();
          },
          null,
        );
      }
      if (url !== '') scheduleRevoke(urlApi, url);
    }
  }

  // 書き出し。ファイル名の日付と lastBackupAt は同じ時刻から作る（両者がずれる経路を作らない）。
  // ファイル名には現地の暦日を、記録には瞬間そのままを使う（裁定#75）
  function exportJson() {
    const clock = readClock();
    const items = listItems();
    const name = backupFileName(clock.today);

    let json = '';
    try {
      json = backupJsonText(items, readMeta());
    } catch (err) {
      logError('build', err);
      setStatus('');
      setError(EXPORT_FAILED);
      return { ok: false, code: 'build.failed' };
    }

    const saved = saveFile(json, name);
    if (saved.ok !== true) {
      // 書き出せていないのに「本日」にしない（lastBackupAt は触らない）
      setStatus('');
      setError(saved.message);
      return saved;
    }

    const meta = safely(
      'setMeta',
      () => (typeof store.setMeta === 'function' ? store.setMeta({ lastBackupAt: clock.instant }) : null),
      null,
    );
    const metaOk = plainObject(meta).ok === true;
    setError('');
    setStatus(
      `${name} を書き出しました（${items.length}件）` + (metaOk ? '' : META_NOT_SAVED),
    );
    showBanner(clock.today);
    return { ok: true, name, json, metaOk, url: saved.url };
  }

  // 読み込んだ本文を適用する。全件置き換えのみ。1件でも不正なら何も書かない
  function applyText(text) {
    const plan = importPlan(text, listItems().length);
    if (plan.ok !== true) {
      setStatus('');
      setError(importErrorText(plan.errors));
      return { ok: false, errors: plan.errors };
    }

    const confirmFn = typeof scope.confirm === 'function' ? scope.confirm : null;
    if (confirmFn === null) {
      logError('confirm', '確認の表示ができない環境です');
      setStatus('');
      setError(CONFIRM_UNSUPPORTED);
      return { ok: false, code: 'env.confirm' };
    }

    let agreed = false;
    try {
      agreed = confirmFn.call(scope, plan.confirmText) === true;
    } catch (err) {
      logError('confirm', err);
      setStatus('');
      setError(CONFIRM_UNSUPPORTED);
      return { ok: false, code: 'env.confirm' };
    }
    if (!agreed) {
      setStatus(IMPORT_CANCELLED);
      setError('');
      return { ok: false, code: 'cancelled' };
    }

    const result = plainObject(
      safely(
        'replaceAll',
        () =>
          typeof store.replaceAll === 'function' ? store.replaceAll(plan.items, plan.meta) : null,
        null,
      ),
    );
    if (result.ok !== true) {
      const errors = Array.isArray(result.errors) ? result.errors : [];
      setStatus('');
      setError(errors.length > 0 ? importErrorText(errors) : IMPORT_FAILED_UNKNOWN);
      return { ok: false, errors };
    }

    setError('');
    setStatus(`${plan.items.length}件を読み込みました（全件置き換え）`);
    showBanner();
    // 置き換えが済んだときだけ知らせる。投げられなくても読み込みは成功しているので止めない
    safely('imported', () => doc.dispatchEvent(new CustomEvent(EVENT_IMPORTED)), null);
    safely('refresh', () => refresh(), null);
    return { ok: true, items: plan.items };
  }

  // 同じファイルを選び直せるように、処理後は選択状態を空に戻す
  function resetFileInput() {
    if (tools === null || tools.fileInput === null || tools.fileInput === undefined) return;
    safely(
      'reset',
      () => {
        tools.fileInput.value = '';
      },
      null,
    );
  }

  function handleFile(file) {
    if (file === null || file === undefined) {
      return Promise.resolve({ ok: false, code: 'file.none' });
    }
    if (typeof file.text !== 'function') {
      logError('read', 'File.text が使えない環境です');
      setStatus('');
      setError(IMPORT_UNSUPPORTED);
      resetFileInput();
      return Promise.resolve({ ok: false, code: 'env.read' });
    }

    let pending = null;
    try {
      pending = Promise.resolve(file.text());
    } catch (err) {
      logError('read', err);
      setStatus('');
      setError(IMPORT_READ_FAILED);
      resetFileInput();
      return Promise.resolve({ ok: false, code: 'file.read' });
    }

    return pending
      .then(
        (text) => applyText(String(text)),
        (err) => {
          logError('read', err);
          setStatus('');
          setError(IMPORT_READ_FAILED);
          return { ok: false, code: 'file.read' };
        },
      )
      .then(
        (result) => {
          resetFileInput();
          return result;
        },
        (err) => {
          logError('apply', err);
          setStatus('');
          setError(IMPORT_FAILED_UNKNOWN);
          resetFileInput();
          return { ok: false, code: 'apply.failed' };
        },
      );
  }

  function firstFile(input) {
    const files = input === null || input === undefined ? null : input.files;
    if (files === null || files === undefined) return null;
    const length = Number(files.length);
    if (!Number.isInteger(length) || length < 1) return null;
    const file = files[0];
    return file === undefined ? null : file;
  }

  function addListener(target, type, handler) {
    if (target !== null && target !== undefined && typeof target.addEventListener === 'function') {
      target.addEventListener(type, handler);
    }
  }

  if (tools !== null) {
    addListener(tools.exportButton, 'click', () => exportJson());
    addListener(tools.fileInput, 'change', () => handleFile(firstFile(tools.fileInput)));
  }

  // ホーム画面から開いたPWAは常駐するので、背面から戻った時点が
  // requirements 1-10 の「開いた時点」にあたる（裁定#76）。日付が変わったのに
  // 前日基準の経過日数が出たままにならないよう、可視に戻ったらバナーを描き直す。
  // addEventListener が無い環境では付けない（起動を止めない / 裁定#44）
  function onVisible() {
    if (doc.visibilityState === 'hidden') return;
    safely('visibilitychange', () => showBanner(), null);
  }
  addListener(doc, 'visibilitychange', onVisible);

  const state = showBanner();

  return { tools, bannerEl, banner: state, exportJson, handleFile, applyText, showBanner };
}
