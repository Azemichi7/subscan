// T-009: JSONの書き出し / 読み込みと催促バナー（js/backup.js）のテスト
//
// 検査の方針:
//   - 判定・文言・計画（backupFileName / bannerState / importPlan / importErrorText）は純粋関数なので
//     偽DOMを通さず直接呼ぶ。期待値はこのファイルにリテラルで書き、実装の定数を import しない（裁定#23）
//   - 保存層は**本物の js/store.js を偽ストレージの上で動かす**。store を自作のスタブに置き換えると
//     「全件置き換えのはずが1件に潰れる」「id重複を見逃す」「容量超過で失敗しない」といった
//     現実より緩い検査になる（裁定#48）。偽ストレージ側には容量上限と削除系の呼び出し検出を入れる
//   - 偽DOMは本物より緩くしない:
//       * 属性名は小文字に正規化して保持する（ブラウザと同じ）
//       * innerHTML と children を連動させる（代入で子が消え、追加すると innerHTML に現れる）
//       * URL.createObjectURL は呼ぶたびに別のURLを返し、Blob 以外を渡されたら TypeError を投げる
//       * 操作の順序（objectURL生成 → click → 解放）を1本のログに記録し、順序そのものを検査する
//   - 時計は固定しない。呼ぶたびに進む時計を使い、日付を跨いだ2回目の書き出しも見る（裁定#50）
//   - 「今日」が現地日付になったため（裁定#75）、暦日のリテラルを書く検査は
//     TZ を明示しないと実行環境次第で落ちる。withTZ で枠を固定し、UTCより進む枠（Asia/Tokyo）と
//     遅れる枠（America/Los_Angeles）の両方で見る。片側だけだと符号の誤りが残る
//   - ソースのテキスト検査（禁止トークン）は**コメントを除去せずに**行う（裁定#63）。
//     検出器が生きていることも、検出されるべきサンプルで毎回確かめる
//   - テストデータは実在しないダミーのみ（RULES.md）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  backupFileName,
  backupJsonText,
  bannerState,
  importErrorText,
  importPlan,
  init,
  isoDatePart,
  localDayOf,
  toLocalDateISO,
} from '../js/backup.js';
// ERROR_CODES は検査対象（js/backup.js の文言表）ではなく別モジュールの契約なので import してよい。
// 受け入れ条件8-b が「ERROR_CODES 全件に専用の文言がある」ことを下限で見る（裁定#54）
import { buildBackup, ERROR_CODES } from '../js/model.js';
import { createStore } from '../js/store.js';
// 枠の一致を見るためだけに import する（受け入れ条件7で認められている）。
// js/backup.js 側からは import しない（画面モジュール同士の import は不可 / 裁定#78）
import { toTodayISO } from '../js/ui-list.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'js', 'backup.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// 期待値はチケットの仕様表をそのまま書く（実装から取らない）
const TEXT_NEVER = 'まだJSONを書き出していません。書き出しておくとデータを失いません';
const TEXT_TODAY = '最終バックアップ: 本日';
const LABEL_EXPORT = 'JSONを書き出す';
const LABEL_IMPORT = 'JSONを読み込む';
const STORAGE_KEY = 'subscan.v1';

// 検査するタイムゾーン。UTCより進む枠と遅れる枠の両方を入れる
// （片側だけだと「現地の暦日を作るときの符号の誤り」を見逃す）
const TZS = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles'];

// 時間帯を一時的に差し替える（裁定#67 と同じ方法）。try/finally で必ず元へ戻す。
// Node は process.env.TZ への代入でタイムゾーンのキャッシュを捨てるので、
// この中で作った Date はその地域の暦日を返す
function withTZ(tz, run) {
  const original = process.env.TZ;
  const restore = () => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  };
  process.env.TZ = tz;
  let out = null;
  try {
    out = run();
  } catch (err) {
    restore();
    throw err;
  }
  // run が Promise を返す場合は決着まで差し替えたままにしてから戻す
  // （node:test は1ファイル内の test を逐次実行するので、他の検査と混ざらない）
  if (out !== null && typeof out === 'object' && typeof out.then === 'function') {
    return out.then(
      (value) => {
        restore();
        return value;
      },
      (err) => {
        restore();
        throw err;
      },
    );
  }
  restore();
  return out;
}

// withTZ 自身が効いていることを先に確かめる（効かない環境だと以下の検査が空振りになる）
test('検査の前提: withTZ が実際に時間帯を差し替え、必ず元へ戻る', () => {
  const before = process.env.TZ;
  const instant = '2026-12-06T17:30:00.000Z';
  const tokyo = withTZ('Asia/Tokyo', () => new Date(instant).getDate());
  const utc = withTZ('UTC', () => new Date(instant).getDate());
  const la = withTZ('America/Los_Angeles', () => new Date(instant).getDate());
  assert.equal(tokyo, 7, 'Asia/Tokyo に切り替わっていない');
  assert.equal(utc, 6, 'UTC に切り替わっていない');
  assert.equal(la, 6, 'America/Los_Angeles に切り替わっていない');
  assert.equal(process.env.TZ, before, 'TZ が元へ戻っていない');
  assert.throws(
    () => withTZ('Asia/Tokyo', () => {
      throw new Error('x');
    }),
    /x/,
  );
  assert.equal(process.env.TZ, before, '例外のときに TZ が元へ戻っていない');
});

test('検査の前提: withTZ は非同期の決着まで待ってから時間帯を戻す', async () => {
  const before = process.env.TZ;
  const seen = await withTZ('Asia/Tokyo', async () => {
    await Promise.resolve();
    return new Date('2026-12-06T17:30:00.000Z').getDate();
  });
  assert.equal(seen, 7, '非同期の途中で TZ が戻ってしまっている');
  assert.equal(process.env.TZ, before);
});

// ---------------------------------------------------------------- 偽ストレージ

// Map を包んだ偽ストレージ。本物に寄せて length / key(i) も持たせる。
// removeItem / clear は呼ばれたら即座に例外を投げる（削除系の呼び出しを実行順に依存せず検出する）。
// maxBytes を渡すと容量上限のある端末を再現する（上限なしのスタブは現実より緩い / 裁定#48）
function createFakeStorage(initial = {}, options = {}) {
  const map = new Map(Object.entries(initial));
  const api = {
    snapshot: () => JSON.stringify([...map.entries()]),
    keys: () => [...map.keys()],
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      const text = String(value);
      if (options.maxBytes !== undefined) {
        const used = [...map.entries()].reduce(
          (total, [k, v]) => total + (k === key ? 0 : k.length + v.length),
          0,
        );
        if (used + key.length + text.length > options.maxBytes) {
          const error = new Error('quota exceeded');
          error.name = 'QuotaExceededError';
          throw error;
        }
      }
      map.set(key, text);
    },
    removeItem(key) {
      throw new Error('removeItem が呼ばれた（削除系APIを呼んではいけない）: ' + String(key));
    },
    clear() {
      throw new Error('clear が呼ばれた（削除系APIを呼んではいけない）');
    },
  };
  Object.defineProperty(api, 'length', { get: () => map.size });
  api.key = (index) => [...map.keys()][index] ?? null;
  return api;
}

// ---------------------------------------------------------------- 偽DOM

function serializeChild(child) {
  const tag = String(child.tagName).toLowerCase();
  const cls = child.className ? ' class="' + child.className + '"' : '';
  return '<' + tag + cls + '>' + child.textContent + String(child.innerHTML) + '</' + tag + '>';
}

function createFakeElement(tag, doc) {
  const el = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: doc,
    attrs: new Map(),
    children: [],
    parentNode: null,
    className: '',
    textContent: '',
    listeners: new Map(),
    styleCalls: [],
    clicks: 0,
    setAttribute(name, value) {
      this.attrs.set(String(name).toLowerCase(), String(value));
    },
    getAttribute(name) {
      const key = String(name).toLowerCase();
      return this.attrs.has(key) ? this.attrs.get(key) : null;
    },
    hasAttribute(name) {
      return this.attrs.has(String(name).toLowerCase());
    },
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    remove() {
      const parent = this.parentNode;
      if (parent === null) return;
      const index = parent.children.indexOf(this);
      if (index >= 0) parent.children.splice(index, 1);
      this.parentNode = null;
    },
    addEventListener(type, handler) {
      const key = String(type);
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(handler);
    },
    // 登録されたリスナを呼ぶ。戻り値は最後のリスナの戻り値（Promise を待つため）
    fire(type, event = {}) {
      const handlers = this.listeners.get(String(type)) ?? [];
      let last;
      for (const handler of handlers) last = handler(event);
      return last;
    },
    click() {
      this.clicks += 1;
      // 「生きた objectURL を持ったまま押されたか」を順序で検査できるよう、1本のログに残す
      doc.log.push({
        op: 'click:' + String(this.tagName).toLowerCase(),
        href: this.href,
        download: this.download,
        attached: this.parentNode !== null,
        hidden: this.hasAttribute('hidden'),
      });
      this.fire('click', {});
    },
  };

  el.style = {
    setProperty(name, value, priority) {
      el.styleCalls.push({
        name: String(name),
        value: String(value),
        priority: priority === undefined || priority === null ? '' : String(priority),
      });
    },
  };

  // 本物の DOM では innerHTML への代入で既存の子要素が消え、子を追加すると innerHTML に現れる
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    enumerable: true,
    configurable: true,
    get() {
      return html + el.children.map(serializeChild).join('');
    },
    set(value) {
      html = String(value);
      el.children.length = 0;
    },
  });

  return el;
}

function createFakeDocument(options = {}) {
  const doc = {
    created: [],
    log: [],
    listeners: [],
    createElement(tag) {
      const el = createFakeElement(String(tag), doc);
      doc.created.push(el);
      return el;
    },
  };
  // 本物の document と同じく addEventListener を持つ（登録されたことを数えられるように
  // 保持する）。持たない端末は withoutDocListener で再現する（裁定#48）
  if (options.withoutDocListener !== true) {
    doc.addEventListener = (type, handler) => {
      doc.listeners.push({ type: String(type), handler });
    };
  }
  doc.dispatch = (type) => {
    const matched = doc.listeners.filter((entry) => entry.type === String(type));
    for (const entry of matched) entry.handler({ type: String(type) });
    return matched.length;
  };
  doc.body = createFakeElement('body', doc);
  return doc;
}

// index.html の9セクションに対応する ctx.els
const EL_KEYS = [
  'bootErrors',
  'installGate',
  'backupBanner',
  'totals',
  'alerts',
  'list',
  'form',
  'toolsBackup',
  'toolsIcs',
];

// ---------------------------------------------------------------- 偽ブラウザAPI

// 呼ぶたびに進む時計（本物と同じく毎回違う値になる）。set で日付を跨がせる
function createClock(startIso, stepMs = 1000) {
  let current = Date.parse(startIso);
  let calls = 0;
  const fn = () => {
    const value = new Date(current).toISOString();
    current += stepMs;
    calls += 1;
    return value;
  };
  fn.set = (iso) => {
    current = Date.parse(iso);
  };
  fn.calls = () => calls;
  return fn;
}

