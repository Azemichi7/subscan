// T-011: .ics（iCalendar / RFC 5545）の書き出し。更新日をカレンダーに相乗りさせて通知する
//        （requirements 1-7 / 1-4 / 1-10 / ADR 0004）。
//
// 方針:
//   - buildIcs / icsFileName は純粋関数。暦日（'YYYY-MM-DD'）を引数で受け取り、
//     時計もタイムゾーンも読まない（裁定#75）。同じ入力からは完全に同じ文字列を返す（再現性）
//   - 繰り越し後の次回更新日・トライアル判定・警告日数・各月の日数は js/dates.js に委ね、
//     暦の規則をこのファイルに作らない（3つ目の実装を増やさない / 裁定#57・#78）
//   - 書き出しは端末内で完結する。外へ送る手段は書かない（検査: test/no-network.test.js）
//   - ブラウザAPI（Blob / URL / setTimeout / 時計 / document）は init の第2引数で差し替えられる
//     （既定値つきの追加引数と戻り値は裁定#46。app.js は init(ctx) の1引数で呼ぶ）
//   - 例外を沈黙させない（裁定#44）。失敗は console.error に出し、外部へは一切送らない
//
// .ics 仕様（1文字単位でチケットに従う。requirements 1-7）:
//   - 行末は CRLF。1行が75オクテットを超えたら折り返し、続きの行は半角スペースで始める。
//     折り返しはコードポイント境界でのみ行い、マルチバイト文字を壊さない
//   - active の項目のみ出力する。停止済み・トライアル判定・繰り越しは dates.js の計算に従う
//   - VEVENT には DESCRIPTION / RRULE を出さない。金額は一切出さない（タイトルはサービス名＋語のみ）

import { nextRenewalDate, isTrial, warnDaysFor, daysInMonth } from './dates.js';

const CRLF = '\r\n';
// RFC 5545 3.1: 1行は改行を除き75オクテット以内。超えたら折り返す
const MAX_OCTETS = 75;
const ICS_MIME = 'text/calendar;charset=utf-8';
// click 直後に解放するとダウンロードが始まる前にURLが消える端末があるため、少し待って解放する
const REVOKE_DELAY_MS = 1000;

// 瞬間（時刻つきISO文字列）の形。Z でも ±hh:mm でもよい（RFC 3339 は小文字 t / z も許す）。
// オフセットの無い値は現地解釈になり枠を言い当てられないので受けない（裁定#75 / 推測で補わない）
const INSTANT =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

// ブラウザとNodeの両方にある Web 標準。UTF-8 のオクテット数を測るために使う（Buffer はブラウザに無い）
const TEXT_ENCODER = new TextEncoder();