function createView(doc, options = {}) {
  const urls = { created: [], revoked: [], live: new Set() };
  const timers = [];
  const confirms = [];
  let counter = 0;

  function FakeBlob(parts, opts) {
    // 本物の Blob() は列挙可能なシーケンス以外で TypeError を投げる
    if (!Array.isArray(parts)) throw new TypeError('Blob: parts が配列ではない');
    this.parts = parts.map((part) => String(part));
    this.type = String(
      opts !== null && typeof opts === 'object' && opts.type !== undefined ? opts.type : '',
    );
    this.body = this.parts.join('');
    doc.log.push({ op: 'blob', type: this.type, body: this.body });
  }

  const view = {
    urls,
    timers,
    confirms,
    confirmAnswer: options.confirmAnswer === undefined ? true : options.confirmAnswer,
    Blob: FakeBlob,
    URL: {
      createObjectURL(blob) {
        // 本物は Blob 以外で TypeError を投げる（何を渡しても通るスタブにしない）
        if (!(blob instanceof FakeBlob)) throw new TypeError('createObjectURL: Blob ではない');
        counter += 1;
        const url = 'blob:fake-' + String(counter);
        urls.created.push({ url, blob });
        urls.live.add(url);
        doc.log.push({ op: 'create', url, body: blob.body, type: blob.type });
        return url;
      },
      revokeObjectURL(url) {
        const key = String(url);
        urls.revoked.push(key);
        urls.live.delete(key);
        doc.log.push({ op: 'revoke', url: key });
      },
    },
    confirm(text) {
      confirms.push(String(text));
      if (options.confirmThrows === true) throw new Error('confirm に失敗');
      return view.confirmAnswer;
    },
    setTimeout(handler, ms) {
      timers.push({ handler, ms });
      return timers.length;
    },
  };

  view.runTimers = () => {
    const pending = timers.splice(0, timers.length);
    for (const timer of pending) timer.handler();
    return pending.length;
  };

  if (options.withoutBlob === true) delete view.Blob;
  if (options.withoutUrl === true) delete view.URL;
  if (options.withoutConfirm === true) delete view.confirm;
  if (options.withoutTimer === true) delete view.setTimeout;

  return view;
}

// console.error を差し替えて、出た内容を集める（沈黙していないことを確かめる）
function captureError(run) {
  const original = console.error;
  const messages = [];
  console.error = (...args) => {
    messages.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    return { result: run(), messages };
  } finally {
    console.error = original;
  }
}

async function captureErrorAsync(run) {
  const original = console.error;
  const messages = [];
  console.error = (...args) => {
    messages.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const result = await run();
    return { result, messages };
  } finally {
    console.error = original;
  }
}

// ---------------------------------------------------------------- ダミーデータ

// 実在しないダミーのみ（RULES.md: 実在の個人情報・契約情報を使わない）
function dummyItem(n, overrides = {}) {
  return Object.assign(
    {
      id: 'dummy-000' + String(n),
      name: 'ダミーサービス' + String(n),
      amount: 500 + n,
      cycle: 'monthly',
      renewalAnchor: '2026-12-01',
      paymentMethod: 'ダミー支払い',
      memo: 'テスト用',
      startDate: null,
      trialEndDate: null,
      status: 'active',
      warnDaysOverride: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
    overrides,
  );
}

const backupTextOf = (items, meta = {}) => JSON.stringify(buildBackup(items, meta));

function createFile(text, options = {}) {
  const file = {
    name: options.name === undefined ? 'subscan-backup-2026-11-23.json' : options.name,
    type: 'application/json',
  };
  if (options.withoutText !== true) {
    file.text = () => {
      if (options.readThrows === true) throw new Error('text() が同期で失敗');
      if (options.readRejects === true) return Promise.reject(new Error('read failed'));
      return Promise.resolve(text);
    };
  }
  return file;
}

// ---------------------------------------------------------------- 一式の組み立て

function createFixture(options = {}) {
  const doc = createFakeDocument(options);
  const view = createView(doc, options);
  // 既定の瞬間は 12:00Z。TZS のどの地域でも同じ暦日（2026-11-23）になるので、
  // 暦日のリテラルを書いた検査を進む枠と遅れる枠の両方でそのまま走らせられる
  const clock = createClock(options.startIso === undefined ? '2026-11-23T12:00:00.000Z' : options.startIso);
  const storage = createFakeStorage(options.storage, options);
  // 保存層は本物。store 自身の時計も進む時計にする
  const store = createStore(storage, createClock('2026-11-20T00:00:00.000Z'));
  const els = {};
  for (const key of EL_KEYS) els[key] = createFakeElement('section', doc);
  if (options.withoutToolsBackup === true) els.toolsBackup = null;
  if (options.withoutBanner === true) els.backupBanner = null;
  let refreshCalls = 0;
  const ctx = {
    store,
    els,
    refresh() {
      refreshCalls += 1;
    },
  };
  const fixture = {
    doc,
    view,
    clock,
    storage,
    store,
    els,
    ctx,
    refreshes: () => refreshCalls,
    seed(items) {
      const result = store.replaceAll(items, { lastBackupAt: null });
      assert.equal(result.ok, true, '前提データの投入に失敗した: ' + JSON.stringify(result.errors));
      return result;
    },
    start() {
      return init(ctx, { doc, view, now: clock });
    },
    bannerText: () => els.backupBanner.children.map((child) => child.textContent).join(''),
    bannerClass: () => els.backupBanner.children.map((child) => child.className).join(''),
  };
  return fixture;
}

const findAll = (el, tag) => {
  const found = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (String(child.tagName).toLowerCase() === tag) found.push(child);
      walk(child);
    }
  };
  walk(el);
  return found;
};

const allText = (el) => {
  let text = el.textContent;
  for (const child of el.children) text += allText(child);
  return text;
};

// ================================================================ backupFileName

test('backupFileName: 規定の形（受け入れ条件2）', () => {
  assert.equal(backupFileName('2026-11-23'), 'subscan-backup-2026-11-23.json');
  assert.equal(backupFileName('2026-01-01'), 'subscan-backup-2026-01-01.json');
  assert.equal(backupFileName('2028-02-29'), 'subscan-backup-2028-02-29.json');
});

test('backupFileName: ISO日時でも暦日の部分だけを使う（T / t の両方）', () => {
  assert.equal(backupFileName('2026-11-23T04:05:06.789Z'), 'subscan-backup-2026-11-23.json');
  assert.equal(backupFileName('2026-11-23t04:05:06+09:00'), 'subscan-backup-2026-11-23.json');
});

test('backupFileName: 前後の空白は落とす（4変形: 空白）', () => {
  assert.equal(backupFileName('  2026-11-23  '), 'subscan-backup-2026-11-23.json');
  assert.equal(backupFileName('\n2026-11-23\t'), 'subscan-backup-2026-11-23.json');
});

test('backupFileName: 区切り記号が - 以外のものは受けない（4変形: 記号）', () => {
  for (const input of ['2026/11/23', '2026.11.23', '2026_11_23', '20261123', '2026-11-23;']) {
    assert.equal(
      backupFileName(input),
      'subscan-backup-unknown.json',
      '区切りが - でない入力を日付として受けた: ' + input,
    );
  }
});

test('backupFileName: 値の形が崩れていてもファイル名に漏れない（4変形: 値の形）', () => {
  const inputs = [
    '',
    'not a date',
    '26-11-23',
    '2026-13-01',
    '2026-00-10',
    '2026-11-32',
    '2026-02-30',
    '0999-12-31',
    '２０２６-１１-２３',
    null,
    undefined,
    20261123,
    {},
    [],
    ['2026-11-23'],
    '2026-11-23/../../etc/passwd',
    '2026-11-23"; drop',
  ];
  for (const input of inputs) {
    const name = backupFileName(input);
    assert.equal(name, 'subscan-backup-unknown.json', '不正な日付が通った: ' + String(input));
  }
});

test('backupFileName: 戻り値は常に subscan-backup- 始まり .json 終わりで、経路記号を含まない', () => {
  for (const input of ['2026-11-23', '', '../x', 42]) {
    const name = backupFileName(input);
    assert.match(name, /^subscan-backup-[0-9a-z-]+\.json$/);
    assert.equal(name.includes('/'), false);
    assert.equal(name.includes('\\'), false);
    assert.equal(name.includes('..'), false);
  }
});

test('isoDatePart: 暦として存在しない日付は空文字（判定を js/dates.js に委ねている確認）', () => {
  assert.equal(isoDatePart('2026-11-23'), '2026-11-23');
  assert.equal(isoDatePart('2026-11-23T00:00:00.000Z'), '2026-11-23');
  assert.equal(isoDatePart('2027-02-29'), '');
  assert.equal(isoDatePart('2028-02-29'), '2028-02-29');
  assert.equal(isoDatePart(null), '');
});

// ================================================================ bannerState

test('bannerState: lastBackupAt が null なら warn（受け入れ条件2）', () => {
  const state = bannerState(null, '2026-11-23');
  assert.equal(state.level, 'warn');
  assert.equal(state.days, null);
  assert.equal(state.text, TEXT_NEVER);
});

test('bannerState: 経過0日は none / days:0（受け入れ条件2）', () => {
  const state = bannerState('2026-11-23T00:00:00.000Z', '2026-11-23');
  assert.equal(state.level, 'none');
  assert.equal(state.days, 0);
  assert.equal(state.text, TEXT_TODAY);
});

test('bannerState: 7日経過は info / days:7（受け入れ条件2）', () => {
  const state = bannerState('2026-11-16T00:00:00.000Z', '2026-11-23');
  assert.equal(state.level, 'info');
  assert.equal(state.days, 7);
  assert.equal(state.text, '最終バックアップから7日経過');
});

test('bannerState: 34日経過は warn / days:34（受け入れ条件2）', () => {
  const state = bannerState('2026-10-20T00:00:00.000Z', '2026-11-23');
  assert.equal(state.level, 'warn');
  assert.equal(state.days, 34);
  assert.equal(state.text, '最終バックアップから34日経過。書き出しをおすすめします');
});

test('bannerState: しきい値は30日（29日は info、30日と31日は warn）', () => {
  const at = (days) => {
    const ms = Date.parse('2026-11-23T00:00:00.000Z') - days * 86400000;
    return new Date(ms).toISOString();
  };
  assert.equal(bannerState(at(1), '2026-11-23').level, 'info');
  assert.equal(bannerState(at(29), '2026-11-23').level, 'info');
  assert.equal(bannerState(at(29), '2026-11-23').days, 29);
  assert.equal(bannerState(at(30), '2026-11-23').level, 'warn');
  assert.equal(bannerState(at(30), '2026-11-23').days, 30);
  assert.equal(bannerState(at(31), '2026-11-23').level, 'warn');
});

test('bannerState: 月と年を跨いでも日数が合う', () => {
  assert.equal(bannerState('2025-12-31T23:59:59.999Z', '2026-01-01').days, 1);
  assert.equal(bannerState('2028-02-28T00:00:00.000Z', '2028-03-01').days, 2);
  assert.equal(bannerState('2027-02-28T00:00:00.000Z', '2027-03-01').days, 1);
});

test('bannerState: 記録が今日より後なら days は負にせず warn へ倒す（受け入れ条件8-c / 裁定#84）', () => {
  // 旧実装は「直前に書き出した」側（none / 「本日」）へ倒していたため、読み込んだJSONの meta に
  // 未来の日時が1つ入るだけで催促が永久に止まった（実測: level:'none' /「最終バックアップ: 本日」）。
  // 催促はデータ消失に対する最後の防波堤（ADR 0002）なので、止まることが最も避けたい状態。
  // 「数えられない記録」と同じ warn に倒す（文言は4種のまま増やさない）
  for (const future of ['2099-01-01T00:00:00.000Z', '2026-12-08T00:00:00.000Z']) {
    const state = bannerState(future, '2026-12-07');
    assert.equal(state.level, 'warn', future + ': 未来の記録で催促が止まっている');
    assert.equal(state.days, null, future + ': days が null でない（負の日数を外に出している）');
    assert.equal(state.text, TEXT_NEVER, future);
  }
  // 時計が1日だけ巻き戻った直後も同じ扱い。days を負にしない部分は維持する（判断ログ2 / 裁定#33）
  const back = bannerState('2026-11-25T00:00:00.000Z', '2026-11-23');
  assert.equal(back.level, 'warn');
  assert.equal(back.days, null);
  assert.equal(back.text, TEXT_NEVER);
  // 1日先と「ちょうど今日」の境目。暦日が同じなら時刻がどれだけ後でも none のまま（枠は暦日で切る）
  assert.equal(bannerState('2026-12-07T23:59:59.999Z', '2026-12-07').level, 'none');
});

test('bannerState: 未来を warn へ倒しても経過日数の表示は従来どおり（倒しすぎていない）', () => {
  // 催促を warn へ倒す変更が広がりすぎると、常に warn になって催促そのものが意味を失う。
  // 今日との差を -3〜+40 日まで並べ、境界が「1日でも後なら warn / 0 は none / 1〜29 は info /
  // 30以上は warn」のまま動くことを見る（通るべきケース）
  const today = '2026-12-07';
  const atOffset = (days) => {
    const ms = Date.parse(today + 'T12:00:00.000Z') - days * 86400000;
    return new Date(ms).toISOString();
  };
  const seen = { none: 0, info: 0, warn: 0 };
  for (let offset = -3; offset <= 40; offset += 1) {
    const state = bannerState(atOffset(offset), today);
    let expected = 'warn';
    if (offset === 0) expected = 'none';
    else if (offset > 0 && offset < 30) expected = 'info';
    assert.equal(state.level, expected, '差 ' + offset + ' 日の level が ' + state.level);
    assert.equal(state.days, offset < 0 ? null : offset, '差 ' + offset + ' 日の days');
    seen[state.level] += 1;
  }
  // 3つの level がすべて期待した件数で現れること（どれか1つへの退化を落とす）
  assert.deepEqual(seen, { none: 1, info: 29, warn: 14 });
});

test('bannerState: 未来の記録は4変形（大文字小文字 / 空白 / 記号 / 値の形）でも warn へ倒す', () => {
  const futures = [
    // 1) 大文字小文字: RFC 3339 は小文字の t / z も許す
    '2099-01-01t00:00:00.000z',
    // 2) 空白: 前後の空白は trim してから見る
    '  2099-01-01T00:00:00.000Z  ',
    // 3) 記号: 区切りが - でない形は暦日として読めない（結果は同じ warn 側）
    '2099/01/01T00:00:00Z',
    // 4) 値の形: 暦日だけ / オフセット指定 / 1日だけ先
    '2026-12-08',
    '2099-01-01T00:00:00+09:00',
    '2026-12-08T00:00:00.000Z',
  ];
  for (const future of futures) {
    const state = bannerState(future, '2026-12-07');
    assert.equal(state.level, 'warn', JSON.stringify(future) + ': 催促が止まっている');
    assert.equal(state.days, null, JSON.stringify(future) + ': days が null でない');
    assert.equal(state.text, TEXT_NEVER, JSON.stringify(future));
  }
});

test('bannerState: lastBackupAt の値の形が崩れていたら warn へ倒し、例外を投げない（4変形: 値の形）', () => {
  const inputs = [
    '',
    '   ',
    'not a date',
    '2026-02-30T00:00:00.000Z',
    '2026/11/16',
    '０２６-１１-１６',
    '0999-12-31T00:00:00.000Z',
    0,
    1763856000000,
    true,
    {},
    [],
    ['2026-11-16'],
    undefined,
  ];
  for (const input of inputs) {
    const state = bannerState(input, '2026-11-23');
    assert.equal(state.level, 'warn', '不正な記録が warn にならない: ' + String(input));
    assert.equal(state.days, null);
    assert.equal(state.text, TEXT_NEVER);
  }
});

test('bannerState: todayISO が読めないときも warn へ倒す（促す側が安全）', () => {
  for (const today of ['', 'today', '2026-13-01', null, undefined, 20261123]) {
    const state = bannerState('2026-11-16T00:00:00.000Z', today);
    assert.equal(state.level, 'warn');
    assert.equal(state.days, null);
    assert.equal(state.text, TEXT_NEVER);
  }
});

test('bannerState: 戻り値のキーは level / days / text の3つで、level は3値のいずれか', () => {
  const cases = [
    bannerState(null, '2026-11-23'),
    bannerState('2026-11-23T00:00:00.000Z', '2026-11-23'),
    bannerState('2026-11-16T00:00:00.000Z', '2026-11-23'),
    bannerState('2026-10-20T00:00:00.000Z', '2026-11-23'),
  ];
  for (const state of cases) {
    assert.deepEqual(Object.keys(state).sort(), ['days', 'level', 'text']);
    assert.ok(['none', 'info', 'warn'].includes(state.level), '未知の level: ' + state.level);
    assert.equal(typeof state.text, 'string');
    assert.notEqual(state.text, '');
  }
  // 文言は4種で固定（増やさない）
  assert.equal(new Set(cases.map((state) => state.text)).size, 4);
});

test('bannerState: 日数以外の値を文言に埋め込まない（記録の中身が漏れない）', () => {
  const state = bannerState('2026-11-16T12:34:56.789Z', '2026-11-23');
  assert.equal(state.text, '最終バックアップから7日経過');
  assert.equal(state.text.includes('12:34'), false);
});

// ================================================================ backupJsonText

test('backupJsonText: JSON.stringify(obj, null, 2) の整形で、kind と件数が入る', () => {
  const json = backupJsonText([dummyItem(1), dummyItem(2)], { lastBackupAt: null });
  const parsed = JSON.parse(json);
  assert.equal(parsed.kind, 'subscan-backup');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.items.length, 2);
  assert.equal(json, JSON.stringify(parsed, null, 2));
  assert.ok(json.includes('\n  "kind"'), '2スペース整形になっていない');
});

test('backupJsonText: items が配列でなくても落ちず、空の一覧になる', () => {
  for (const input of [null, undefined, 'x', {}, 3]) {
    const parsed = JSON.parse(backupJsonText(input, {}));
    assert.deepEqual(parsed.items, []);
  }
});

// ================================================================ importPlan

test('importPlan: 壊れたJSONは ok:false / file.parse（受け入れ条件2）', () => {
  const plan = importPlan('{{{', 3);
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.errors, [{ field: 'file', code: 'file.parse' }]);
  assert.deepEqual(plan.items, []);
  assert.equal(plan.confirmText, '');
});

test('importPlan: kind が違えば ok:false で schema.kind（受け入れ条件2）', () => {
  const plan = importPlan(JSON.stringify({ kind: 'other' }), 3);
  assert.equal(plan.ok, false);
  const codes = plan.errors.map((error) => error.code);
  assert.ok(codes.includes('schema.kind'), 'schema.kind が無い: ' + JSON.stringify(codes));
  assert.deepEqual(plan.items, []);
});

test('importPlan: 正常なバックアップは ok:true / 件数一致 / 確認文に両方の件数（受け入れ条件2）', () => {
  const text = backupTextOf([dummyItem(1), dummyItem(2)], { lastBackupAt: '2026-11-01T00:00:00.000Z' });
  const plan = importPlan(text, 3);
  assert.equal(plan.ok, true);
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.errors, []);
  assert.ok(plan.confirmText.includes('現在の3件'), plan.confirmText);
  assert.ok(plan.confirmText.includes('2件'), plan.confirmText);
  assert.equal(plan.confirmText, '現在の3件を、読み込んだ2件で置き換えます。よろしいですか？');
  assert.equal(plan.meta.lastBackupAt, '2026-11-01T00:00:00.000Z');
});

test('importPlan: 件数は0件でも確認文が成り立つ', () => {
  const plan = importPlan(backupTextOf([]), 0);
  assert.equal(plan.ok, true);
  assert.equal(plan.confirmText, '現在の0件を、読み込んだ0件で置き換えます。よろしいですか？');
});

test('importPlan: 1件でも不正な項目があれば ok:false で、items を返さない（受け入れ条件2）', () => {
  const text = backupTextOf([dummyItem(1), dummyItem(2, { amount: 'たくさん' })]);
  const plan = importPlan(text, 3);
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.items, []);
  const codes = plan.errors.map((error) => error.code);
  assert.ok(codes.includes('amount.invalid'), JSON.stringify(codes));
  // 何件目で落ちたかが分かる（0始まりの index）
  assert.equal(plan.errors.some((error) => error.index === 1), true);
});

test('importPlan: currentCount の値の形が崩れていたら 0 件として扱う（4変形: 値の形）', () => {
  const text = backupTextOf([dummyItem(1)]);
  for (const input of [-1, 1.5, NaN, Infinity, '3', null, undefined, {}, []]) {
    const plan = importPlan(text, input);
    assert.equal(plan.ok, true);
    assert.equal(
      plan.confirmText,
      '現在の0件を、読み込んだ1件で置き換えます。よろしいですか？',
      '件数の既定値に倒れていない: ' + String(input),
    );
  }
});

test('importPlan: text が文字列でなければ file.parse（4変形: 値の形）', () => {
  for (const input of [null, undefined, 3, {}, [], true, Symbol.iterator]) {
    const plan = importPlan(input, 1);
    assert.equal(plan.ok, false, '文字列以外が通った: ' + String(input));
    assert.deepEqual(plan.errors, [{ field: 'file', code: 'file.parse' }]);
  }
});

test('importPlan: JSONとしては読めるが台帳ではないものを取り込まない', () => {
  for (const text of ['null', '[]', '{}', '"text"', '3', 'true', '{"items":[]}']) {
    const plan = importPlan(text, 2);
    assert.equal(plan.ok, false, '台帳でないJSONが通った: ' + text);
    assert.deepEqual(plan.items, []);
    assert.ok(plan.errors.length > 0, 'エラーが空（沈黙している）: ' + text);
  }
});

test('importPlan: kind / version の大文字小文字と型を区別する（4変形: 大文字小文字 / 値の形）', () => {
  const base = { kind: 'subscan-backup', version: 1, items: [], meta: {} };
  const bad = [
    { ...base, kind: 'SUBSCAN-BACKUP' },
    { ...base, kind: 'Subscan-Backup' },
    { ...base, version: '1' },
    { ...base, version: 2 },
    { ...base, items: {} },
  ];
  for (const obj of bad) {
    const plan = importPlan(JSON.stringify(obj), 1);
    assert.equal(plan.ok, false, '不正な器が通った: ' + JSON.stringify(obj));
  }
  // 正しい綴り・前後の空白は通る（kind は trim される）
  assert.equal(importPlan(JSON.stringify(base), 1).ok, true);
  assert.equal(importPlan(JSON.stringify({ ...base, kind: ' subscan-backup ' }), 1).ok, true);
  assert.equal(importPlan('  ' + JSON.stringify(base) + '\n', 1).ok, true);
});

test('importPlan: __proto__ を含むJSONでも Object.prototype を汚染しない', () => {
  const text = '{"kind":"subscan-backup","version":1,"items":[],"meta":{"__proto__":{"polluted":1}}}';
  const plan = importPlan(text, 0);
  assert.equal(plan.ok, true);
  assert.equal({}.polluted, undefined, 'Object.prototype が汚染された');
});

test('importPlan: 戻り値のキーは常に ok / items / meta / confirmText / errors', () => {
  const keys = ['confirmText', 'errors', 'items', 'meta', 'ok'];
  assert.deepEqual(Object.keys(importPlan('{{{', 1)).sort(), keys);
  assert.deepEqual(Object.keys(importPlan(backupTextOf([]), 1)).sort(), keys);
});

// ================================================================ importErrorText

test('importErrorText: 既知のコードが日本語1行になり、件数は1始まりで出る', () => {
  const text = importErrorText([{ field: 'amount', code: 'amount.invalid', index: 1 }]);
  assert.ok(text.includes('2件目'), text);
  assert.ok(text.includes('金額'), text);
  assert.ok(text.includes('データは変更していません'), text);
});