function octets(text) {
  return TEXT_ENCODER.encode(text).length;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function pad4(value) {
  return String(value).padStart(4, '0');
}

// 'YYYY-MM-DD' → 'YYYYMMDD'（.ics の DATE 値の形）
function compactDate(iso) {
  return typeof iso === 'string' ? iso.replace(/-/g, '') : '';
}

// .ics のテキスト値のエスケープ（RFC 5545 3.3.11 / チケットの仕様に従う）。
// 逆スラッシュを最初に置換する（後続の置換が増やした \ を二重化しないため）
function escapeText(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

// 終日予定の DTEND は DTSTART の翌日。各月の日数は dates.js の daysInMonth を使い、
// 閏年・月末の規則をここに書かない（裁定#57）。月・年の繰り上がりだけを素の算術で行う
function nextDayISO(iso) {
  const matched = DATE_ONLY.exec(typeof iso === 'string' ? iso : '');
  if (matched === null) return null;
  let year = Number(matched[1]);
  let month = Number(matched[2]);
  let day = Number(matched[3]);
  const last = daysInMonth(year, month);
  if (last === null) return null;
  if (day < last) {
    day += 1;
  } else if (month < 12) {
    month += 1;
    day = 1;
  } else {
    year += 1;
    month = 1;
    day = 1;
  }
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

// 予定のタイトル。トライアル中は「終了」、それ以外は「更新」。金額は入れない（requirements 1-7）。
// トライアル判定は保存フラグではなく計算で行う（requirements 1-10 / dates.js に委ねる）
function summaryText(item, todayISO) {
  const name = typeof item.name === 'string' ? item.name : String(item.name ?? '');
  const suffix = isTrial(item, todayISO) ? ' トライアル終了' : ' 更新';
  return name + suffix;
}

// 1行を75オクテット以内に折り返す。コードポイント単位で区切り、続きの行は半角スペースで始める。
// 連結（CRLF＋先頭スペースを除去）すると元の1行に戻る
function foldLine(line) {
  if (octets(line) <= MAX_OCTETS) return line;
  const pieces = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of Array.from(line)) {
    const size = octets(ch);
    if (currentBytes + size > MAX_OCTETS) {
      pieces.push(current);
      // 続きの行の先頭スペースも75オクテットの枠に含める
      current = ' ';
      currentBytes = 1;
    }
    current += ch;
    currentBytes += size;
  }
  pieces.push(current);
  return pieces.join(CRLF);
}

// 1項目 → VEVENT の論理行の配列。出せない項目（active でない / 日付が計算できない）は null
function eventLines(item, todayISO) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  if (item.status !== 'active') return null;

  const start = nextRenewalDate(item, todayISO);
  if (start === null) return null;
  const end = nextDayISO(start);
  if (end === null) return null;

  const escapedSummary = escapeText(summaryText(item, todayISO));
  // active かつ有効なサイクルの項目では warnDaysFor は整数を返す。
  // 返らない異常値は 0（当日前のみ鳴らさない -P0D）に倒し、沈黙させず不正な TRIGGER を書かない
  const warn = warnDaysFor(item);
  const triggerDays = Number.isInteger(warn) ? warn : 0;

  return [
    'BEGIN:VEVENT',
    `UID:${item.id}@subscan.local`,
    `DTSTAMP:${compactDate(todayISO)}T000000Z`,
    `DTSTART;VALUE=DATE:${compactDate(start)}`,
    `DTEND;VALUE=DATE:${compactDate(end)}`,
    `SUMMARY:${escapedSummary}`,
    'SEQUENCE:0',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `TRIGGER;RELATED=START:-P${triggerDays}D`,
    `DESCRIPTION:${escapedSummary}`,
    'END:VALARM',
    'END:VEVENT',
  ];
}

// 全件から1つの .ics 文字列を組み立てる純粋関数。
// options.todayISO は暦日（'YYYY-MM-DD'）。時計は読まない（呼び出し側が押した時点の暦日を渡す）
export function buildIcs(items, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const todayISO = typeof opts.todayISO === 'string' ? opts.todayISO : '';
  const list = Array.isArray(items) ? items : [];

  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//subscan//JP', 'CALSCALE:GREGORIAN'];
  for (const item of list) {
    const event = eventLines(item, todayISO);
    if (event !== null) lines.push(...event);
  }
  lines.push('END:VCALENDAR');

  // 各論理行を折り返してから CRLF でつなぐ。末尾にも CRLF を付ける（各行が CRLF で終わる）
  return lines.map(foldLine).join(CRLF) + CRLF;
}

// 書き出すファイル名。検証済みの暦日だけを埋める純粋関数
export function icsFileName(todayISO) {
  return `subscan-${todayISO}.ics`;
}

// --- 画面（DOM） ---

function logError(label, detail) {
  // 端末のコンソールにだけ出す。外へは出さない（裁定#44）
  if (console && typeof console.error === 'function') console.error('ics: ' + label, detail);
}

function plainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

// Date（瞬間）→ 現地（端末）の暦日 'YYYY-MM-DD'。toISOString の先頭10文字はUTCの暦日なので使わない（裁定#75）
function toLocalDateISO(date) {
  if (date === null || date === undefined || typeof date.getFullYear !== 'function') return '';
  const value = date.getTime();
  if (typeof value !== 'number' || Number.isNaN(value)) return '';
  return `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

// 文字列 / Date → 瞬間を表す Date。読めなければ null。
// 任意の文字列を new Date に渡す前に形を照合する（実装依存の解釈に委ねない）
function toInstant(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!INSTANT.test(text)) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function createNode(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

// 一時的に作る <a> を見せない。hidden 属性とインラインの display:none !important の両方（裁定#52）。
// [hidden] セレクタは css/gate.css が唯一定義する（裁定#47）ので、ここでは属性とインラインだけに頼る
function hideElement(el) {
  if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
  const style = el.style;
  if (style !== null && typeof style === 'object' && typeof style.setProperty === 'function') {
    style.setProperty('display', 'none', 'important');
  }
}

// 書き出しボタンと運用注記。文言はすべて静的で、外から受けた値を混ぜない
function buildTools(doc) {
  const wrapper = createNode(doc, 'div', 'ics', '');
  const exportButton = doc.createElement('button');
  // type を明示する。将来 form 要素の中に置かれても送信ボタンにならない（裁定#62 と同じ向き）
  exportButton.setAttribute('type', 'button');
  exportButton.className = 'ics__export';
  exportButton.textContent = 'カレンダー用ファイル（.ics）を書き出す';
  wrapper.appendChild(exportButton);

  const note = createNode(
    doc,
    'p',
    'ics__note',
    '更新したら毎回この全件ファイルを取り込んでください（同じ予定は上書きされます）',
  );
  wrapper.appendChild(note);

  return { wrapper, exportButton, note };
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

  if (doc === null || doc === undefined || typeof doc.createElement !== 'function') return null;

  const root = els.toolsIcs === undefined || els.toolsIcs === null ? null : els.toolsIcs;

  function safely(label, run, fallback) {
    try {
      return run();
    } catch (err) {
      logError(label, err);
      return fallback;
    }
  }

  // 「今日」は書き出しボタンを押した時点で読み直し、現地の暦日にする（裁定#75・#76）。
  // この画面は日付由来の表示を持たないので visibilitychange での再描画は不要（チケット指定）
  function readToday() {
    const raw = safely('now', () => nowFn(), '');
    const date = toInstant(raw);
    if (date === null) {
      logError('now', raw);
      return '';
    }
    return toLocalDateISO(date);
  }

  const listItems = () => {
    const list = safely(
      'listAll',
      () => (typeof store.listAll === 'function' ? store.listAll() : []),
      [],
    );
    return Array.isArray(list) ? list : [];
  };

  let tools = null;
  if (root !== null) {
    tools = buildTools(doc);
    // 先に空にしてから差し込む（逆順にすると、代入で子要素が消えて何も表示されない）
    if (typeof root.innerHTML === 'string') root.innerHTML = '';
    if (typeof root.appendChild === 'function') root.appendChild(tools.wrapper);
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
  function saveFile(text, name) {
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
      return { ok: false, code: 'env.save' };
    }

    let url = '';
    let anchor = null;
    try {
      const blob = new BlobCtor([text], { type: ICS_MIME });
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
      return { ok: false, code: 'save.failed' };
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

  // 書き出し。今日の暦日はこの時点で読み、ファイル名と DTSTAMP を同じ暦日から作る
  function exportIcs() {
    const todayISO = readToday();
    const items = listItems();
    const name = icsFileName(todayISO);

    let text = '';
    try {
      text = buildIcs(items, { todayISO });
    } catch (err) {
      logError('build', err);
      return { ok: false, code: 'build.failed' };
    }

    const saved = saveFile(text, name);
    if (saved.ok !== true) return saved;
    return { ok: true, name, text, today: todayISO, url: saved.url };
  }

  function addListener(target, type, handler) {
    if (target !== null && target !== undefined && typeof target.addEventListener === 'function') {
      target.addEventListener(type, handler);
    }
  }

  if (tools !== null) {
    addListener(tools.exportButton, 'click', () => exportIcs());
  }

  return { tools, exportIcs, saveFile };
}