test('importErrorText: 未知のコードも黙って捨てずコードを見せる（裁定#44）', () => {
  const text = importErrorText([{ field: 'x', code: 'totally.unknown' }]);
  assert.ok(text.includes('totally.unknown'), text);
  const empty = importErrorText([{ field: 'x' }]);
  assert.ok(empty.includes('不明'), empty);
});

test('importErrorText: 空 / 配列以外は空文字（例外にしない）', () => {
  for (const input of [[], null, undefined, 'x', {}, 3]) {
    assert.equal(importErrorText(input), '');
  }
});

test('importErrorText: 同じ文言は1回だけ、上限を超えたら打ち切る', () => {
  const same = Array.from({ length: 4 }, () => ({ code: 'schema.kind' }));
  const once = importErrorText(same);
  assert.equal(once.split('サブスク台帳のバックアップではありません').length - 1, 1);
  assert.equal(once.includes('ほかにも'), false);

  const many = Array.from({ length: 9 }, (unused, i) => ({ code: 'amount.invalid', index: i }));
  const text = importErrorText(many);
  assert.ok(text.includes('ほかにもエラーがあります'), text);
  assert.equal(text.includes('9件目'), false, '上限を超えて並べている');
});

test('importErrorText: trialEndDate.invalid は2原因を書いた文言になる（受け入れ条件8-a / 裁定#81）', () => {
  // 裁定#77 以降このコードは「暦として存在しない日付」と「終了日が次回更新日（アンカー）と一致しない」の
  // 2原因を指し、読み込み失敗の説明が出るのはこの経路だけ。実在する日付を正しく入れているのに
  // 「実在する日付ではありません」とだけ出ると、POは自分のJSONの正しい行を疑って直せない。
  // 期待値は実装の定数を import せず、このファイルに literal で書く（裁定#23）
  const text = importErrorText([{ field: 'trialEndDate', code: 'trialEndDate.invalid', index: 0 }]);
  assert.ok(
    text.includes('トライアル終了日が実在する日付でないか、次回更新日と一致していません'),
    text,
  );
  // index は1始まりに直って出る
  assert.ok(text.includes('1件目: '), text);
});

test('importErrorText: 8-a の変更は trialEndDate.invalid だけに閉じる（他のコードの文言は変えない）', () => {
  const cases = [
    ['renewalAnchor.invalid', '次回更新日が実在する日付ではありません'],
    ['startDate.invalid', '開始日が実在する日付ではありません'],
    ['amount.invalid', '金額が数値として読めません（0〜9999999）'],
    ['schema.kind', 'このファイルはサブスク台帳のバックアップではありません'],
  ];
  for (const [code, expected] of cases) {
    const text = importErrorText([{ code }]);
    assert.ok(text.includes(expected), code + ': ' + text);
    // 2原因の文言が他のコードへ漏れていない（漏れると原因を見分けられなくなる）
    assert.equal(text.includes('次回更新日と一致していません'), false, code + ': ' + text);
  }
});

test('importErrorText: コードの4変形は推測で補わず、プロトタイプ由来のキーも拾わない', () => {
  // 1) 大文字小文字 / 2) 空白: JS はキーを区別するので、崩れたコードを文言表へ寄せて当てない。
  //    推測で補うと「違う原因の文言が出る」側へ倒れる（裁定#66 の向き）。コードをそのまま見せる
  for (const code of ['TrialEndDate.Invalid', 'trialEndDate.INVALID', ' trialEndDate.invalid ']) {
    const text = importErrorText([{ code }]);
    assert.ok(text.includes(code), code + ': コードを見せていない -> ' + text);
    assert.equal(
      text.includes('トライアル終了日'),
      false,
      code + ': 崩れたコードを文言表へ寄せている -> ' + text,
    );
  }
  // 3) 記号・引用符 / 4) 値の形: プロトタイプ由来のキーで Object.prototype の値を拾わない（裁定#59）
  for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    const text = importErrorText([{ code }]);
    assert.ok(text.includes(code), code + ': コードを見せていない -> ' + text);
    assert.equal(text.includes('function'), false, code + ': 関数が漏れている -> ' + text);
    assert.equal(text.includes('[object'), false, code + ': オブジェクトが漏れている -> ' + text);
  }
});

test('importErrorText: コードごとの文言が重複していない（同じ文から原因を見分けられる）', () => {
  // 裁定#81 は「1つのコードが指す原因は2つまで文言で吸収する」。
  // 2つのコードが同じ文言になると、どのコードが返ったのか画面から分からなくなる
  const codes = [...ERROR_CODES, 'file.parse', 'id.duplicate', 'storage.quota'];
  assert.ok(codes.length >= 19, '検査するコードが減っている: ' + codes.length);
  const byText = new Map();
  for (const code of codes) {
    const text = importErrorText([{ code }]);
    byText.set(text, [...(byText.get(text) ?? []), code]);
  }
  const dups = [...byText.values()].filter((group) => group.length > 1);
  assert.deepEqual(dups, [], '同じ文言を返すコードがある: ' + JSON.stringify(dups));
});

test('importErrorText: ERROR_CODES 全件に専用の文言がある（受け入れ条件8-b / 裁定#54・#82(c)）', () => {
  // 下限での検査: 各コードの文言がコード文字列をそのまま含まないこと
  // （＝未知コードの経路「取り込めない内容があります（<code>）」に落ちていない）。
  // 現状は全件が専用文言を持つので通るべきケースであり、
  // **コードが増えたのに文言表へ足し忘れたときに落ちる歯止め**として置く
  assert.ok(ERROR_CODES.length >= 16, 'ERROR_CODES が減っている: ' + ERROR_CODES.length);
  for (const code of ERROR_CODES) {
    const text = importErrorText([{ code }]);
    assert.notEqual(text, '', code + ': 文言が空');
    assert.equal(
      text.includes(code),
      false,
      code + ': 専用の文言が無く未知コードの経路に落ちている -> ' + text,
    );
  }
  // この検査が空振りでないこと: 文言表に無いコードは実際にコード文字列を含んで出る
  assert.ok(importErrorText([{ code: 'brand.new' }]).includes('brand.new'));
});

// ================================================================ ソースの静的検査

// 禁止トークンはコメントを除去せずに照合する（裁定#63）
const FORBIDDEN_TOKENS = [
  [/\bfetch\s*\(/, 'fetch(', 'const a = fetch("x");'],
  [/XMLHttpRequest/, 'XMLHttpRequest', 'new XMLHttpRequest();'],
  [/sendBeacon/, 'sendBeacon', 'navigator.sendBeacon(u, d);'],
  [/action\s*=/i, 'action=', '<form action = "x">'],
  [/removeItem/, 'removeItem', 'storage.removeItem(k);'],
  [/\bclear\s*\(/, 'clear()', 'storage.clear();'],
];

test('js/backup.js: fetch / XMLHttpRequest / sendBeacon / action= を含まない（受け入れ条件3）', () => {
  for (const [pattern, label, sample] of FORBIDDEN_TOKENS.slice(0, 4)) {
    assert.ok(pattern.test(sample), '検出器が死んでいる: ' + label);
    assert.ok(!pattern.test(SOURCE), 'js/backup.js に ' + label + ' が含まれている');
  }
});

test('js/backup.js: removeItem / clear() を含まない（受け入れ条件4）', () => {
  for (const [pattern, label, sample] of FORBIDDEN_TOKENS.slice(4)) {
    assert.ok(pattern.test(sample), '検出器が死んでいる: ' + label);
    assert.ok(!pattern.test(SOURCE), 'js/backup.js に ' + label + ' が含まれている');
  }
});

test('禁止トークンの一覧が削られていない（6件）', () => {
  assert.equal(FORBIDDEN_TOKENS.length, 6);
});

test('js/backup.js: node --check が成功する（受け入れ条件6）', () => {
  // 終了コードが0でなければ execFileSync が投げる
  execFileSync(process.execPath, ['--check', MODULE_PATH], { stdio: 'pipe' });
});

test('js/backup.js: 不可視文字をソースに直接書いていない', () => {
  // 全角空白・NBSP・ゼロ幅文字・BOM。コードポイントで持つ（バックスラッシュ u の表記は
  // 書き込み経路で実文字へ展開されることがあるため、このファイルにも書かない）
  const INVISIBLE = [0x3000, 0x00a0, 0x200b, 0x200c, 0x200d, 0xfeff].map((code) =>
    String.fromCharCode(code),
  );
  assert.equal(INVISIBLE.length, 6);
  // 検出器が生きていることの確認
  assert.equal([...('a' + INVISIBLE[0] + 'b')].filter((ch) => INVISIBLE.includes(ch)).length, 1);
  const found = [...SOURCE].filter((ch) => INVISIBLE.includes(ch));
  assert.deepEqual(found, []);
});

// ================================================================ css/backup.css

// CSSのプロパティ名・キーワードは大文字小文字を区別しないので i で照合する。
// 操作できる要素（button / input / select / textarea / label）に当たるセレクタを拾う
const INTERACTIVE = /(^|[\s,>+~])(button|input|select|textarea|label)(?![\w-])|\.backup__file(-label)?(?![\w-])/i;
const FONT_SIZE = /font-size\s*:\s*([0-9.]+)(px|rem|em)/gi;
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

// px 換算（rem / em は base.css の既定 16px 基準）。単位が無いものは検出対象にしない
function cssPx(value, unit) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  if (unit.toLowerCase() === 'px') return number;
  return number * 16;
}

function smallInteractiveFonts(css) {
  const found = [];
  for (const [, selector, body] of stripCssComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!INTERACTIVE.test(selector)) continue;
    for (const match of body.matchAll(FONT_SIZE)) {
      const px = cssPx(match[1], match[2]);
      if (px !== null && px < 16) found.push(selector.trim() + ' -> ' + match[0]);
    }
  }
  return found;
}

test('css/backup.css: 操作できる要素の font-size が 16px 以上（iOS の自動ズーム対策）', () => {
  const css = fs.readFileSync(path.join(ROOT, 'css', 'backup.css'), 'utf8');
  // 検出器が生きていることの確認（空振りで緑にならないようにする）
  assert.deepEqual(smallInteractiveFonts('#x button { font-size: 14px; }').length, 1);
  assert.deepEqual(smallInteractiveFonts('#x .backup__file { FONT-SIZE: 0.9REM; }').length, 1);
  assert.deepEqual(smallInteractiveFonts('#x p { font-size: 0.8rem; }').length, 0);

  assert.ok(/font-size/i.test(css), 'css/backup.css に font-size が1つも無い（検査が空振りしている）');
  assert.deepEqual(smallInteractiveFonts(css), [], '16px 未満の操作要素がある（iOS が自動ズームする）');
});

test('css/backup.css: 自分のCSSで [hidden] を定義せず、display を !important で上書きしない（裁定#47・#52）', () => {
  const css = stripCssComments(fs.readFileSync(path.join(ROOT, 'css', 'backup.css'), 'utf8'));
  assert.equal(/\[\s*hidden\s*[\]~^$*|=]/i.test(css), false, '[hidden] を定義している');
  assert.equal(/display\s*:[^;]*!\s*important/i.test(css), false, 'display に !important を付けている');
});

// ================================================================ init（描画）

test('init: toolsBackup に書き出し / 読み込みの操作が描画される', () => {
  const fixture = createFixture();
  const handle = fixture.start();
  assert.notEqual(handle, null);

  const text = allText(fixture.els.toolsBackup);
  assert.ok(text.includes(LABEL_EXPORT), text);
  assert.ok(text.includes(LABEL_IMPORT), text);

  const buttons = findAll(fixture.els.toolsBackup, 'button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, LABEL_EXPORT);
  assert.equal(buttons[0].getAttribute('type'), 'button');
});

test('init: ファイル選択は type=file / accept が JSON に限定されている', () => {
  const fixture = createFixture();
  fixture.start();
  const inputs = findAll(fixture.els.toolsBackup, 'input');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].getAttribute('type'), 'file');
  const accept = inputs[0].getAttribute('accept');
  assert.ok(accept.includes('application/json'), accept);
  assert.ok(accept.includes('.json'), accept);
});

test('init: 読み込みの入力欄を隠さない（隠した input を click で起こす形にしていない）', () => {
  const fixture = createFixture();
  fixture.start();
  const input = findAll(fixture.els.toolsBackup, 'input')[0];
  assert.equal(input.hasAttribute('hidden'), false);
  assert.deepEqual(input.styleCalls, []);
});

test('init: backupBanner に文言と level のクラスが付く', () => {
  const fixture = createFixture();
  fixture.start();
  assert.equal(fixture.bannerText(), TEXT_NEVER);
  assert.ok(fixture.bannerClass().includes('backup-banner--warn'), fixture.bannerClass());
});

test('init: 書き出し済みの記録があればその経過日数を出す', () => {
  // 記録と今日を同じ現地枠で暦日に直すので、差はどの地域でも 7 になる
  for (const tz of TZS) {
    withTZ(tz, () => {
      const fixture = createFixture({ startIso: '2026-11-23T12:00:00.000Z' });
      fixture.seed([dummyItem(1)]);
      fixture.store.setMeta({ lastBackupAt: '2026-11-16T12:00:00.000Z' });
      fixture.start();
      assert.equal(fixture.bannerText(), '最終バックアップから7日経過', tz);
      assert.ok(fixture.bannerClass().includes('backup-banner--info'), tz);
    });
  }
});

test('init: 2回呼んでも描画が重複しない（先に空にしてから差し込む）', () => {
  const fixture = createFixture();
  fixture.start();
  fixture.start();
  assert.equal(findAll(fixture.els.toolsBackup, 'button').length, 1);
  assert.equal(fixture.els.backupBanner.children.length, 1);
});

test('init: 自分の2要素以外には何も書かない', () => {
  const fixture = createFixture();
  fixture.start();
  for (const key of EL_KEYS) {
    if (key === 'toolsBackup' || key === 'backupBanner') continue;
    assert.equal(fixture.els[key].innerHTML, '', key + ' が書き換えられている');
    assert.equal(fixture.els[key].children.length, 0, key + ' に子が追加されている');
  }
});

test('init: 要素や ctx が欠けていても例外を投げない', () => {
  const withoutTools = createFixture({ withoutToolsBackup: true });
  assert.doesNotThrow(() => withoutTools.start());
  assert.equal(withoutTools.bannerText(), TEXT_NEVER);

  const withoutBanner = createFixture({ withoutBanner: true });
  assert.doesNotThrow(() => withoutBanner.start());
  assert.ok(allText(withoutBanner.els.toolsBackup).includes(LABEL_EXPORT));

  const doc = createFakeDocument();
  for (const bad of [undefined, null, {}, { els: null }, { els: {}, store: null }]) {
    assert.doesNotThrow(() => init(bad, { doc, view: createView(doc), now: () => '2026-11-23T00:00:00.000Z' }));
  }
});

test('init: doc が使えなければ null を返して何もしない', () => {
  const fixture = createFixture();
  for (const doc of [null, undefined, {}, 'x']) {
    assert.equal(init(fixture.ctx, { doc, view: fixture.view, now: fixture.clock }), null);
  }
});

test('偽DOM の自己検査: innerHTML と children が連動する（本物に合わせている）', () => {
  const doc = createFakeDocument();
  const el = createFakeElement('section', doc);
  const child = createFakeElement('p', doc);
  child.textContent = 'x';
  el.appendChild(child);
  assert.ok(el.innerHTML.includes('x'));
  el.innerHTML = '';
  assert.equal(el.children.length, 0);
  assert.equal(el.innerHTML, '');
});

// ================================================================ 書き出し

test('書き出し: ボタンを押すと Blob にバックアップJSONが入る（整形は2スペース）', () => {
  // ファイル名の暦日をリテラルで見るので、枠を明示する（進む枠と遅れる枠の両方）
  for (const tz of TZS) withTZ(tz, () => runExportBlobCase(tz));
});

function runExportBlobCase(tz) {
  const fixture = createFixture();
  fixture.seed([dummyItem(1), dummyItem(2)]);
  const handle = fixture.start();
  findAll(fixture.els.toolsBackup, 'button')[0].click();

  const blob = fixture.doc.log.find((entry) => entry.op === 'blob');
  assert.notEqual(blob, undefined, 'Blob が作られていない');
  assert.equal(blob.type, 'application/json');
  const parsed = JSON.parse(blob.body);
  assert.equal(parsed.kind, 'subscan-backup');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.items.length, 2, '複数件が1件に潰れている');
  assert.deepEqual(
    parsed.items.map((item) => item.id).sort(),
    ['dummy-0001', 'dummy-0002'],
  );
  assert.equal(blob.body, JSON.stringify(parsed, null, 2), '2スペース整形になっていない');
  assert.equal(
    handle.tools.status.textContent.includes('subscan-backup-2026-11-23.json'),
    true,
    tz + ': ' + handle.tools.status.textContent,
  );
}


test('書き出し: objectURL を持った a[download] が click され、解放は click の後', () => {
  for (const tz of TZS) withTZ(tz, () => runExportAnchorCase(tz));
});

function runExportAnchorCase(tz) {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  fixture.start();
  findAll(fixture.els.toolsBackup, 'button')[0].click();

  const ops = fixture.doc.log.map((entry) => entry.op);
  const created = fixture.doc.log.find((entry) => entry.op === 'create');
  const clicked = fixture.doc.log.find((entry) => entry.op === 'click:a');
  assert.notEqual(created, undefined, 'createObjectURL が呼ばれていない');
  assert.notEqual(clicked, undefined, 'a.click が呼ばれていない');
  assert.equal(clicked.href, created.url, 'click 時点の href が objectURL でない');
  assert.equal(clicked.download, 'subscan-backup-2026-11-23.json', tz + ': ファイル名の日付が現地の暦日でない');
  assert.equal(clicked.attached, true, 'DOM に入っていない a を click している');
  assert.equal(clicked.hidden, true, '一時的な a が見える状態になっている');
  assert.ok(ops.indexOf('create') < ops.indexOf('click:a'), '生成より先に click している');
  // 解放は遅延させる（click の直後に解放するとダウンロードが始まらない端末がある）
  assert.equal(ops.includes('revoke'), false, 'click と同じ処理の中で解放している');
  assert.equal(fixture.view.timers.length, 1);
  fixture.view.runTimers();
  assert.deepEqual(fixture.view.urls.revoked, [created.url]);
  assert.equal(typeof tz, 'string');
}

test('書き出し: 作った objectURL はすべて解放され、知らないURLを解放しない', () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  fixture.start();
  const button = findAll(fixture.els.toolsBackup, 'button')[0];
  button.click();
  button.click();
  fixture.view.runTimers();

  const created = fixture.view.urls.created.map((entry) => entry.url);
  assert.equal(created.length, 2);
  assert.equal(new Set(created).size, 2, '同じURLを使い回している');
  assert.deepEqual(fixture.view.urls.revoked.slice().sort(), created.slice().sort());
  assert.equal(fixture.view.urls.live.size, 0, '解放されていない objectURL が残っている');
});

test('書き出し: setTimeout が無い環境ではその場で解放する（APIの不在で漏らさない）', () => {
  const fixture = createFixture({ withoutTimer: true });
  fixture.seed([dummyItem(1)]);
  fixture.start();
  findAll(fixture.els.toolsBackup, 'button')[0].click();
  assert.equal(fixture.view.urls.live.size, 0);
  const ops = fixture.doc.log.map((entry) => entry.op);
  assert.ok(ops.indexOf('click:a') < ops.indexOf('revoke'), '解放が click より先');
});

test('書き出し: 成功すると lastBackupAt が記録され、バナーが「本日」になる', () => {
  const fixture = createFixture({ startIso: '2026-11-23T12:00:00.000Z' });
  fixture.seed([dummyItem(1)]);
  const handle = fixture.start();
  assert.equal(fixture.bannerText(), TEXT_NEVER);

  const result = handle.exportJson();
  assert.equal(result.ok, true);
  assert.equal(result.metaOk, true);
  const saved = fixture.store.getMeta().lastBackupAt;
  assert.equal(typeof saved, 'string');
  assert.equal(saved.slice(0, 10), '2026-11-23');
  assert.equal(fixture.bannerText(), TEXT_TODAY);
  assert.ok(fixture.bannerClass().includes('backup-banner--none'));
  // 保存した一覧は書き出しで変化しない
  assert.equal(fixture.store.listAll().length, 1);
});

test('書き出し: ファイル名と lastBackupAt は同じ瞬間から作られる（枠だけが違う / 条件7）', () => {
  // 同じ瞬間から、ファイル名は「現地の暦日」、記録は「瞬間（UTC）」を作る。
  // Asia/Tokyo の 2026-12-07 02:30 は UTC では前日なので、両者の日付は意図的に食い違う
  withTZ('Asia/Tokyo', () => {
    const fixture = createFixture();
    const handle = fixture.start();
    fixture.clock.set('2026-12-06T17:30:00.000Z');
    const result = handle.exportJson();
    assert.equal(result.ok, true);
    const saved = fixture.store.getMeta().lastBackupAt;
    assert.equal(result.name, 'subscan-backup-2026-12-07.json', 'ファイル名が現地の暦日でない');
    assert.equal(saved, '2026-12-06T17:30:00.000Z', '記録が瞬間のままでない');
  });
  // UTC なら両者の暦日は一致する（ずれは現地枠とUTC枠の差だけから来ている）
  withTZ('UTC', () => {
    const fixture = createFixture();
    const handle = fixture.start();
    fixture.clock.set('2026-12-06T17:30:00.000Z');
    const result = handle.exportJson();
    assert.equal(result.name, 'subscan-backup-2026-12-06.json');
    assert.equal(fixture.store.getMeta().lastBackupAt, '2026-12-06T17:30:00.000Z');
  });
});

test('書き出し: 時計が進んで日付が変わればファイル名とバナーも変わる（固定時計にしない / 裁定#50）', () => {
  for (const tz of TZS) {
    withTZ(tz, () => {
      const fixture = createFixture({ startIso: '2026-11-23T12:00:00.000Z' });
      fixture.seed([dummyItem(1)]);
      const handle = fixture.start();

      const first = handle.exportJson();
      assert.equal(first.name, 'subscan-backup-2026-11-23.json', tz);
      assert.equal(fixture.bannerText(), TEXT_TODAY, tz);

      // 10日後に同じ画面から書き出す
      fixture.clock.set('2026-12-03T12:00:00.000Z');
      assert.equal(handle.showBanner().days, 10, tz + ': 時計が進んでもバナーが古い日付のまま');
      assert.equal(fixture.bannerText(), '最終バックアップから10日経過', tz);

      const second = handle.exportJson();
      assert.equal(second.name, 'subscan-backup-2026-12-03.json', tz);
      assert.equal(fixture.bannerText(), TEXT_TODAY, tz);
      assert.notEqual(first.name, second.name);
    });
  }
});

test('書き出し: Blob / URL が無い環境では画面とコンソールの両方に出し、記録は変えない（APIの不在）', () => {
  for (const options of [{ withoutBlob: true }, { withoutUrl: true }]) {
    const fixture = createFixture(options);
    fixture.seed([dummyItem(1)]);
    const handle = fixture.start();
    const before = fixture.storage.snapshot();

    const { result, messages } = captureError(() => handle.exportJson());
    assert.equal(result.ok, false);
    assert.notEqual(handle.tools.error.textContent, '', '画面に何も出ていない（沈黙）');
    assert.equal(handle.tools.status.textContent, '');
    assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
    assert.equal(fixture.store.getMeta().lastBackupAt, null, '書き出せていないのに記録した');
    assert.equal(fixture.bannerText(), TEXT_NEVER);
    assert.equal(fixture.storage.snapshot(), before, '保存内容が変わっている');
  }
});

test('書き出し: 容量超過で lastBackupAt を保存できなくても、その旨を画面に出す', () => {
  const fixture = createFixture({ startIso: '2026-11-23T12:00:00.000Z' });
  fixture.seed([dummyItem(1)]);
  // いまの保存内容ぴったりの上限にして、以降の setItem を失敗させる
  const used = JSON.parse(fixture.storage.snapshot()).reduce(
    (total, [key, value]) => total + key.length + value.length,
    0,
  );
  const tight = createFixture({ startIso: '2026-11-23T12:00:00.000Z', maxBytes: used });
  tight.seed([dummyItem(1)]);
  const handle = tight.start();
  const before = tight.storage.snapshot();

  const result = handle.exportJson();
  assert.equal(result.ok, true, 'ダウンロード自体は済んでいる');
  assert.equal(result.metaOk, false);
  assert.ok(handle.tools.status.textContent.includes('最終バックアップ日時'), handle.tools.status.textContent);
  assert.equal(tight.store.getMeta().lastBackupAt, null);
  assert.equal(tight.storage.snapshot(), before);
});

test('書き出し: 一覧が空でも書き出せる（最後の防波堤を件数で止めない）', () => {
  const fixture = createFixture();
  const handle = fixture.start();
  const result = handle.exportJson();
  assert.equal(result.ok, true);
  const blob = fixture.doc.log.find((entry) => entry.op === 'blob');
  assert.deepEqual(JSON.parse(blob.body).items, []);
});

// ================================================================ 読み込み

test('読み込み: 確認でOKなら全件置き換えになり refresh が呼ばれる', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1), dummyItem(2), dummyItem(3)]);
  const handle = fixture.start();
  // 今日（12:00Z）と同じ時刻の瞬間にしておく。両方が同じ幅だけずれるので、
  // 実行環境のタイムゾーンがどこでも経過日数は 3 になる
  const text = backupTextOf([dummyItem(7), dummyItem(8)], { lastBackupAt: '2026-11-20T12:00:00.000Z' });

  const result = await handle.handleFile(createFile(text));
  assert.equal(result.ok, true);
  assert.deepEqual(fixture.view.confirms, ['現在の3件を、読み込んだ2件で置き換えます。よろしいですか？']);
  assert.deepEqual(
    fixture.store.listAll().map((item) => item.id).sort(),
    ['dummy-0007', 'dummy-0008'],
    '全件置き換えになっていない',
  );
  assert.equal(fixture.refreshes(), 1);
  assert.ok(handle.tools.status.textContent.includes('2件'), handle.tools.status.textContent);
  assert.equal(handle.tools.error.textContent, '');
  // 取り込んだ meta が反映され、バナーも引き直される
  assert.equal(fixture.store.getMeta().lastBackupAt, '2026-11-20T12:00:00.000Z');
  assert.equal(fixture.bannerText(), '最終バックアップから3日経過');
});

test('読み込み: ファイル選択の change からも同じ経路が動く（配線の確認）', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  fixture.start();
  const input = findAll(fixture.els.toolsBackup, 'input')[0];
  const file = createFile(backupTextOf([dummyItem(5)]));
  input.files = { length: 1, 0: file };

  await input.fire('change');
  assert.deepEqual(fixture.store.listAll().map((item) => item.id), ['dummy-0005']);
  assert.equal(input.value, '', '同じファイルを選び直せるように空へ戻していない');
});

test('読み込み: 確認でキャンセルしたら1件も変えない', async () => {
  const fixture = createFixture({ confirmAnswer: false });
  fixture.seed([dummyItem(1), dummyItem(2)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();

  const result = await handle.handleFile(createFile(backupTextOf([dummyItem(9)])));
  assert.equal(result.ok, false);
  assert.equal(fixture.storage.snapshot(), before, 'キャンセルしたのに保存内容が変わった');
  assert.equal(fixture.refreshes(), 0);
  assert.ok(handle.tools.status.textContent.includes('データは変更していません'), handle.tools.status.textContent);
});

test('読み込み: confirm が true 以外を返したら取り込まない（真値でも通さない）', async () => {
  for (const answer of ['yes', 1, {}, undefined, null, 0, '']) {
    const fixture = createFixture();
    // createFixture の既定（true）を上書きする。undefined も「省略」と区別してそのまま返させる
    fixture.view.confirmAnswer = answer;
    fixture.seed([dummyItem(1)]);
    const handle = fixture.start();
    const before = fixture.storage.snapshot();
    const result = await handle.handleFile(createFile(backupTextOf([dummyItem(9)])));
    assert.equal(result.ok, false, 'confirm の戻り値 ' + String(answer) + ' で取り込んだ');
    assert.equal(fixture.storage.snapshot(), before);
  }
});

test('読み込み: 壊れたJSONはエラーを出し、confirm も呼ばず、データを変えない', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1), dummyItem(2)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();

  const result = await handle.handleFile(createFile('{{{'));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.view.confirms, [], '壊れたファイルで確認を出している');
  assert.ok(handle.tools.error.textContent.includes('JSON'), handle.tools.error.textContent);
  assert.ok(handle.tools.error.textContent.includes('データは変更していません'));
  assert.equal(fixture.storage.snapshot(), before);
  assert.equal(fixture.store.listAll().length, 2);
});

test('読み込み: 関係ないJSON（中身が {}）でもデータが消えない（POゲートと同じ経路）', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1), dummyItem(2)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();

  const result = await handle.handleFile(createFile('{}'));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.view.confirms, []);
  assert.notEqual(handle.tools.error.textContent, '');
  assert.equal(fixture.storage.snapshot(), before);
  assert.equal(fixture.store.listAll().length, 2);
});

test('読み込み: 1件でも不正な項目があれば1件も取り込まない', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();
  const text = backupTextOf([dummyItem(4), dummyItem(5, { renewalAnchor: '2026-02-30' })]);

  const result = await handle.handleFile(createFile(text));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.view.confirms, []);
  assert.ok(handle.tools.error.textContent.includes('2件目'), handle.tools.error.textContent);
  assert.equal(fixture.storage.snapshot(), before);
  assert.deepEqual(fixture.store.listAll().map((item) => item.id), ['dummy-0001']);
});

test('読み込み: id が重複したJSONは store が弾き、その理由を画面に出す', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();
  const text = backupTextOf([dummyItem(6), dummyItem(6)]);

  const result = await handle.handleFile(createFile(text));
  assert.equal(result.ok, false);
  assert.equal(fixture.view.confirms.length, 1, '確認は出る（弾くのは置き換えの段）');
  assert.ok(handle.tools.error.textContent.includes('重複'), handle.tools.error.textContent);
  assert.equal(fixture.storage.snapshot(), before);
  assert.equal(fixture.refreshes(), 0);
});

test('読み込み: 容量超過で書けないときは、その旨を出してデータを変えない', async () => {
  const fixture = createFixture({ maxBytes: 400 });
  const handle = fixture.start();
  const before = fixture.storage.snapshot();
  const text = backupTextOf([dummyItem(1), dummyItem(2), dummyItem(3)]);

  const result = await handle.handleFile(createFile(text));
  assert.equal(result.ok, false);
  assert.ok(handle.tools.error.textContent.includes('空き容量'), handle.tools.error.textContent);
  assert.equal(fixture.storage.snapshot(), before);
  assert.equal(fixture.refreshes(), 0);
});

test('読み込み: File.text が無い環境ではエラーを出し、沈黙しない（APIの不在）', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  const handle = fixture.start();
  const { result, messages } = await captureErrorAsync(() =>
    handle.handleFile(createFile('x', { withoutText: true })),
  );
  assert.equal(result.ok, false);
  assert.notEqual(handle.tools.error.textContent, '');
  assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
  assert.equal(fixture.store.listAll().length, 1);
});

test('読み込み: 読み出しが失敗（reject / 同期例外）してもエラーを出して止まる', async () => {
  for (const options of [{ readRejects: true }, { readThrows: true }]) {
    const fixture = createFixture();
    fixture.seed([dummyItem(1)]);
    const handle = fixture.start();
    const before = fixture.storage.snapshot();
    const { result, messages } = await captureErrorAsync(() =>
      handle.handleFile(createFile('x', options)),
    );
    assert.equal(result.ok, false);
    assert.ok(handle.tools.error.textContent.includes('読めませんでした'), handle.tools.error.textContent);
    assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
    assert.equal(fixture.storage.snapshot(), before);
  }
});

test('読み込み: confirm が無い / 失敗する環境では取り込まない', async () => {
  for (const options of [{ withoutConfirm: true }, { confirmThrows: true }]) {
    const fixture = createFixture(options);
    fixture.seed([dummyItem(1)]);
    const handle = fixture.start();
    const before = fixture.storage.snapshot();
    const { result, messages } = await captureErrorAsync(() =>
      handle.handleFile(createFile(backupTextOf([dummyItem(2)]))),
    );
    assert.equal(result.ok, false);
    assert.notEqual(handle.tools.error.textContent, '');
    assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
    assert.equal(fixture.storage.snapshot(), before, '確認なしで置き換えた');
  }
});

test('読み込み: ファイルが選ばれていなければ何もしない', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  const handle = fixture.start();
  const before = fixture.storage.snapshot();
  for (const file of [null, undefined]) {
    const result = await handle.handleFile(file);
    assert.equal(result.ok, false);
  }
  const input = findAll(fixture.els.toolsBackup, 'input')[0];
  input.files = { length: 0 };
  await input.fire('change');
  assert.equal(fixture.storage.snapshot(), before);
  assert.deepEqual(fixture.view.confirms, []);
});

test('読み込み: 書き出したJSONをそのまま読み戻せる（往復）', async () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1), dummyItem(2)]);
  const handle = fixture.start();

  handle.exportJson();
  const blob = fixture.doc.log.find((entry) => entry.op === 'blob');
  const exported = blob.body;

  // 書き出したあとに1件追加し、読み戻すと書き出した時点に戻る
  fixture.store.upsert(dummyItem(3));
  assert.equal(fixture.store.listAll().length, 3);

  const result = await handle.handleFile(createFile(exported));
  assert.equal(result.ok, true);
  assert.deepEqual(
    fixture.store.listAll().map((item) => item.id).sort(),
    ['dummy-0001', 'dummy-0002'],
  );
});

test('偽ストレージの自己検査: 削除系が呼ばれたら必ず落ちる / 容量上限が効く', () => {
  const storage = createFakeStorage({}, { maxBytes: 20 });
  assert.throws(() => storage.removeItem('x'), /removeItem/);
  assert.throws(() => storage.clear(), /clear/);
  assert.throws(() => storage.setItem(STORAGE_KEY, 'x'.repeat(100)), /quota/);
  storage.setItem('a', 'b');
  assert.equal(storage.getItem('a'), 'b');
});

test('偽ブラウザAPIの自己検査: createObjectURL は Blob 以外を拒み、毎回別のURLを返す', () => {
  const doc = createFakeDocument();
  const view = createView(doc);
  assert.throws(() => view.URL.createObjectURL({}), TypeError);
  const first = view.URL.createObjectURL(new view.Blob(['a'], { type: 'application/json' }));
  const second = view.URL.createObjectURL(new view.Blob(['b'], { type: 'application/json' }));
  assert.notEqual(first, second);
  assert.throws(() => new view.Blob('a', {}), TypeError);
});

// ================================================================ 「今日」の枠（受け入れ条件7 / 裁定#75）

// 参考（波5の実害）: TZ=Asia/Tokyo の 2026-12-07 02:30（= 2026-12-06T17:30:00.000Z）に、
// 一覧（js/ui-list.js の toTodayISO）は 2026-12-07、書き出し（旧 js/backup.js の UTC 枠）は 2026-12-06 を見ていた。
// 以下はその9時間のずれを直接検査する。

const INSTANT_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

test('toLocalDateISO: 瞬間を現地の暦日にする（UTCへ寄せない / 条件7）', () => {
  const instant = '2026-12-06T17:30:00.000Z';
  assert.equal(withTZ('Asia/Tokyo', () => toLocalDateISO(new Date(instant))), '2026-12-07');
  assert.equal(withTZ('UTC', () => toLocalDateISO(new Date(instant))), '2026-12-06');
  assert.equal(withTZ('America/Los_Angeles', () => toLocalDateISO(new Date(instant))), '2026-12-06');

  // 遅れる枠で前日になる側（片側だけだと符号の誤りが残る）
  const evening = '2026-12-07T02:00:00.000Z';
  assert.equal(withTZ('Asia/Tokyo', () => toLocalDateISO(new Date(evening))), '2026-12-07');
  assert.equal(withTZ('UTC', () => toLocalDateISO(new Date(evening))), '2026-12-07');
  assert.equal(withTZ('America/Los_Angeles', () => toLocalDateISO(new Date(evening))), '2026-12-06');

  // 30分単位のオフセットでも桁が崩れない
  assert.equal(withTZ('Asia/Kolkata', () => toLocalDateISO(new Date('2026-12-06T18:45:00.000Z'))), '2026-12-07');
  // 年を跨ぐ側
  assert.equal(withTZ('Asia/Tokyo', () => toLocalDateISO(new Date('2026-12-31T16:00:00.000Z'))), '2027-01-01');
  assert.equal(withTZ('America/Los_Angeles', () => toLocalDateISO(new Date('2027-01-01T05:00:00.000Z'))), '2026-12-31');
  // 1桁の月日は0埋めする
  assert.match(withTZ('UTC', () => toLocalDateISO(new Date('2026-01-02T00:00:00.000Z'))), DAY_ONLY);
  assert.equal(withTZ('UTC', () => toLocalDateISO(new Date('2026-01-02T00:00:00.000Z'))), '2026-01-02');
});

test('toLocalDateISO: Date 以外 / Invalid Date は空文字（4変形: 値の形）', () => {
  for (const bad of [
    null,
    undefined,
    0,
    '2026-12-06T17:30:00.000Z',
    {},
    [],
    new Date('暗号'),
    new Date(NaN),
  ]) {
    assert.equal(toLocalDateISO(bad), '', JSON.stringify(String(bad)));
  }
});

// 一致を主張する範囲（裁定#57 の「一致させる範囲を明示する」）:
//   対象   = Date インスタンス（有効な瞬間 / Invalid Date）を渡したときに返る 'YYYY-MM-DD' の文字列。
//            すなわち「瞬間 → 暦日」の枠（現地かUTCか）と、年月日の桁の揃え方
//   対象外 = Date 以外の入力に対する寛容さ（裁定#58。js/backup.js 側は getTime() が数値でない
//            ものも空文字に倒すが、この経路に入るのは呼び出し側の誤りだけ）、関数名、引数の数
test('toLocalDateISO: js/ui-list.js の toTodayISO と同じ文字列を返す（ずれたら落ちる / 裁定#57・#58）', () => {
  const instants = [];
  for (const base of [
    '2026-12-06T00:00:00.000Z', // 波5でずれていた日
    '2026-11-30T00:00:00.000Z', // 月末
    '2026-12-31T00:00:00.000Z', // 年末
    '2028-02-28T00:00:00.000Z', // 闏日
    '2026-11-01T00:00:00.000Z', // 米国の夏時間が終わる日
    '2027-03-14T00:00:00.000Z', // 米国の夏時間が始まる日
  ]) {
    const start = Date.parse(base);
    // 48時間分を1時間刻みで渡る（どの地域でも現地の深夜0時を必ず跨ぐ）
    for (let hour = 0; hour < 48; hour += 1) {
      instants.push(new Date(start + hour * 3600000).toISOString());
    }
  }
  assert.equal(instants.length, 288, '検査する瞬間の件数が減っている');

  // 30分単位のオフセット（Asia/Kolkata）を含める
  for (const tz of [...TZS, 'Asia/Kolkata']) {
    withTZ(tz, () => {
      for (const instant of instants) {
        const mine = toLocalDateISO(new Date(instant));
        const theirs = toTodayISO(new Date(instant));
        assert.match(theirs, DAY_ONLY, tz + ' / ' + instant + ': toTodayISO が暦日を返していない');
        assert.equal(mine, theirs, tz + ' / ' + instant + ': 枠が js/ui-list.js とずれている');
      }
      // Invalid Date の扱いも揃える
      assert.equal(toLocalDateISO(new Date(NaN)), toTodayISO(new Date(NaN)), tz);
    });
  }
});

test('localDayOf: 保存された瞬間を現地の暦日へ直す（条件7 / 4変形）', () => {
  withTZ('Asia/Tokyo', () => {
    assert.equal(localDayOf('2026-12-06T17:30:00.000Z'), '2026-12-07');
    assert.equal(localDayOf('2026-12-06t17:30:00.000z'), '2026-12-07', '小文字の t / z を受けていない');
    assert.equal(localDayOf(' 2026-12-06T17:30:00.000Z '), '2026-12-07', '前後の空白を落としていない');
    assert.equal(localDayOf('2026-12-07T02:30:00+09:00'), '2026-12-07', 'オフセット付きを受けていない');
    assert.equal(localDayOf('2026-12-06T17:30Z'), '2026-12-07', '秒の無いISOを受けていない');
    assert.equal(localDayOf('2026-11-23'), '2026-11-23', '暦日だけの値の枠をずらしている');
  });
  withTZ('America/Los_Angeles', () => {
    assert.equal(localDayOf('2026-12-06T17:30:00.000Z'), '2026-12-06');
    assert.equal(localDayOf('2026-12-07T02:00:00.000Z'), '2026-12-06', 'UTCより遅れる枠で1日戻していない');
    // 'YYYY-MM-DD' を new Date() にそのまま渡すとUTCの深夜として解釈され、ここだけ 2026-11-22 にずれる
    assert.equal(localDayOf('2026-11-23'), '2026-11-23', '暦日だけの値の枠をずらしている');
  });
  assert.equal(withTZ('UTC', () => localDayOf('2026-12-06T17:30:00.000Z')), '2026-12-06');

  // 形が合わないものは空文字。裁定#83 以降 js/model.js の readBackup は meta を境界で検証し、
  // 既知キーだけを残して瞬間として読めない値を null に倒す。それでもここを見るのは、
  // js/store.js の setMeta / replaceAll が渡された meta を検証しないため（裁定#86 が受容した限界）で、
  // store を直接書く経路からは任意の値が残り得る（推測で補わない）
  for (const bad of [
    null,
    undefined,
    0,
    42,
    true,
    {},
    [],
    '',
    '   ',
    'today',
    '2026-02-30T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    '2026-02-30',
    '2026-12-06T17:30',
    '2026/12/06T17:30:00Z',
    '2026-12-06 17:30:00Z',
    'Sat Dec 06 2026 17:30:00 GMT+0000',
  ]) {
    assert.equal(withTZ('Asia/Tokyo', () => localDayOf(bad)), '', JSON.stringify(String(bad)));
  }
});

test('init: 書き出しのファイル名は現地の暦日になる（条件7）', () => {
  // 日本時間の 2026-12-07 02:30。UTC ではまだ 12-06
  const cases = [
    ['Asia/Tokyo', '2026-12-06T17:30:00.000Z', 'subscan-backup-2026-12-07.json'],
    ['UTC', '2026-12-06T17:30:00.000Z', 'subscan-backup-2026-12-06.json'],
    ['America/Los_Angeles', '2026-12-06T17:30:00.000Z', 'subscan-backup-2026-12-06.json'],
    // 遅れる枠で前日になる側
    ['Asia/Tokyo', '2026-12-07T02:00:00.000Z', 'subscan-backup-2026-12-07.json'],
    ['UTC', '2026-12-07T02:00:00.000Z', 'subscan-backup-2026-12-07.json'],
    ['America/Los_Angeles', '2026-12-07T02:00:00.000Z', 'subscan-backup-2026-12-06.json'],
  ];
  for (const [tz, instant, expected] of cases) {
    withTZ(tz, () => {
      const fixture = createFixture();
      fixture.seed([dummyItem(1)]);
      const handle = fixture.start();
      fixture.clock.set(instant);
      const result = handle.exportJson();
      assert.equal(result.ok, true, tz);
      assert.equal(result.name, expected, tz + ' / ' + instant);
      // 画面に出る名前も同じ
      assert.ok(handle.tools.status.textContent.includes(expected), tz + ': ' + handle.tools.status.textContent);
    });
  }
});

test('init: 保存された瞬間を現地の暦日へ直して数える（先頭10文字を切ると落ちる / 条件7）', () => {
  // 進む枠: 記録と今日が同じ現地の暦日（2026-12-07）。
  //   lastBackupAt の先頭10文字を切ると 2026-12-06 になり、days:1 / info で落ちる
  withTZ('Asia/Tokyo', () => {
    const fixture = createFixture();
    fixture.seed([dummyItem(1)]);
    fixture.store.setMeta({ lastBackupAt: '2026-12-06T17:30:00.000Z' });
    fixture.clock.set('2026-12-06T18:00:00.000Z');
    const handle = fixture.start();
    assert.equal(handle.banner.level, 'none', '現地では同じ日なのに「本日」になっていない');
    assert.equal(handle.banner.days, 0);
    assert.equal(fixture.bannerText(), TEXT_TODAY);
    assert.ok(fixture.bannerClass().includes('backup-banner--none'));
  });
  // 遅れる枠: 記録は現地の前日夕方（UTC では今日）。
  //   先頭10文字を切ると 2026-12-07 と今日が同じになり、days:0 / 「本日」で落ちる
  withTZ('America/Los_Angeles', () => {
    const fixture = createFixture();
    fixture.seed([dummyItem(1)]);
    fixture.store.setMeta({ lastBackupAt: '2026-12-07T02:00:00.000Z' });
    fixture.clock.set('2026-12-07T20:00:00.000Z');
    const handle = fixture.start();
    assert.equal(handle.banner.days, 1, '遅れる枠で現地の前日を今日と数えている');
    assert.equal(handle.banner.level, 'info');
    assert.equal(fixture.bannerText(), '最終バックアップから1日経過');
  });
  // UTC ではどちらの読みでも同じ（ずれは現地枠とUTC枠の差から来ている）
  withTZ('UTC', () => {
    const fixture = createFixture();
    fixture.store.setMeta({ lastBackupAt: '2026-12-06T17:30:00.000Z' });
    fixture.clock.set('2026-12-06T18:00:00.000Z');
    const handle = fixture.start();
    assert.equal(handle.banner.level, 'none');
    assert.equal(handle.banner.days, 0);
  });
});

test('init: 書き出しで保存する値は瞬間のまま（末尾が Z / 現地の暦日を保存しない / 条件7）', () => {
  for (const tz of TZS) {
    withTZ(tz, () => {
      const fixture = createFixture();
      fixture.seed([dummyItem(1)]);
      const handle = fixture.start();
      fixture.clock.set('2026-12-06T17:30:00.000Z');
      const result = handle.exportJson();
      assert.equal(result.metaOk, true, tz);
      const saved = fixture.store.getMeta().lastBackupAt;
      assert.match(saved, INSTANT_Z, tz + ': lastBackupAt が瞬間（UTCのISO文字列）の形でない');
      assert.equal(saved, '2026-12-06T17:30:00.000Z', tz);
      assert.equal(DAY_ONLY.test(saved), false, tz + ': 現地の暦日を保存している');
      assert.equal(saved.includes(result.name.slice(0, 10)), false, tz + ': ファイル名をそのまま保存している');
    });
  }
  // 進む枠では「保存した瞬間のUTCの暦日」と「ファイル名の暦日」が意図的に1日違う
  withTZ('Asia/Tokyo', () => {
    const fixture = createFixture();
    const handle = fixture.start();
    fixture.clock.set('2026-12-06T17:30:00.000Z');
    const result = handle.exportJson();
    assert.equal(result.name, 'subscan-backup-2026-12-07.json');
    assert.equal(fixture.store.getMeta().lastBackupAt.slice(0, 10), '2026-12-06');
  });
});

test('init: 「今日」の枠が js/ui-list.js の toTodayISO と同じ文字列になる（条件7）', () => {
  // 期待値は js/ui-list.js 側から取る。ここで見るのは「2つの実装がすれ違ったら落ちる」こと
  const instants = [
    '2026-12-06T17:30:00.000Z',
    '2026-12-07T02:00:00.000Z',
    '2026-11-23T12:00:00.000Z',
    '2026-12-31T16:00:00.000Z',
    '2027-01-01T05:00:00.000Z',
    '2026-12-06T00:00:00.000Z',
    '2026-12-06T23:59:00.000Z',
  ];
  for (const tz of TZS) {
    withTZ(tz, () => {
      for (const instant of instants) {
        const expected = toTodayISO(new Date(instant));
        assert.match(expected, DAY_ONLY, tz + ': toTodayISO が暦日を返していない');

        const fixture = createFixture();
        const handle = fixture.start();
        fixture.clock.set(instant);
        const result = handle.exportJson();
        assert.equal(
          result.name,
          'subscan-backup-' + expected + '.json',
          tz + ' / ' + instant + ': 書き出しの「今日」が一覧とずれている',
        );
        // 書き出した直後は「本日」。記録側の変換と今日側の変換が同じ枠でなければずれる
        fixture.clock.set(instant);
        assert.equal(handle.showBanner().level, 'none', tz + ' / ' + instant);
      }
    });
  }
});

test('init: 可視に戻ったらバナーを描き直す（裁定#76）', () => {
  withTZ('Asia/Tokyo', () => {
    const fixture = createFixture();
    fixture.seed([dummyItem(1)]);
    const handle = fixture.start();
    fixture.clock.set('2026-11-23T12:00:00.000Z');
    handle.exportJson();
    assert.equal(fixture.bannerText(), TEXT_TODAY);

    const registered = fixture.doc.listeners.filter((entry) => entry.type === 'visibilitychange');
    assert.equal(registered.length, 1, 'visibilitychange を doc に付けていない');

    // 10日後に背面から戻る（常駐するPWAではこれが「開いた時点」）
    fixture.clock.set('2026-12-03T12:00:00.000Z');
    assert.equal(fixture.doc.dispatch('visibilitychange'), 1);
    assert.equal(
      fixture.bannerText(),
      '最終バックアップから10日経過',
      '可視に戻っても前日基準のまま',
    );
    assert.equal(fixture.els.backupBanner.children.length, 1, '描き直しで行が增えている');

    // 隠れたとき（visibilityState: 'hidden'）は描き直さない
    fixture.doc.visibilityState = 'hidden';
    fixture.clock.set('2027-01-03T12:00:00.000Z');
    fixture.doc.dispatch('visibilitychange');
    assert.equal(
      fixture.bannerText(),
      '最終バックアップから10日経過',
      '隠れたのに描き直している',
    );
  });
});

test('init: doc が addEventListener を持たない環境でも起動する（APIの不在 / 裁定#44）', () => {
  const fixture = createFixture({ withoutDocListener: true });
  assert.equal(typeof fixture.doc.addEventListener, 'undefined', 'スタブが条件を再現していない');
  let handle = null;
  assert.doesNotThrow(() => {
    handle = fixture.start();
  });
  assert.notEqual(handle, null);
  assert.equal(fixture.bannerText(), TEXT_NEVER);
  assert.equal(fixture.doc.listeners.length, 0);
});

test('init: 時計が読めないときは日付を作らず催促側へ倒す（沈黙しない / 裁定#44）', () => {
  const fixture = createFixture();
  fixture.seed([dummyItem(1)]);
  const { result, messages } = captureError(() => {
    const handle = init(fixture.ctx, {
      doc: fixture.doc,
      view: fixture.view,
      now: () => 'not-a-date',
    });
    return { handle, exported: handle.exportJson() };
  });
  assert.equal(result.exported.ok, true, 'ダウンロード自身は止めない（最後の防波堤）');
  assert.equal(result.exported.name, 'subscan-backup-unknown.json', '読めない日付をファイル名に漏らしている');
  assert.equal(fixture.bannerText(), TEXT_NEVER, '日数を数えないのに催促をやめている');
  assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
});

test('init: 読み込んだ meta の lastBackupAt が壊れていても warn へ倒す（4変形: 値の形）', () => {
  // 裁定#83 以降、JSONの読み込み経路（readBackup）を通った壊れた lastBackupAt は null に倒れる。
  // それでもこの検査を残すのは、js/store.js の setMeta を直叩きする経路が検証を持たないため（裁定#86）で、
  // そこからは任意のJSON値が入り得る。裁定#86 が明記した二重の歯止めの片方なので消さない
  for (const bad of [42, true, {}, [], '', '   ', '2026-02-30T00:00:00.000Z', '2026-12-06T17:30', '2026/12/06']) {
    withTZ('Asia/Tokyo', () => {
      const fixture = createFixture();
      fixture.store.setMeta({ lastBackupAt: bad });
      fixture.start();
      assert.equal(fixture.bannerText(), TEXT_NEVER, JSON.stringify(bad));
      assert.ok(fixture.bannerClass().includes('backup-banner--warn'), JSON.stringify(bad));
    });
  }
});

test('localDayOf: 暦に存在しない日付を黙って繰り越さない（判定を js/dates.js に委ねている確認）', () => {
  // JS の Date は存在しない日付を**繰り越す**（Invalid Date にならない）ので、
  // 形の照合だけでは暦の検査にならない。繰り越す入力そのものを並べて確かめる。
  // この検査を消すと、壊れた記録が「2日後の実在する日付」として通る状態に気づけなくなる
  for (const bad of [
    '2026-02-30T00:00:00.000Z',
    '2027-02-29T00:00:00.000Z',
    '2026-04-31T00:00:00.000Z',
    '2026-02-30',
  ]) {
    const naive = new Date(bad);
    assert.equal(
      Number.isNaN(naive.getTime()),
      false,
      bad + ': この入力はもう繰り越しない（検査の前提が変わった）',
    );
    assert.notEqual(
      withTZ('UTC', () => toLocalDateISO(naive)),
      bad.slice(0, 10),
      bad + ': 繰り越しが起きていないので検査が空振りしている',
    );
    for (const tz of TZS) {
      assert.equal(
        withTZ(tz, () => localDayOf(bad)),
        '',
        tz + ' / ' + bad + ': 暦に無い日付を実在する日付として受けている',
      );
    }
  }
  // 月・日が範囲外のものは Date 自体が Invalid になる（こちらは繰り越さない）
  for (const bad of ['2026-13-01T00:00:00.000Z', '2026-12-32T00:00:00.000Z', '2026-00-10T00:00:00.000Z']) {
    assert.equal(Number.isNaN(new Date(bad).getTime()), true, bad);
    assert.equal(withTZ('UTC', () => localDayOf(bad)), '', bad);
  }
  // 通るべきケース（裁定#36）: 暦として存在する日付は落とさない
  assert.equal(withTZ('UTC', () => localDayOf('2028-02-29T00:00:00.000Z')), '2028-02-29', '闏日を落としている');
  assert.equal(withTZ('UTC', () => localDayOf('2026-02-28T00:00:00.000Z')), '2026-02-28');
  assert.equal(withTZ('UTC', () => localDayOf('2026-12-31T23:59:59.999Z')), '2026-12-31');
  assert.equal(withTZ('UTC', () => localDayOf('2028-02-29')), '2028-02-29');
});

test('init: 時計が暦に無い日付を返しても繰り越さない（ファイル名とバナー）', () => {
  withTZ('Asia/Tokyo', () => {
    const fixture = createFixture();
    fixture.seed([dummyItem(1)]);
    const { result, messages } = captureError(() => {
      const handle = init(fixture.ctx, {
        doc: fixture.doc,
        view: fixture.view,
        now: () => '2026-02-30T00:00:00.000Z',
      });
      return handle.exportJson();
    });
    assert.equal(result.ok, true, 'ダウンロード自体は止めない（最後の防波堤）');
    assert.equal(result.name, 'subscan-backup-unknown.json', '繰り越した日付をファイル名に入れている');
    assert.equal(result.name.includes('2026-03-02'), false, '2日後の日付が漏れている');
    assert.equal(fixture.bannerText(), TEXT_NEVER);
    assert.ok(messages.length > 0, 'console.error が出ていない（沈黙）');
  });
});

// 既定の時計（opts.now を渡さない経路）で書き出し、できたファイル名を返す。
// 本番で実際に動くのはこの経路なので、差し替え口を通らない形でも検査する
function exportNameWithDefaultClock() {
  const fixture = createFixture();
  const handle = init(fixture.ctx, { doc: fixture.doc, view: fixture.view });
  assert.notEqual(handle, null);
  const result = handle.exportJson();
  assert.equal(result.ok, true);
  return result.name;
}

test('init: opts.now を渡さない既定の経路も現地枠（UTC枠へ退化していない / 条件7）', () => {
  // 既定経路は実時計を読むので瞬間を選べない。そこで Pacific/Kiritimati（UTC+14）と
  // Pacific/Midway（UTC-11）を使う。この2地域はどちらも夏時間を持たず25時間離れているので、
  // **どの瞬間でも現地の暦日が必ず異なる**。両者が同じ暦日になったら
  // UTC枠（toISOString の先頭10文字）に退化している。
  // UTCの日付が2回の読み取りの間に切り替わる瞬間だけは退化した実装も差が出得るので、
  // 組を2回取ってどちらも異なることを求める
  const NAME = /^subscan-backup-\d{4}-\d{2}-\d{2}\.json$/;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const far = withTZ('Pacific/Kiritimati', exportNameWithDefaultClock);
    const near = withTZ('Pacific/Midway', exportNameWithDefaultClock);
    assert.match(far, NAME, far);
    assert.match(near, NAME, near);
    assert.notEqual(
      far,
      near,
      'UTC+14 と UTC-11 で同じ暦日になった（既定の時計がUTCの暦日を使っている）: ' + far,
    );
  }

  // 既定経路でも、書き出した直後は「本日」になる
  // （記録側の変換と今日側の変換が同じ現地枠で、保存値は瞬間のまま）
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Midway', 'Asia/Tokyo', 'America/Los_Angeles']) {
    withTZ(tz, () => {
      const fixture = createFixture();
      const handle = init(fixture.ctx, { doc: fixture.doc, view: fixture.view });
      const result = handle.exportJson();
      assert.equal(result.ok, true, tz);
      assert.equal(fixture.bannerText(), TEXT_TODAY, tz + ': 書き出した直後なのに「本日」でない');
      assert.match(fixture.store.getMeta().lastBackupAt, INSTANT_Z, tz + ': 記録が瞬間の形でない');
      assert.equal(result.name, 'subscan-backup-' + withTZ(tz, () => toTodayISO(new Date(fixture.store.getMeta().lastBackupAt))) + '.json', tz);
    });
  }
});
