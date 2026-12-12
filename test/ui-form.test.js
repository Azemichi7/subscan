// T-006: 登録・編集フォーム（js/ui-form.js）
//
// 検査方針:
//   - 判定・組み立ては純粋関数（FORM_KEYS / fromFormValues / visibleKeys / toFormValues /
//     validateFormOnly / messageFor）で検証する。偽のDOMに依存する範囲は画面の組み立てと
//     表示切替・保存の呼び出し経路だけに絞る
//   - 期待値（10個のキー・20種の文言・添え書き）はテスト側にリテラルで書く。
//     実装の定数を import して比べない（定数を変える変異で期待値も一緒に動く / 裁定#23）。
//     ただし他チケットの所有物（js/model.js の ERROR_CODES）は「下限」で突き合わせる（裁定#54）
//   - 偽のDOMを本物より緩くしない（裁定#48）。本物に寄せたのは次の5点:
//       * innerHTML への代入で children が消え、appendChild した子は innerHTML に現れる
//       * select の value は option に無い値を受け付けない（未選択は ''、未設定は先頭の option）
//       * input[type=number] / input[type=date] は形式に合わない値を '' に落とす
//       * checked は真偽値へ寄せる（本物の IDL 属性と同じ）
//       * 属性名は大文字小文字を区別せず、style は値と優先度（important）を状態として持つ
//       * リスナは type ごとに複数持てる（1つに潰さない）
//   - 保存は本物の js/store.js ＋ 容量上限のある偽ストレージで検証する。
//     「容量上限が無いスタブ」にすると storage.quota の経路を踏めない
//   - 時計は進む時計を使う（裁定#50）。固定時計は時間とともに悪化する欠陥を隠す
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FORM_KEYS,
  fromFormValues,
  init,
  messageFor,
  toFormValues,
  validateFormOnly,
  visibleKeys,
} from '../js/ui-form.js';
import { createStore } from '../js/store.js';
import { ERROR_CODES, validate } from '../js/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'js', 'ui-form.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
// 「コードとして呼んでいないか」を見る検査はコメントを外したものに対して行う。
// コメントで言及しただけで落とすと、裁定や理由を書き残せなくなる。
// 逆に、チケットが「本文に含まれない」と定めたトークン（delete / removeItem /
// addMonths / nextRenewalDate）は、コメントも含めた全文で検査する（より厳しい側に寄せる）
const stripJsComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/[ \t]\/\/.*$/gm, '');
const CODE = stripJsComments(SOURCE);

// チケットの表のとおり。実装から取らず、ここにリテラルで書く
const EXPECTED_FORM_KEYS = [
  'name',
  'amount',
  'cycle',
  'renewalAnchor',
  'paymentMethod',
  'memo',
  'startDate',
  'isTrial',
  'trialEndDate',
  'warnDaysOverride',
];

const UNKNOWN_MESSAGE = '入力内容を確認してください';
const QUOTA_MESSAGE = '端末の空き容量が足りません。JSONを書き出してから不要な項目を停止してください';

// ---------------------------------------------------------------- 偽のDOM

// 本物の input[type=number] は「妥当な浮動小数点数」でない値の代入を '' に落とす
const NUMBER_VALUE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealDate(text) {
  const matched = DATE_SHAPE.exec(text);
  if (matched === null) return false;
  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);
  if (month < 1 || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const table = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= table[month - 1];
}

function serializeChild(child) {
  const tag = String(child.tagName).toLowerCase();
  const cls = child.className ? ' class="' + child.className + '"' : '';
  return '<' + tag + cls + '>' + child.textContent + child.innerHTML + '</' + tag + '>';
}

function createFakeElement(tagName, doc) {
  const el = {
    tagName: String(tagName).toUpperCase(),
    ownerDocument: doc,
    attrs: new Map(),
    children: [],
    parentNode: null,
    className: '',
    textContent: '',
    listeners: new Map(),
    styleCalls: [],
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
    removeAttribute(name) {
      this.attrs.delete(String(name).toLowerCase());
    },
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    addEventListener(type, handler) {
      const key = String(type);
      const list = this.listeners.get(key);
      if (list === undefined) this.listeners.set(key, [handler]);
      else list.push(handler);
    },
    dispatchEvent(event) {
      const list = this.listeners.get(String(event.type));
      for (const handler of (list === undefined ? [] : list).slice()) handler.call(this, event);
      return true;
    },
  };

  // style は「呼び出しの記録」と「状態」の両方を持つ。状態で照合することで
  // 隠してから見せ直す（またはその逆の）順序の入れ替わりも拾える
  const declarations = new Map();
  el.style = {
    setProperty(name, value, priority) {
      const key = String(name).toLowerCase();
      const pri = priority === undefined || priority === null ? '' : String(priority).toLowerCase();
      el.styleCalls.push({ name: String(name), value: String(value), priority: pri });
      if (String(value) === '') declarations.delete(key);
      else declarations.set(key, { value: String(value), priority: pri });
    },
    removeProperty(name) {
      const key = String(name).toLowerCase();
      const before = declarations.has(key) ? declarations.get(key).value : '';
      declarations.delete(key);
      el.styleCalls.push({ name: String(name), value: '', priority: '', cleared: true });
      return before;
    },
    getPropertyValue(name) {
      const key = String(name).toLowerCase();
      return declarations.has(key) ? declarations.get(key).value : '';
    },
    getPropertyPriority(name) {
      const key = String(name).toLowerCase();
      return declarations.has(key) ? declarations.get(key).priority : '';
    },
  };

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

  let valueText = '';
  let explicitSelection = null;
  Object.defineProperty(el, 'value', {
    enumerable: true,
    configurable: true,
    get() {
      if (el.tagName !== 'SELECT') return valueText;
      // 本物の select: 明示的に未選択にされたら ''、一度も設定していなければ先頭の option
      if (explicitSelection !== null) return explicitSelection;
      const first = el.children.find((child) => child.tagName === 'OPTION');
      return first === undefined ? '' : first.value;
    },
    set(next) {
      const text = String(next);
      if (el.tagName === 'SELECT') {
        const hit = el.children.find((child) => child.tagName === 'OPTION' && child.value === text);
        explicitSelection = hit === undefined ? '' : text;
        return;
      }
      const type = String(el.getAttribute('type') === null ? '' : el.getAttribute('type')).toLowerCase();
      if (el.tagName === 'INPUT' && type === 'number') {
        valueText = text === '' || NUMBER_VALUE.test(text) ? text : '';
        return;
      }
      if (el.tagName === 'INPUT' && type === 'date') {
        valueText = text === '' || isRealDate(text) ? text : '';
        return;
      }
      valueText = text;
    },
  });

  let checkedState = false;
  Object.defineProperty(el, 'checked', {
    enumerable: true,
    configurable: true,
    get() {
      return checkedState;
    },
    set(next) {
      checkedState = Boolean(next);
    },
  });

  return el;
}

function createFakeDocument() {
  const doc = {
    created: [],
    listeners: new Map(),
    createElement(tag) {
      const el = createFakeElement(tag, doc);
      doc.created.push(el);
      return el;
    },
    addEventListener(type, handler) {
      const key = String(type);
      const list = doc.listeners.get(key);
      if (list === undefined) doc.listeners.set(key, [handler]);
      else list.push(handler);
    },
    dispatchEvent(event) {
      const list = doc.listeners.get(String(event.type));
      for (const handler of (list === undefined ? [] : list).slice()) handler.call(doc, event);
      return true;
    },
  };
  return doc;
}

// 容量上限のある偽ストレージ（本物の localStorage に寄せる）。
// 上限が無いスタブにすると storage.quota の経路を一度も踏めない。
// 削除系APIは持たせない（js/store.js が呼ばないことを、無いことで示す）
function createFakeStorage(limitBytes = 1000000) {
  const map = new Map();
  const used = () => {
    let total = 0;
    for (const pair of map) total += pair[0].length + pair[1].length;
    return total;
  };
  return {
    map,
    get length() {
      return map.size;
    },
    key(index) {
      const keys = Array.from(map.keys());
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(name) {
      const key = String(name);
      return map.has(key) ? map.get(key) : null;
    },
    setItem(name, value) {
      const key = String(name);
      const text = String(value);
      const before = map.has(key) ? key.length + map.get(key).length : 0;
      if (used() - before + key.length + text.length > limitBytes) {
        const error = new Error('quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      map.set(key, text);
    },
  };
}

// 進む時計（裁定#50）。固定時計は「時間とともに悪化する欠陥」を隠す
function createClock() {
  let tick = 0;
  return () => {
    tick += 1;
    return new Date(Date.UTC(2026, 10, 24, 9, 0, tick)).toISOString();
  };
}

function createCtx(options = {}) {
  const doc = createFakeDocument();
  const keys = [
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
  const els = {};
  for (const key of keys) els[key] = createFakeElement('section', doc);

  const storage = options.storage === undefined ? createFakeStorage() : options.storage;
  const store = options.store === undefined ? createStore(storage, createClock()) : options.store;
  const refreshCalls = [];
  const ctx = {
    store,
    els,
    refresh() {
      refreshCalls.push(true);
    },
  };
  return { ctx, doc, els, store, storage, refreshCalls };
}

function setUp(options = {}) {
  const base = createCtx(options);
  const api = init(base.ctx, base.doc);
  return { ...base, api };
}

// 画面の項目行・入力欄・エラー行を key で引く
const fieldOf = (api, key) => api.view.fields[key];
const inputOf = (api, key) => fieldOf(api, key).input;
const errorTextOf = (api, key) => fieldOf(api, key).error.textContent;
const statusTextOf = (api) => api.view.status.textContent;

// 隠れている = hidden 属性 ＋ インライン display:none !important の両方（裁定#52）
const isHiddenBoth = (el) =>
  el.hasAttribute('hidden') &&
  el.style.getPropertyValue('display') === 'none' &&
  el.style.getPropertyPriority('display') === 'important';

// 見えている = hidden 属性が無く、インラインの display も残っていない
const isShown = (el) =>
  !el.hasAttribute('hidden') && el.style.getPropertyValue('display') === '';

function fire(el, type) {
  el.dispatchEvent(new Event(type));
}

function setTrial(api, on) {
  inputOf(api, 'isTrial').checked = on;
  fire(inputOf(api, 'isTrial'), 'change');
}

function fillValues(api, values) {
  for (const key of Object.keys(values)) {
    if (key === 'isTrial') inputOf(api, key).checked = Boolean(values[key]);
    else inputOf(api, key).value = values[key];
  }
}

const storedItems = (storage) => {
  const raw = storage.getItem('subscan.v1');
  return raw === null ? [] : JSON.parse(raw).items;
};

// ---------------------------------------------------------------- FORM_KEYS

test('FORM_KEYS: チケットの10項目と完全一致する', () => {
  assert.deepEqual(FORM_KEYS, EXPECTED_FORM_KEYS);
  assert.equal(FORM_KEYS.length, 10, 'フォーム項目の数が10ではない');
  assert.equal(new Set(FORM_KEYS).size, 10, 'FORM_KEYS に重複がある');
});

test('FORM_KEYS: renewalAnchor を含み、計算値の nextRenewalDate を含まない', () => {
  assert.ok(FORM_KEYS.includes('renewalAnchor'), 'renewalAnchor が無い');
  assert.ok(!FORM_KEYS.includes('nextRenewalDate'), '計算値の nextRenewalDate が混ざっている');
  assert.ok(!FORM_KEYS.includes('status'), 'status は入力欄にしない');
  assert.ok(!FORM_KEYS.includes('id'), 'id は入力欄にしない');
});

// ---------------------------------------------------------------- fromFormValues

test('fromFormValues: warnDaysOverride は空文字 → null、数字文字列 → 数値', () => {
  assert.equal(fromFormValues({ warnDaysOverride: '' }).warnDaysOverride, null);
  assert.equal(fromFormValues({ warnDaysOverride: '3' }).warnDaysOverride, 3);
  // 0 は有効な値。空と見なして null にしない
  assert.equal(fromFormValues({ warnDaysOverride: '0' }).warnDaysOverride, 0);
  assert.equal(fromFormValues({ warnDaysOverride: 0 }).warnDaysOverride, 0);
  // 境界値はそのまま通し、判定は js/model.js に任せる
  assert.equal(fromFormValues({ warnDaysOverride: '365' }).warnDaysOverride, 365);
  assert.equal(fromFormValues({ warnDaysOverride: '366' }).warnDaysOverride, 366);
  // 解釈できない形は原値のまま渡す（model が warnDaysOverride.invalid を返せるようにする）
  assert.equal(fromFormValues({ warnDaysOverride: '-3' }).warnDaysOverride, '-3');
  assert.equal(fromFormValues({ warnDaysOverride: '3日' }).warnDaysOverride, '3日');
  assert.equal(fromFormValues({ warnDaysOverride: null }).warnDaysOverride, null);
  assert.equal(fromFormValues({}).warnDaysOverride, null);
});

test('fromFormValues: startDate は空文字 → null、memo は空文字 → 空文字', () => {
  const values = fromFormValues({ startDate: '', memo: '' });
  assert.equal(values.startDate, null);
  assert.equal(values.memo, '');
  // 空白だけの入力も「未入力」として扱う
  assert.equal(fromFormValues({ startDate: '   ' }).startDate, null);
  assert.equal(fromFormValues({ startDate: '2026-01-05' }).startDate, '2026-01-05');
  assert.equal(fromFormValues({ memo: ' 書いた ' }).memo, '書いた');
  assert.equal(fromFormValues({ paymentMethod: '' }).paymentMethod, '');
  assert.equal(fromFormValues({ name: '' }).name, '');
});

test('fromFormValues: 戻り値に isTrial キーが存在しない（ON / OFF のどちらでも）', () => {
  for (const flag of [true, false, undefined, null, '', 'on', 0, 1]) {
    const values = fromFormValues({ isTrial: flag, trialEndDate: '2026-12-10' });
    assert.ok(
      !Object.prototype.hasOwnProperty.call(values, 'isTrial'),
      'isTrial キーが出力されている（isTrial: ' + String(flag) + '）',
    );
    assert.ok(!Object.keys(values).includes('isTrial'), 'isTrial がキー一覧に現れている');
  }
});

test('fromFormValues: チェックOFFなら trialEndDate は入力欄に値が残っていても null', () => {
  const values = fromFormValues({ isTrial: false, trialEndDate: '2026-12-10' });
  assert.equal(values.trialEndDate, null);
  assert.equal(fromFormValues({ trialEndDate: '2026-12-10' }).trialEndDate, null);
});

test('fromFormValues: チェックONなら renewalAnchor は trialEndDate の値になる（旧値を使わない）', () => {
  const withOld = fromFormValues({
    isTrial: true,
    trialEndDate: '2026-12-10',
    renewalAnchor: '2027-06-01',
  });
  assert.equal(withOld.renewalAnchor, '2026-12-10');
  assert.equal(withOld.trialEndDate, '2026-12-10');

  const withEmpty = fromFormValues({ isTrial: true, trialEndDate: '2026-12-10', renewalAnchor: '' });
  assert.equal(withEmpty.renewalAnchor, '2026-12-10');
  assert.equal(withEmpty.trialEndDate, '2026-12-10');
});

test('fromFormValues: チェックOFFなら renewalAnchor は入力値のまま', () => {
  const values = fromFormValues({
    isTrial: false,
    trialEndDate: '2026-12-10',
    renewalAnchor: '2027-06-01',
  });
  assert.equal(values.renewalAnchor, '2027-06-01');
  assert.equal(values.trialEndDate, null);
  assert.equal(fromFormValues({ isTrial: false, renewalAnchor: '' }).renewalAnchor, null);
  assert.equal(fromFormValues({ isTrial: true, trialEndDate: '' }).renewalAnchor, null);
});

test('fromFormValues: 金額は数字文字列を数値にし、記号つき・空白入りは原値のまま渡す', () => {
  assert.equal(fromFormValues({ amount: '1000' }).amount, 1000);
  assert.equal(fromFormValues({ amount: ' 1000 ' }).amount, 1000);
  assert.equal(fromFormValues({ amount: '0' }).amount, 0);
  assert.equal(fromFormValues({ amount: 0 }).amount, 0);
  assert.equal(fromFormValues({ amount: '' }).amount, null);
  assert.equal(fromFormValues({ amount: '   ' }).amount, null);
  assert.equal(fromFormValues({ amount: null }).amount, null);
  // , ¥ 円 全角数字 の解釈は js/model.js の責務。ここで先に潰さない
  assert.equal(fromFormValues({ amount: '1,000' }).amount, '1,000');
  assert.equal(fromFormValues({ amount: '¥1000' }).amount, '¥1000');
  assert.equal(fromFormValues({ amount: '１０００' }).amount, '１０００');
  assert.equal(fromFormValues({ amount: '10 00' }).amount, '10 00');
  assert.equal(fromFormValues({ amount: '-5' }).amount, '-5');
});

test('fromFormValues: cycle と status は大文字小文字を変えずに渡す', () => {
  assert.equal(fromFormValues({ cycle: 'monthly' }).cycle, 'monthly');
  assert.equal(fromFormValues({ cycle: 'Monthly' }).cycle, 'Monthly');
  assert.equal(fromFormValues({ cycle: '' }).cycle, '');
  assert.equal(fromFormValues({ status: 'stopped' }).status, 'stopped');
  assert.equal(fromFormValues({ status: 'Stopped' }).status, 'Stopped');
  assert.equal(fromFormValues({}).status, '');
});

test('fromFormValues: 引数が値でない形でも落ちず、保存可能な形を返す', () => {
  for (const input of [undefined, null, '', 0, [], 'abc']) {
    const values = fromFormValues(input);
    assert.equal(typeof values, 'object');
    assert.equal(values.name, '');
    assert.equal(values.amount, null);
    assert.equal(values.trialEndDate, null);
    assert.ok(!Object.prototype.hasOwnProperty.call(values, 'isTrial'));
  }
});

// ---------------------------------------------------------------- visibleKeys

test('visibleKeys: チェックONのとき trialEndDate を含み renewalAnchor を含まない', () => {
  const keys = visibleKeys({ isTrial: true });
  assert.ok(keys.includes('trialEndDate'), 'トライアル終了日の欄が出ていない');
  assert.ok(!keys.includes('renewalAnchor'), 'トライアル中なのに次回更新日の欄が出ている');
});

test('visibleKeys: チェックOFFのとき renewalAnchor を含み trialEndDate を含まない', () => {
  const keys = visibleKeys({ isTrial: false });
  assert.ok(keys.includes('renewalAnchor'), 'OFFに戻しても次回更新日の欄が復帰していない');
  assert.ok(!keys.includes('trialEndDate'), 'OFFなのにトライアル終了日の欄が出ている');
  // 未指定・空文字・0 はOFF扱い
  for (const flag of [undefined, null, '', 0]) {
    const other = visibleKeys({ isTrial: flag });
    assert.ok(other.includes('renewalAnchor'), 'isTrial: ' + String(flag) + ' でOFF扱いになっていない');
    assert.ok(!other.includes('trialEndDate'), 'isTrial: ' + String(flag) + ' でONになっている');
  }
});

test('visibleKeys: どちらの場合も FORM_KEYS の部分集合で、name / amount / cycle を必ず含む', () => {
  for (const flag of [true, false]) {
    const keys = visibleKeys({ isTrial: flag });
    assert.equal(keys.length, 9, 'isTrial: ' + String(flag) + ' のとき表示するキーが9個でない');
    assert.equal(new Set(keys).size, keys.length, '重複がある');
    for (const key of keys) {
      assert.ok(FORM_KEYS.includes(key), key + ' は FORM_KEYS に無いキー');
    }
    for (const key of ['name', 'amount', 'cycle', 'isTrial']) {
      assert.ok(keys.includes(key), key + ' が表示対象から抜けている');
    }
    // 並び順は FORM_KEYS の順を保つ（行の並びが入力の順序になるため）
    assert.deepEqual(
      keys,
      FORM_KEYS.filter((key) => keys.includes(key)),
    );
  }
});

test('visibleKeys: 引数が値でない形でもOFF扱いで落ちない', () => {
  for (const input of [undefined, null, '', 0, [], 'abc']) {
    const keys = visibleKeys(input);
    assert.ok(keys.includes('renewalAnchor'));
    assert.ok(!keys.includes('trialEndDate'));
  }
});

// ---------------------------------------------------------------- toFormValues

test('toFormValues: trialEndDate があれば isTrial: true、null なら false', () => {
  assert.equal(toFormValues({ trialEndDate: '2026-12-01' }).isTrial, true);
  assert.equal(toFormValues({ trialEndDate: null }).isTrial, false);
  assert.equal(toFormValues({}).isTrial, false);
  // 終了日が過去でもONのまま（終了日はアンカーとして使われ続ける）
  assert.equal(toFormValues({ trialEndDate: '2020-01-01' }).isTrial, true);
});

test('toFormValues: null の項目は空文字になり、0 は 0 のまま文字列化される', () => {
  const values = toFormValues({
    id: 'id-1',
    name: 'テストサービスA',
    amount: 0,
    cycle: 'monthly',
    renewalAnchor: '2026-12-01',
    paymentMethod: null,
    memo: null,
    startDate: null,
    trialEndDate: null,
    status: 'active',
    warnDaysOverride: 0,
  });
  assert.equal(values.paymentMethod, '');
  assert.equal(values.memo, '');
  assert.equal(values.startDate, '');
  assert.equal(values.trialEndDate, '');
  assert.equal(values.amount, '0', '金額の 0 が空欄になっている');
  assert.equal(values.warnDaysOverride, '0', '警告日数の 0 が空欄になっている');
  assert.equal(values.isTrial, false);
  assert.equal(values.status, 'active');
  // 入力欄に入れる値はすべて文字列（isTrial だけ真偽値）
  for (const key of Object.keys(values)) {
    if (key === 'isTrial') continue;
    assert.equal(typeof values[key], 'string', key + ' が文字列になっていない');
  }
});

test('toFormValues: 型違い・未定義の項目でも落ちず空文字になる', () => {
  const values = toFormValues({ name: { a: 1 }, amount: NaN, memo: ['x'], warnDaysOverride: true });
  assert.equal(values.name, '');
  assert.equal(values.amount, '');
  assert.equal(values.memo, '');
  assert.equal(values.warnDaysOverride, '');
  for (const input of [undefined, null, '', 0, []]) {
    assert.equal(toFormValues(input).name, '');
    assert.equal(toFormValues(input).isTrial, false);
  }
});

test('toFormValues → fromFormValues の往復で id / name / amount / renewalAnchor / trialEndDate が保つ', () => {
  const plain = {
    id: 'id-plain',
    name: 'テストサービスA',
    amount: 1480,
    cycle: 'monthly',
    renewalAnchor: '2026-12-05',
    paymentMethod: 'カード',
    memo: 'ダミーのメモ',
    startDate: '2026-01-05',
    trialEndDate: null,
    status: 'active',
    warnDaysOverride: 3,
  };
  const back = fromFormValues(toFormValues(plain));
  for (const key of ['id', 'name', 'amount', 'renewalAnchor', 'trialEndDate']) {
    assert.deepEqual(back[key], plain[key], key + ' が往復で変わった');
  }
  // 残りの項目も往復で変わらない（status を落とすと編集保存で停止が解除されてしまう）
  for (const key of ['cycle', 'paymentMethod', 'memo', 'startDate', 'status', 'warnDaysOverride']) {
    assert.deepEqual(back[key], plain[key], key + ' が往復で変わった');
  }

  // トライアル中の項目（保存時に renewalAnchor = trialEndDate になっている形）でも往復で保つ
  const trial = {
    id: 'id-trial',
    name: 'テストサービスB',
    amount: 980,
    cycle: 'yearly',
    renewalAnchor: '2026-12-10',
    paymentMethod: '',
    memo: '',
    startDate: null,
    trialEndDate: '2026-12-10',
    status: 'stopped',
    warnDaysOverride: null,
  };
  const trialBack = fromFormValues(toFormValues(trial));
  for (const key of ['id', 'name', 'amount', 'renewalAnchor', 'trialEndDate', 'status']) {
    assert.deepEqual(trialBack[key], trial[key], key + ' が往復で変わった');
  }
  assert.equal(toFormValues(trial).isTrial, true);
});

// ---------------------------------------------------------------- validateFormOnly

test('validateFormOnly: チェックONで終了日が空のときだけ trialEndDate.required を返す', () => {
  assert.deepEqual(validateFormOnly({ isTrial: true, trialEndDate: '' }), {
    errors: [{ field: 'trialEndDate', code: 'trialEndDate.required' }],
  });
  assert.deepEqual(validateFormOnly({ isTrial: true, trialEndDate: '2026-12-01' }).errors, []);
  assert.deepEqual(validateFormOnly({ isTrial: false, trialEndDate: '' }).errors, []);
  // 空白だけ・未定義も未入力として扱う
  assert.equal(validateFormOnly({ isTrial: true, trialEndDate: '   ' }).errors.length, 1);
  assert.equal(validateFormOnly({ isTrial: true }).errors.length, 1);
  assert.equal(validateFormOnly({ isTrial: true, trialEndDate: null }).errors.length, 1);
});

test('validateFormOnly: 出ていない欄のエラー（renewalAnchor.required）を併記しない', () => {
  const codes = validateFormOnly({ isTrial: true, trialEndDate: '' }).errors.map((e) => e.code);
  assert.ok(!codes.includes('renewalAnchor.required'), '出ていない欄のエラーを出している');
  assert.deepEqual(codes, ['trialEndDate.required']);
});

test('validateFormOnly: チェックOFFのときは trialEndDate.required を返さない', () => {
  const codes = validateFormOnly({ isTrial: false, renewalAnchor: '' }).errors.map((e) => e.code);
  assert.ok(!codes.includes('trialEndDate.required'));
  assert.deepEqual(codes, [], '必須判定は js/model.js の renewalAnchor.required に任せる');
  // 他の検証（名前・金額・サイクル）には手を出さない
  assert.deepEqual(validateFormOnly({ name: '', amount: '', cycle: '' }).errors, []);
});

test('validateFormOnly: 引数が値でない形でも落ちずエラー0件', () => {
  for (const input of [undefined, null, '', 0, [], 'abc']) {
    assert.deepEqual(validateFormOnly(input).errors, []);
  }
});

// ---------------------------------------------------------------- messageFor

// T-002 の16種 + フォーム固有の trialEndDate.required + T-005 の3種 = 20種。
// 実装から取らずここに書く（実装の定数を変える変異で期待値も動くのを防ぐ / 裁定#23）
const EXPECTED_CODES = [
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
  'trialEndDate.required',
  'storage.quota',
  'id.notFound',
  'id.duplicate',
];

test('messageFor: 20種すべてに空でない固有の文言がある', () => {
  assert.equal(EXPECTED_CODES.length, 20, '期待するコードの数が20ではない');
  assert.equal(new Set(EXPECTED_CODES).size, 20, '期待するコードに重複がある');

  const seen = new Map();
  for (const code of EXPECTED_CODES) {
    const message = messageFor({ field: code.split('.')[0], code });
    assert.equal(typeof message, 'string', code + ' の戻り値が文字列でない');
    assert.ok(message.length > 0, code + ' の文言が空');
    assert.notEqual(message, UNKNOWN_MESSAGE, code + ' に専用の文言が無い（共通文言に落ちている）');
    assert.ok(!seen.has(message), code + ' の文言が ' + String(seen.get(message)) + ' と重複している');
    seen.set(message, code);
  }
  assert.equal(seen.size, 20);
});

test('messageFor: storage.quota の文言がチケットの指定どおり', () => {
  assert.equal(messageFor({ field: 'storage', code: 'storage.quota' }), QUOTA_MESSAGE);
});

test('messageFor: js/model.js の ERROR_CODES 全件が専用の文言を持つ（下限の突き合わせ）', () => {
  assert.ok(ERROR_CODES.length >= 16, 'ERROR_CODES が16種より少ない');
  for (const code of ERROR_CODES) {
    assert.notEqual(
      messageFor({ code }),
      UNKNOWN_MESSAGE,
      'model.js の ' + code + ' に対応する文言が無い',
    );
    assert.ok(EXPECTED_CODES.includes(code), 'テストの期待コード一覧に ' + code + ' が無い');
  }
});

test('messageFor: 未知のコードは共通の文言を返す', () => {
  assert.equal(messageFor({ code: 'unknown.code' }), UNKNOWN_MESSAGE);
  // 値の形: 空文字 / null / undefined / 数値 / 配列 / 文字列 / プロトタイプ由来のキー
  for (const input of [
    { code: '' },
    { code: 123 },
    { code: null },
    { code: {} },
    { code: 'constructor' },
    { code: 'toString' },
    { code: '__proto__' },
    {},
    null,
    undefined,
    '',
    0,
    [],
  ]) {
    assert.equal(messageFor(input), UNKNOWN_MESSAGE, JSON.stringify(input) + ' が共通文言にならない');
  }
});

test('messageFor: コードの大文字小文字と前後の空白は別物として扱う', () => {
  assert.equal(messageFor({ code: 'NAME.REQUIRED' }), UNKNOWN_MESSAGE);
  assert.equal(messageFor({ code: 'Name.Required' }), UNKNOWN_MESSAGE);
  assert.equal(messageFor({ code: ' name.required ' }), UNKNOWN_MESSAGE);
  assert.equal(messageFor({ code: 'name.required' }), messageFor('name.required'));
  assert.notEqual(messageFor({ code: 'name.required' }), UNKNOWN_MESSAGE);
});

test('messageFor: 文字列のコードを直接渡しても同じ文言を返す', () => {
  for (const code of EXPECTED_CODES) {
    assert.equal(messageFor(code), messageFor({ code }), code + ' で文字列渡しと差がある');
  }
});

// ---------------------------------------------------------------- ソースの静的検査

// 検出器が生きていることを先に確かめる（空振りする検査は何も守らない）
const containsToken = (source, token) => source.includes(token);

test('js/ui-form.js: 削除系の呼び出し（delete / removeItem）が含まれない', () => {
  for (const token of ['delete', 'removeItem']) {
    assert.ok(
      containsToken('const a = 1; ' + token + ' x;', token),
      '検出器が ' + token + ' を見つけられない（検査が空振りしている）',
    );
    assert.ok(
      !containsToken(SOURCE, token),
      'js/ui-form.js に ' + token + ' が含まれている（削除機能は作らない / requirements 1-5）',
    );
  }
});

test('js/ui-form.js: 繰り越し計算（addMonths / nextRenewalDate）が含まれない', () => {
  for (const token of ['addMonths', 'nextRenewalDate']) {
    assert.ok(
      containsToken('x = ' + token + '(y);', token),
      '検出器が ' + token + ' を見つけられない（検査が空振りしている）',
    );
    assert.ok(
      !containsToken(SOURCE, token),
      'js/ui-form.js に ' + token + ' が含まれている（繰り越し計算は T-004 / 表示は T-007）',
    );
  }
});

test('js/ui-form.js: validate を通さない保存経路（normalize / 直接のストレージ操作）が無い', () => {
  for (const token of ['normalize', 'setItem', 'localStorage', 'sessionStorage']) {
    assert.ok(
      containsToken('a.' + token + '(b)', token),
      '検出器が ' + token + ' を見つけられない（検査が空振りしている）',
    );
    assert.ok(
      !containsToken(CODE, token),
      'js/ui-form.js に ' + token + ' がある（normalize は不正値を原値のまま残すため、'
        + '保存は必ず ctx.store.upsert() 経由にする）',
    );
  }
  assert.ok(containsToken(CODE, 'store.upsert('), 'ctx.store.upsert() を呼んでいない');
  assert.ok(containsToken(CODE, 'store.setStatus('), 'ctx.store.setStatus() を呼んでいない');
});

test('js/ui-form.js: store に対して使うAPIは upsert / setStatus / listAll だけ', () => {
  const used = new Set(Array.from(CODE.matchAll(/store\.([A-Za-z]+)/g)).map((m) => m[1]));
  assert.ok(used.size > 0, 'store の利用箇所が1つも見つからない（検査が空振りしている）');
  for (const name of used) {
    assert.ok(
      ['upsert', 'setStatus', 'listAll'].includes(name),
      'store.' + name + ' を使っている（このチケットで使うのは upsert / setStatus / listAll だけ）',
    );
  }
  assert.ok(used.has('upsert'));
  assert.ok(used.has('setStatus'));
});

test('js/ui-form.js: import は ./model.js 以外に無く、js/dates.js を読み込まない', () => {
  const sources = Array.from(CODE.matchAll(/from\s+['"]([^'"]+)['"]/g)).map((m) => m[1]);
  for (const name of sources) {
    assert.ok(name === './model.js', name + ' を import している（このチケットは model.js のみ）');
  }
  assert.ok(!containsToken(CODE, 'dates.js'), 'js/dates.js を読み込んでいる（T-004 の担当）');
  // コメント除去が空振りしていないことの確認（除去後も本体のコードは残っている）
  assert.ok(containsToken(CODE, 'export function init'), 'コメント除去でコード本体まで消えている');
  assert.ok(!containsToken(CODE, 'T-006'), 'コメントが除去されていない');
});

test('js/ui-form.js: node --check が終了コード0（受け入れ条件6）', () => {
  const output = execFileSync(process.execPath, ['--check', MODULE_PATH], { encoding: 'utf8' });
  assert.equal(String(output).trim(), '');
});

const formCssBody = () =>
  fs.readFileSync(path.join(ROOT, 'css', 'form.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

test('css/form.css: 入力欄の font-size がすべて16px以上（iOS の自動ズーム対策）', () => {
  // 「どこかに16pxがある」では、入力欄だけを小さくする変異を見逃す。
  // input / select / textarea を含むセレクタの font-size を1件ずつ見る
  const rules = Array.from(formCssBody().matchAll(/([^{}]+)\{([^{}]*)\}/g));
  assert.ok(rules.length > 0, 'css/form.css に規則が1つも無い（検査が空振りしている）');

  let checked = 0;
  for (const rule of rules) {
    if (!/\b(?:input|select|textarea)\b/i.test(rule[1])) continue;
    for (const found of rule[2].matchAll(/font-size\s*:\s*([^;]+)/gi)) {
      const value = found[1].trim();
      const px = /^(\d+(?:\.\d+)?)px$/i.exec(value);
      const rem = /^(\d+(?:\.\d+)?)rem$/i.exec(value);
      const sizePx = px !== null ? Number(px[1]) : rem !== null ? Number(rem[1]) * 16 : NaN;
      assert.ok(Number.isFinite(sizePx), '入力欄の font-size を px / rem で書いていない: ' + value);
      assert.ok(sizePx >= 16, rule[1].trim() + ' の font-size が16px未満: ' + value);
      checked += 1;
    }
  }
  assert.ok(checked > 0, '入力欄に font-size の指定が1つも無い（iOSで自動ズームする）');
});

test('css/form.css: !important も [hidden] の定義も書いていない', () => {
  const body = formCssBody();
  assert.ok(!/!\s*important/i.test(body), 'css/form.css が !important を使っている');
  assert.ok(!/\[\s*hidden\s*[\]~^$*|=]/i.test(body), 'css/form.css が [hidden] を定義している（裁定#47）');
});

// ---------------------------------------------------------------- 画面の組み立て

const VALID_INPUT = {
  name: 'テストサービスA',
  amount: '1480',
  cycle: 'monthly',
  renewalAnchor: '2026-12-05',
};

const hintTextsOf = (api, key) =>
  fieldOf(api, key)
    .row.children.filter((child) => String(child.className).includes('hint'))
    .map((child) => child.textContent);

test('init: ctx.els.form に1つの塊として描画し、10項目すべての行を作る', () => {
  const { api, els } = setUp();
  assert.notEqual(api, null, 'init が null を返した');
  assert.equal(els.form.children.length, 1, 'form 直下に差し込む要素は1つ');
  assert.equal(els.form.children[0], api.view.wrapper);
  assert.deepEqual(Object.keys(api.view.fields), EXPECTED_FORM_KEYS);
  // 見出し / 状態行 / 10項目 / ボタン列
  assert.equal(api.view.wrapper.children.length, 13);
  assert.equal(api.view.title.textContent, '新規登録');
  assert.equal(statusTextOf(api), '');
  assert.equal(api.mode(), 'new');
  for (const key of FORM_KEYS) {
    assert.ok(api.view.wrapper.children.includes(fieldOf(api, key).row), key + ' の行が無い');
  }
});

test('init: 既にあった中身を消してから差し込む（順序を逆にすると何も表示されない）', () => {
  const base = createCtx();
  base.els.form.innerHTML = '<p>古い内容</p>';
  const api = init(base.ctx, base.doc);
  assert.equal(base.els.form.children.length, 1);
  assert.ok(!base.els.form.innerHTML.includes('古い内容'), '前の内容が残っている');
  assert.ok(base.els.form.innerHTML.includes('新規登録'), '描画した内容が innerHTML に出ていない');
  assert.notEqual(api, null);
});

test('init: 描画先や document が無いときは例外を投げずに null を返す', () => {
  const doc = createFakeDocument();
  const el = createFakeElement('section', doc);
  assert.equal(init({ els: {} }, doc), null);
  assert.equal(init({}, doc), null);
  assert.equal(init(null, doc), null);
  assert.equal(init(undefined, doc), null);
  assert.equal(init({ els: { form: el } }, null), null);
  assert.equal(init({ els: { form: el } }, {}), null);
  // app.js と同じ1引数の呼び出し（Node では document が無い）でも落ちない
  assert.equal(init({ els: { form: el } }), null);
});

test('init: 入力欄の型・iOS対策の属性・選択肢がチケットどおり', () => {
  const { api } = setUp();
  assert.equal(inputOf(api, 'name').getAttribute('type'), 'text');
  assert.equal(inputOf(api, 'amount').getAttribute('type'), 'number');
  assert.equal(inputOf(api, 'amount').getAttribute('inputmode'), 'numeric');
  assert.equal(inputOf(api, 'warnDaysOverride').getAttribute('type'), 'number');
  assert.equal(inputOf(api, 'warnDaysOverride').getAttribute('inputmode'), 'numeric');
  assert.equal(inputOf(api, 'paymentMethod').getAttribute('type'), 'text');
  assert.equal(inputOf(api, 'isTrial').getAttribute('type'), 'checkbox');
  assert.equal(inputOf(api, 'memo').tagName, 'TEXTAREA');
  assert.equal(inputOf(api, 'cycle').tagName, 'SELECT');
  for (const key of ['renewalAnchor', 'startDate', 'trialEndDate']) {
    assert.equal(inputOf(api, key).getAttribute('type'), 'date', key + ' が日付入力でない');
  }
  const textLike = ['name', 'amount', 'paymentMethod', 'memo', 'startDate', 'renewalAnchor', 'trialEndDate', 'warnDaysOverride'];
  for (const key of textLike) {
    assert.equal(inputOf(api, key).getAttribute('autocomplete'), 'off', key + ' の autocomplete');
    assert.equal(inputOf(api, key).getAttribute('autocapitalize'), 'off', key + ' の autocapitalize');
  }
  // 請求サイクルの選択肢は2つだけ（月 / 年）
  const options = inputOf(api, 'cycle').children;
  assert.equal(options.length, 2);
  assert.deepEqual(options.map((option) => option.value), ['monthly', 'yearly']);
  assert.deepEqual(options.map((option) => option.textContent), ['月額', '年額']);
});

test('init: 添え書きがチケットの指定どおり出ている', () => {
  const { api } = setUp();
  assert.deepEqual(hintTextsOf(api, 'renewalAnchor'), [
    'この日を基準に、毎月（毎年）自動で次の更新日へ進みます。直すのは解約したときだけです',
  ]);
  assert.deepEqual(hintTextsOf(api, 'trialEndDate'), [
    'トライアル中は、トライアル終了日が基準（次回更新日）になります。終了後の操作は不要です',
  ]);
  assert.deepEqual(hintTextsOf(api, 'amount'), [
    '実際に請求される額を入れてください',
    '金額はトライアル後の金額を入れてください',
  ]);
  const warnHint = hintTextsOf(api, 'warnDaysOverride').join('');
  assert.ok(warnHint.includes('月額7日前'), '既定の警告日数（月額）が書かれていない');
  assert.ok(warnHint.includes('年額30日前'), '既定の警告日数（年額）が書かれていない');
  assert.equal(
    inputOf(api, 'paymentMethod').getAttribute('placeholder'),
    'Apple / Google / カード / 口座',
  );
  for (const key of ['name', 'amount', 'cycle', 'renewalAnchor', 'trialEndDate']) {
    const label = fieldOf(api, key).row.children[0].textContent;
    assert.ok(label.includes('（必須）'), key + ' のラベルに（必須）が無い: ' + label);
  }
  for (const key of ['paymentMethod', 'memo', 'startDate', 'warnDaysOverride']) {
    const label = fieldOf(api, key).row.children[0].textContent;
    assert.ok(label.includes('（任意）'), key + ' のラベルに（任意）が無い: ' + label);
  }
  assert.equal(fieldOf(api, 'name').row.children[0].textContent, 'サービス名（必須）');
  assert.equal(fieldOf(api, 'amount').row.children[0].textContent, '金額（税込）（必須）');
  assert.equal(fieldOf(api, 'isTrial').row.children[0].textContent, 'トライアル中');
});

// ---------------------------------------------------------------- 表示切替

test('表示切替: 新規は次回更新日の欄が出て、トライアル終了日の欄と金額の案内は隠れている', () => {
  const { api } = setUp();
  assert.ok(isShown(fieldOf(api, 'renewalAnchor').row), '次回更新日の欄が出ていない');
  assert.ok(isHiddenBoth(fieldOf(api, 'trialEndDate').row), 'トライアル終了日の欄が隠れていない');
  assert.ok(isHiddenBoth(fieldOf(api, 'amount').trialNote), 'トライアル後の金額の案内が隠れていない');
});

test('表示切替: チェックONで次回更新日の欄が消え、終了日の欄と金額の案内が出る', () => {
  const { api } = setUp();
  setTrial(api, true);
  assert.ok(
    isHiddenBoth(fieldOf(api, 'renewalAnchor').row),
    'トライアル中に次回更新日の欄が出ている（hidden 属性とインライン display:none !important の両方が必要）',
  );
  assert.ok(isShown(fieldOf(api, 'trialEndDate').row), 'トライアル終了日の欄が出ていない');
  assert.ok(isShown(fieldOf(api, 'amount').trialNote), 'トライアル後の金額の案内が出ていない');
});

test('表示切替: チェックをOFFに戻すと次回更新日の欄が復帰する', () => {
  const { api } = setUp();
  setTrial(api, true);
  setTrial(api, false);
  assert.ok(isShown(fieldOf(api, 'renewalAnchor').row), 'OFFに戻しても次回更新日の欄が復帰しない');
  assert.ok(isHiddenBoth(fieldOf(api, 'trialEndDate').row), 'OFFなのに終了日の欄が出ている');
  assert.ok(isHiddenBoth(fieldOf(api, 'amount').trialNote));
  setTrial(api, true);
  assert.ok(isHiddenBoth(fieldOf(api, 'renewalAnchor').row));
  setTrial(api, false);
  assert.ok(isShown(fieldOf(api, 'renewalAnchor').row));
});

test('表示切替: 切り替えの対象は2項目だけで、他の8項目は常に出ている', () => {
  const { api } = setUp();
  const always = FORM_KEYS.filter((key) => key !== 'renewalAnchor' && key !== 'trialEndDate');
  for (const flag of [false, true, false]) {
    setTrial(api, flag);
    for (const key of always) {
      assert.ok(isShown(fieldOf(api, key).row), key + ' の欄が消えている（isTrial: ' + String(flag) + '）');
    }
  }
});

test('表示切替: リスナは種類ごとに1つだけ登録される', () => {
  const { api, doc } = setUp();
  assert.equal(inputOf(api, 'isTrial').listeners.get('change').length, 1);
  assert.equal(doc.listeners.get('subscan:edit').length, 1);
  for (const name of ['save', 'cancel', 'stop', 'resume']) {
    assert.equal(api.view.buttons[name].listeners.get('click').length, 1, name + ' の click');
  }
});

// ---------------------------------------------------------------- 保存

test('保存: 必須を埋めて保存すると1件残り、保存した件数が表示され refresh が呼ばれる', () => {
  const { api, storage, refreshCalls } = setUp();
  fillValues(api, VALID_INPUT);
  const result = api.save();

  assert.equal(result.ok, true);
  const items = storedItems(storage);
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'テストサービスA');
  assert.equal(items[0].amount, 1480);
  assert.equal(items[0].cycle, 'monthly');
  assert.equal(items[0].renewalAnchor, '2026-12-05');
  assert.equal(items[0].status, 'active');
  assert.equal(items[0].trialEndDate, null);
  assert.equal(items[0].warnDaysOverride, null);
  assert.ok(!Object.prototype.hasOwnProperty.call(items[0], 'isTrial'), 'isTrial が保存されている');
  assert.ok(typeof items[0].id === 'string' && items[0].id.length > 0, 'id が付いていない');

  assert.ok(statusTextOf(api).startsWith('保存しました'), '保存できたことが分からない: ' + statusTextOf(api));
  assert.ok(statusTextOf(api).includes('1 件'), '件数が出ていない: ' + statusTextOf(api));
  assert.equal(refreshCalls.length, 1, 'ctx.refresh() が呼ばれていない');
  assert.equal(inputOf(api, 'name').value, '');
  assert.equal(inputOf(api, 'amount').value, '');
  assert.equal(inputOf(api, 'renewalAnchor').value, '');
  assert.equal(api.mode(), 'new');
  assert.equal(api.view.title.textContent, '新規登録');
});

test('保存: 保存ボタンのクリックでも保存される', () => {
  const { api, storage } = setUp();
  fillValues(api, VALID_INPUT);
  fire(api.view.buttons.save, 'click');
  assert.equal(storedItems(storage).length, 1);
});

test('保存: 必須が空のときは1件も書かれず、どの項目が足りないか各欄に出る', () => {
  const { api, storage, refreshCalls } = setUp();
  const result = api.save();

  assert.equal(result.ok, false);
  assert.equal(storage.getItem('subscan.v1'), null, '不正な入力が保存されている');
  assert.equal(errorTextOf(api, 'name'), 'サービス名を入力してください');
  assert.equal(errorTextOf(api, 'amount'), '金額を入力してください');
  assert.equal(errorTextOf(api, 'cycle'), '請求サイクルを選んでください（月額 / 年額）');
  assert.equal(errorTextOf(api, 'renewalAnchor'), '次回更新日を入力してください');
  assert.ok(
    statusTextOf(api).startsWith('保存できませんでした'),
    '保存できなかったことが分からない: ' + statusTextOf(api),
  );
  assert.equal(refreshCalls.length, 0, '失敗したのに refresh が呼ばれている');
});

test('保存: 不正な値（長すぎる名前・範囲外の警告日数）も保存されない', () => {
  const { api, storage } = setUp();
  fillValues(api, { ...VALID_INPUT, name: 'あ'.repeat(61), warnDaysOverride: '366' });
  const result = api.save();
  assert.equal(result.ok, false);
  assert.equal(storage.getItem('subscan.v1'), null);
  assert.equal(errorTextOf(api, 'name'), 'サービス名が長すぎます（60文字まで）');
  assert.equal(errorTextOf(api, 'warnDaysOverride'), '警告日数は0〜365の半角数字で入力してください');
});

test('保存: 成功したあとに失敗すると、前のエラー表示が残らない', () => {
  const { api, storage } = setUp();
  api.save();
  assert.notEqual(errorTextOf(api, 'name'), '');
  fillValues(api, VALID_INPUT);
  api.save();
  for (const key of FORM_KEYS) assert.equal(errorTextOf(api, key), '', key + ' のエラーが残っている');
  assert.equal(storedItems(storage).length, 1);
});

test('保存: トライアルONで終了日が空のときは upsert を呼ばず、終了日の欄に出す', () => {
  const calls = [];
  const spyStore = {
    upsert(input) {
      calls.push(input);
      return { ok: true, item: input };
    },
    setStatus() {
      return { ok: true };
    },
    listAll() {
      return [];
    },
  };
  const { api } = setUp({ store: spyStore });
  fillValues(api, VALID_INPUT);
  setTrial(api, true);

  const result = api.save();
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'フォーム側の検証を通さずに upsert を呼んでいる');
  assert.equal(errorTextOf(api, 'trialEndDate'), 'トライアル終了日を入力してください');
  const shown = FORM_KEYS.map((key) => errorTextOf(api, key)).join('') + statusTextOf(api);
  assert.ok(!shown.includes('次回更新日を入力してください'), '出ていない欄のエラーを出している');
  assert.equal(errorTextOf(api, 'renewalAnchor'), '');
});

test('保存: トライアルONのときは終了日が次回更新日として保存され、隠れた欄の旧値を使わない', () => {
  const { api, storage, refreshCalls } = setUp();
  fillValues(api, { name: 'テストサービスB', amount: '980', cycle: 'yearly', renewalAnchor: '2027-06-01' });
  setTrial(api, true);
  fillValues(api, { trialEndDate: '2026-12-10' });

  const result = api.save();
  assert.equal(result.ok, true);
  const item = storedItems(storage)[0];
  assert.equal(item.renewalAnchor, '2026-12-10', '隠れている次回更新日の旧値が保存されている');
  assert.equal(item.trialEndDate, '2026-12-10');
  assert.equal(item.cycle, 'yearly');
  assert.ok(!Object.prototype.hasOwnProperty.call(item, 'isTrial'));
  assert.equal(refreshCalls.length, 1);
  assert.equal(inputOf(api, 'isTrial').checked, false);
  assert.ok(isShown(fieldOf(api, 'renewalAnchor').row));
});

test('保存: チェックをOFFに戻して保存すると trialEndDate は null になる', () => {
  const { api, storage } = setUp();
  fillValues(api, VALID_INPUT);
  setTrial(api, true);
  fillValues(api, { trialEndDate: '2026-12-10' });
  setTrial(api, false);
  fillValues(api, { renewalAnchor: '2026-12-05' });

  assert.equal(api.save().ok, true);
  const item = storedItems(storage)[0];
  assert.equal(item.trialEndDate, null);
  assert.equal(item.renewalAnchor, '2026-12-05');
});

test('保存: 容量が足りないときは空き容量の案内を出し、何も書かない', () => {
  const storage = createFakeStorage(100);
  const { api } = setUp({ storage });
  fillValues(api, VALID_INPUT);

  const result = api.save();
  assert.equal(result.ok, false);
  assert.ok(statusTextOf(api).includes(QUOTA_MESSAGE), '空き容量の案内が出ていない: ' + statusTextOf(api));
  assert.equal(storage.getItem('subscan.v1'), null);
});

test('保存: store が使えない・例外を投げるときも、落ちずに失敗を表示する', () => {
  const { api: noStore } = setUp({ store: {} });
  fillValues(noStore, VALID_INPUT);
  assert.equal(noStore.save().ok, false);
  assert.ok(statusTextOf(noStore).startsWith('保存できませんでした'));

  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const { api } = setUp({
      store: {
        upsert() {
          throw new Error('書き込みに失敗');
        },
        listAll() {
          return [];
        },
      },
    });
    fillValues(api, VALID_INPUT);
    assert.equal(api.save().ok, false);
    assert.ok(statusTextOf(api).startsWith('保存できませんでした'));
    assert.equal(logged.length, 1, '例外を黙って飲み込んでいる（裁定#44）');
  } finally {
    console.error = original;
  }
});

// ---------------------------------------------------------------- 編集モード

function saveOne(values) {
  const base = setUp();
  fillValues(base.api, values);
  assert.equal(base.api.save().ok, true);
  return { ...base, id: storedItems(base.storage)[0].id };
}

test('編集: subscan:edit を受けると値が流し込まれ、見出しと停止ボタンが出る', () => {
  const { api, doc, id } = saveOne({ ...VALID_INPUT, paymentMethod: 'カード', memo: 'ダミー' });
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));

  assert.equal(api.mode(), 'edit');
  assert.equal(api.view.title.textContent, '編集中: テストサービスA');
  assert.equal(inputOf(api, 'name').value, 'テストサービスA');
  assert.equal(inputOf(api, 'amount').value, '1480');
  assert.equal(inputOf(api, 'cycle').value, 'monthly');
  assert.equal(inputOf(api, 'renewalAnchor').value, '2026-12-05');
  assert.equal(inputOf(api, 'paymentMethod').value, 'カード');
  assert.equal(inputOf(api, 'memo').value, 'ダミー');
  assert.equal(inputOf(api, 'isTrial').checked, false);
  assert.ok(isShown(api.view.buttons.cancel), 'キャンセルが出ていない');
  assert.ok(isShown(api.view.buttons.stop), '停止が出ていない');
  assert.ok(isHiddenBoth(api.view.buttons.resume), '再開が出ている');
  assert.equal(statusTextOf(api), '');
});

test('編集: トライアル中の項目を読み込むとチェックがONになり、次回更新日の欄が出ない', () => {
  const base = setUp();
  fillValues(base.api, VALID_INPUT);
  setTrial(base.api, true);
  fillValues(base.api, { trialEndDate: '2026-12-10' });
  assert.equal(base.api.save().ok, true);
  const id = storedItems(base.storage)[0].id;

  base.doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  assert.equal(inputOf(base.api, 'isTrial').checked, true);
  assert.equal(inputOf(base.api, 'trialEndDate').value, '2026-12-10');
  assert.ok(isShown(fieldOf(base.api, 'trialEndDate').row));
  assert.ok(isHiddenBoth(fieldOf(base.api, 'renewalAnchor').row));
});

test('編集: 保存すると同じ項目が上書きされ、件数は増えない', () => {
  const { api, doc, storage, id } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  fillValues(api, { name: 'テストサービスA2', amount: '1980' });
  assert.equal(api.save().ok, true);

  const items = storedItems(storage);
  assert.equal(items.length, 1, '編集なのに新しい項目が増えている');
  assert.equal(items[0].id, id, 'id が変わっている');
  assert.equal(items[0].name, 'テストサービスA2');
  assert.equal(items[0].amount, 1980);
  assert.equal(api.mode(), 'new', '保存後に新規モードへ戻っていない');
});

test('編集: 停止中の項目を編集して保存しても active に戻らない', () => {
  const { api, doc, storage, id } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  assert.equal(api.stop().ok, true);
  assert.equal(storedItems(storage)[0].status, 'stopped');

  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  assert.ok(isShown(api.view.buttons.resume), '再開ボタンが出ていない');
  assert.ok(isHiddenBoth(api.view.buttons.stop), '停止ボタンが出ている');
  fillValues(api, { memo: '停止中のダミー' });
  assert.equal(api.save().ok, true);
  assert.equal(storedItems(storage)[0].status, 'stopped', '編集保存で停止が解除されている');
  assert.equal(storedItems(storage).length, 1);
});

test('編集: キャンセルで新規モードに戻り、入力が消える', () => {
  const { api, doc, id } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  fire(api.view.buttons.cancel, 'click');

  assert.equal(api.mode(), 'new');
  assert.equal(api.view.title.textContent, '新規登録');
  assert.equal(inputOf(api, 'name').value, '');
  assert.equal(statusTextOf(api), '');
  assert.ok(isHiddenBoth(api.view.buttons.cancel));
  assert.ok(isHiddenBoth(api.view.buttons.stop));
  assert.ok(isHiddenBoth(api.view.buttons.resume));
});

test('編集: 見つからない id のときは新規モードのままで、見つからないことを表示する', () => {
  const { api, doc } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id: 'no-such-id' } }));
  assert.equal(api.mode(), 'new');
  assert.equal(statusTextOf(api), '対象の項目が見つかりません。画面を開き直してください');
});

test('編集: detail が無いイベントでも落ちず、新規モードのまま', () => {
  const { api, doc } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit'));
  doc.dispatchEvent(new Event('subscan:edit'));
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id: '' } }));
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id: null } }));
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: 'abc' }));
  assert.equal(api.mode(), 'new');
});

test('編集: id は前後の空白を落として突き合わせる', () => {
  const { api, doc, id } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id: '  ' + id + '  ' } }));
  assert.equal(api.mode(), 'edit');
});

// ---------------------------------------------------------------- 停止 / 再開

test('停止: 編集モードで押すと stopped になり、新規モードに戻って refresh が呼ばれる', () => {
  const { api, doc, storage, id, refreshCalls } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  fire(api.view.buttons.stop, 'click');

  assert.equal(storedItems(storage)[0].status, 'stopped');
  assert.equal(api.mode(), 'new');
  assert.ok(statusTextOf(api).startsWith('停止しました'), statusTextOf(api));
  assert.ok(statusTextOf(api).includes('1 件'));
  assert.equal(refreshCalls.length, 2, '保存1回＋停止1回で refresh は2回');
});

test('再開: 停止中の項目で押すと active に戻る', () => {
  const { api, doc, storage, id } = saveOne(VALID_INPUT);
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  api.stop();
  doc.dispatchEvent(new CustomEvent('subscan:edit', { detail: { id } }));
  fire(api.view.buttons.resume, 'click');

  assert.equal(storedItems(storage)[0].status, 'active');
  assert.equal(api.mode(), 'new');
  assert.ok(statusTextOf(api).startsWith('再開しました'), statusTextOf(api));
});

test('停止 / 再開: 新規モードでは何もしない', () => {
  const { api, storage, refreshCalls } = saveOne(VALID_INPUT);
  assert.equal(api.mode(), 'new');
  assert.equal(api.stop(), null);
  assert.equal(api.resume(), null);
  assert.equal(storedItems(storage)[0].status, 'active');
  assert.equal(refreshCalls.length, 1, '何もしていないのに refresh が呼ばれている');
});

test('停止: 状態の値が想定外の項目では、どちらのボタンも出さない', () => {
  const { api } = setUp({
    store: {
      listAll() {
        return [{ id: 'id-x', name: 'テストサービスC', status: 'Active', trialEndDate: null }];
      },
      upsert(input) {
        return { ok: true, item: input };
      },
      setStatus() {
        return { ok: true };
      },
    },
  });
  api.loadForEdit('id-x');
  assert.equal(api.mode(), 'edit');
  assert.ok(isHiddenBoth(api.view.buttons.stop), '大文字小文字が違う status で停止ボタンが出ている');
  assert.ok(isHiddenBoth(api.view.buttons.resume));
  assert.ok(isShown(api.view.buttons.cancel));
});

test('停止: setStatus が失敗したときは、できなかったことを表示する', () => {
  const { api } = setUp({
    store: {
      listAll() {
        return [{ id: 'id-y', name: 'テストサービスD', status: 'active', trialEndDate: null }];
      },
      upsert(input) {
        return { ok: true, item: input };
      },
      setStatus() {
        return { ok: false, errors: [{ field: 'id', code: 'id.notFound' }] };
      },
    },
  });
  api.loadForEdit('id-y');
  const result = api.stop();
  assert.equal(result.ok, false);
  assert.ok(statusTextOf(api).startsWith('変更できませんでした'), statusTextOf(api));
  assert.ok(statusTextOf(api).includes('対象の項目が見つかりません。画面を開き直してください'));
  assert.equal(api.mode(), 'edit', '失敗したのに編集モードから抜けている');
});

// ---------------------------------------------------------------- 偽のDOM・偽ストレージ自身の検査
// （スタブが本物より緩いと、テストは通るのに何も検証していない状態になる / 裁定#48）

test('偽DOM: innerHTML への代入で children が消え、追加した子は innerHTML に現れる', () => {
  const doc = createFakeDocument();
  const parent = doc.createElement('div');
  parent.appendChild(doc.createElement('span'));
  assert.equal(parent.children.length, 1);
  parent.innerHTML = '<p>置き換え</p>';
  assert.equal(parent.children.length, 0, '代入で子要素が消えていない（本物より緩い）');
  assert.ok(parent.innerHTML.includes('置き換え'));

  const child = doc.createElement('b');
  child.textContent = '追記';
  parent.appendChild(child);
  assert.ok(parent.innerHTML.includes('追記'), '追加した子が innerHTML に出ない');
  assert.ok(parent.innerHTML.includes('置き換え'));
});

test('偽DOM: select は option に無い値を受け付けない（未設定なら先頭の option）', () => {
  const doc = createFakeDocument();
  const select = doc.createElement('select');
  for (const value of ['monthly', 'yearly']) {
    const option = doc.createElement('option');
    option.value = value;
    select.appendChild(option);
  }
  assert.equal(select.value, 'monthly', '未設定の select が先頭の option を返さない');
  select.value = 'yearly';
  assert.equal(select.value, 'yearly');
  select.value = 'weekly';
  assert.equal(select.value, '', '存在しない選択肢を受け付けている（本物より緩い）');
  select.value = 'MONTHLY';
  assert.equal(select.value, '', '大文字小文字の違いを同じ値として扱っている');
  select.value = ' monthly ';
  assert.equal(select.value, '', '空白つきの値を受け付けている');
});

test('偽DOM: number / date の入力欄は形式に合わない値を落とす', () => {
  const doc = createFakeDocument();
  const number = doc.createElement('input');
  number.setAttribute('type', 'number');
  number.value = '1480';
  assert.equal(number.value, '1480');
  number.value = '1,000';
  assert.equal(number.value, '', 'number 入力がカンマ入りを保持している（本物より緩い）');
  number.value = '';
  assert.equal(number.value, '');

  const date = doc.createElement('input');
  date.setAttribute('type', 'date');
  date.value = '2026-12-05';
  assert.equal(date.value, '2026-12-05');
  date.value = '2026/12/05';
  assert.equal(date.value, '', 'date 入力が / 区切りを保持している');
  date.value = '2026-02-30';
  assert.equal(date.value, '', 'date 入力が実在しない日付を保持している');

  const text = doc.createElement('input');
  text.setAttribute('type', 'text');
  text.value = '1,000';
  assert.equal(text.value, '1,000', 'text 入力まで落としている（本物より厳しい）');
});

test('偽DOM: checked は真偽値へ寄せ、属性名は大文字小文字を区別しない', () => {
  const doc = createFakeDocument();
  const box = doc.createElement('input');
  box.setAttribute('type', 'checkbox');
  assert.equal(box.checked, false);
  box.checked = '';
  assert.equal(box.checked, false);
  box.checked = 'on';
  assert.equal(box.checked, true);

  box.setAttribute('HIDDEN', '');
  assert.equal(box.hasAttribute('hidden'), true, '属性名の大文字小文字を区別している');
  box.removeAttribute('Hidden');
  assert.equal(box.hasAttribute('hidden'), false);
  box.setAttribute('InputMode', 'numeric');
  assert.equal(box.getAttribute('inputmode'), 'numeric');
});

test('偽DOM: style は値と優先度（important）を状態として持つ', () => {
  const doc = createFakeDocument();
  const el = doc.createElement('div');
  assert.equal(el.style.getPropertyValue('display'), '');
  el.style.setProperty('display', 'none');
  assert.equal(el.style.getPropertyPriority('display'), '', '優先度を付けていないのに important になっている');
  el.style.setProperty('DISPLAY', 'none', 'IMPORTANT');
  assert.equal(el.style.getPropertyValue('display'), 'none');
  assert.equal(el.style.getPropertyPriority('display'), 'important', '綴りの大文字小文字で取り違えている');
  el.style.removeProperty('display');
  assert.equal(el.style.getPropertyValue('display'), '');
  assert.equal(el.style.getPropertyPriority('display'), '');
  // isHiddenBoth / isShown が状態を正しく読めていることの確認
  assert.equal(isShown(el), true);
  el.setAttribute('hidden', '');
  el.style.setProperty('display', 'none', 'important');
  assert.equal(isHiddenBoth(el), true);
  assert.equal(isShown(el), false);
  // 片方だけでは「隠れている」と判定しない（裁定#52）
  const onlyAttr = doc.createElement('div');
  onlyAttr.setAttribute('hidden', '');
  assert.equal(isHiddenBoth(onlyAttr), false, 'hidden 属性だけで隠れていると判定している');
  const onlyStyle = doc.createElement('div');
  onlyStyle.style.setProperty('display', 'none', 'important');
  assert.equal(isHiddenBoth(onlyStyle), false, 'インライン指定だけで隠れていると判定している');
  const weakStyle = doc.createElement('div');
  weakStyle.setAttribute('hidden', '');
  weakStyle.style.setProperty('display', 'none');
  assert.equal(isHiddenBoth(weakStyle), false, '!important の無いインライン指定を通している');
});

test('偽DOM: リスナは種類ごとに複数持てる（1つに潰さない）', () => {
  const doc = createFakeDocument();
  const el = doc.createElement('button');
  const called = [];
  el.addEventListener('click', () => called.push('a'));
  el.addEventListener('click', () => called.push('b'));
  el.addEventListener('change', () => called.push('c'));
  fire(el, 'click');
  assert.deepEqual(called, ['a', 'b'], '同じ種類のリスナが潰されている（本物より緩い）');
  fire(el, 'change');
  assert.deepEqual(called, ['a', 'b', 'c']);
  assert.equal(el.listeners.get('click').length, 2);

  // document 側も同じ: init を2回呼べば購読は2つになる
  const first = createCtx();
  init(first.ctx, first.doc);
  init(first.ctx, first.doc);
  assert.equal(first.doc.listeners.get('subscan:edit').length, 2);
});

test('偽ストレージ: 容量上限があり、超える書き込みは例外になる', () => {
  const small = createFakeStorage(40);
  small.setItem('a', '1234567890');
  assert.equal(small.getItem('a'), '1234567890');
  assert.throws(() => small.setItem('b', '0'.repeat(60)), /quota/i, '上限を超えても書けてしまう');
  assert.equal(small.getItem('b'), null);
  assert.equal(small.length, 1);
  assert.equal(small.key(0), 'a');
  assert.equal(small.getItem('missing'), null);
  // 削除系APIは持たせない（js/store.js が呼ばないことを、無いことで示す）
  assert.equal('removeItem' in small, false);
  assert.equal('clear' in small, false);
});

test('偽の時計: 呼ぶたびに進む（固定時計は時間とともに悪化する欠陥を隠す / 裁定#50）', () => {
  const clock = createClock();
  const first = clock();
  const second = clock();
  assert.notEqual(first, second);
  assert.ok(second > first, '時計が進んでいない');
  assert.match(first, /^2026-11-24T09:00:0\d\.000Z$/);
});

test('保存の経路: 2件保存すると件数表示が増え、どちらも残る', () => {
  const { api, storage } = setUp();
  fillValues(api, VALID_INPUT);
  assert.equal(api.save().ok, true);
  assert.ok(statusTextOf(api).includes('1 件'));
  fillValues(api, { name: 'テストサービスB', amount: '500', cycle: 'yearly', renewalAnchor: '2027-01-31' });
  assert.equal(api.save().ok, true);
  assert.ok(statusTextOf(api).includes('2 件'), '件数が増えていない: ' + statusTextOf(api));

  const items = storedItems(storage);
  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((item) => item.name),
    ['テストサービスA', 'テストサービスB'],
  );
  assert.notEqual(items[0].id, items[1].id, 'id が重複している');
  // 保存のたびに updatedAt が進む（store の責務だが、経路が繋がっていることの確認）
  assert.ok(items[1].updatedAt > items[0].updatedAt);
});

// ---------------------------------------------------------------- 条件2-b-iii / 裁定#62

test('条件2-b-iii: form 要素を使わず、本文に <form も書かない（誤送信でページ遷移しない）', () => {
  const token = '<form';

  // 検出器の生存確認（空振りする検査は何も守らない / 裁定#22）
  const samples = [
    'el.innerHTML = "<form>";',
    "const markup = '<form action=./a>';",
    'const tpl = `<form class="x">`;',
  ];
  for (const sample of samples) {
    assert.ok(
      stripJsComments(sample).includes(token),
      '検出器が見逃している: ' + sample,
    );
  }
  // 線引きの確認: コメントの中だけなら検査に映らない（条件3の注記 / 裁定#63）
  assert.ok(!stripJsComments('// 旧案では <form> を使っていた\n').includes(token));
  assert.ok(!stripJsComments('/* <form> は使わない */\n').includes(token));

  // 1) コメントを外した本文に <form が無い
  assert.ok(!CODE.includes(token), 'js/ui-form.js の本文に <form がある（裁定#62）');

  // 2) 実際に作る要素にも form が無い。
  //    doc.createElement('form') はテキスト検査に映らないので、作られた要素の種類で見る
  const { api, doc } = setUp();
  assert.equal(api.view.wrapper.tagName, 'DIV', '入れ物が div でない');
  const tags = doc.created.map((el) => el.tagName);
  assert.ok(tags.length > 0, '要素が1つも作られていない（検査が空振りしている）');
  assert.ok(
    !tags.includes('FORM'),
    'form 要素を作っている（送信でページ遷移するとPWAの殻から出る / 裁定#62）',
  );

  // 3) ボタンは type="button"。submit だと、将来 form の中に置かれたときに送信される
  for (const name of ['save', 'cancel', 'stop', 'resume']) {
    const button = api.view.buttons[name];
    assert.equal(button.tagName, 'BUTTON', name + ' がボタンでない');
    assert.equal(button.getAttribute('type'), 'button', name + ' の type が button でない');
  }
  // 名前を知っているボタンだけでなく、作られたボタン全部を見る（下限で検査 / 裁定#54）
  const buttons = doc.created.filter((el) => el.tagName === 'BUTTON');
  assert.ok(buttons.length >= 4, 'ボタンが4つ未満（検査が空振りしている）');
  for (const button of buttons) {
    assert.equal(
      button.getAttribute('type'),
      'button',
      'type が button でないボタンがある: ' + button.textContent,
    );
  }
});

test('条件2-b-ii: 請求サイクルに既定値を置かない（未設定は未選択のまま / 裁定#61）', () => {
  assert.equal(toFormValues({}).cycle, '', '未設定の cycle に既定値が入っている');
  assert.equal(toFormValues({ cycle: null }).cycle, '');
  assert.equal(fromFormValues({}).cycle, '');
  assert.equal(fromFormValues({ cycle: '' }).cycle, '', 'cycle が monthly に化けている');

  const { api } = setUp();
  assert.equal(inputOf(api, 'cycle').value, '', '新規モードで選択肢が勝手に選ばれている');
  assert.equal(api.readValues().cycle, '');
  // 選択すればその値が読める（未選択の作り方が「選べない」になっていないこと）
  inputOf(api, 'cycle').value = 'yearly';
  assert.equal(api.readValues().cycle, 'yearly');
});

// ------------------------------------------------- 条件7 / 裁定#82（文言を変えない根拠の機械検査）
//
// 裁定#77 以降、trialEndDate.invalid は2つの原因を指す。
//   ① トライアル終了日が暦として存在しない日付
//   ② トライアル終了日が次回更新日（アンカー）と一致しない
// js/backup.js（JSON読み込み経路）の文言は2原因を書くが、js/ui-form.js の文言は①のままにする
// （裁定#82）。その根拠は「フォーム経路では②が構造的に成立しない」ことなので、
// 2箇所の文字列を同期させる検査ではなく、根拠そのものを検査する。
// fromFormValues の規則を変えるとこの検査が落ちる。落ちたら文言を見直すのが正しい順序であり、
// 検査を緩めてはいけない（裁定#82）。

// 「キーを置かない（未指定）」を表す印。undefined を置くこととは区別して組み立てる
const OMIT = Symbol('omit');

// 入力の4変形のうち、この3キーに該当するもの:
//   isTrial       値の形（真偽 / 非空文字列 / 空文字 / 未指定）。大文字小文字は列挙値を持たないので対象外
//   trialEndDate  値の形（文字列 / null / 未指定）＋ 空白（前後に空白つき）＋ 記号・値の形（暦として不正）
//   renewalAnchor 値の形（値あり / 空文字 / null / 未指定）
const TRIAL_FLAGS = [true, false, 'on', '', OMIT];
const TRIAL_END_DATES = ['2026-12-10', '  2026-12-10  ', '', null, OMIT, '2026-02-30'];
const RENEWAL_ANCHORS = ['2027-06-01', '', null, OMIT];

// 必須3項目は埋めておく（trialEndDate 以外のエラーで経路が変わらないようにする）
function buildTrialCase(isTrial, trialEndDate, renewalAnchor) {
  const values = { name: 'テストサービスA', amount: '1480', cycle: 'monthly' };
  if (isTrial !== OMIT) values.isTrial = isTrial;
  if (trialEndDate !== OMIT) values.trialEndDate = trialEndDate;
  if (renewalAnchor !== OMIT) values.renewalAnchor = renewalAnchor;
  return values;
}

function allTrialCases() {
  const cases = [];
  for (const isTrial of TRIAL_FLAGS) {
    for (const trialEndDate of TRIAL_END_DATES) {
      for (const renewalAnchor of RENEWAL_ANCHORS) {
        cases.push({
          isTrial,
          trialEndDate,
          renewalAnchor,
          label: JSON.stringify({
            isTrial: isTrial === OMIT ? '(未指定)' : isTrial,
            trialEndDate: trialEndDate === OMIT ? '(未指定)' : trialEndDate,
            renewalAnchor: renewalAnchor === OMIT ? '(未指定)' : renewalAnchor,
          }),
          values: buildTrialCase(isTrial, trialEndDate, renewalAnchor),
        });
      }
    }
  }
  return cases;
}

// 期待値はテスト側で独立に組む（実装の判定関数を借りない / 裁定#23）
const expectsTrialOn = (isTrial) => isTrial !== OMIT && Boolean(isTrial);
const expectsFilledEnd = (trialEndDate) =>
  trialEndDate !== OMIT && typeof trialEndDate === 'string' && trialEndDate.trim() !== '';

test('条件7: 総当たりの組み合わせが120通りそろっていて重複が無い（検査の空振り防止 / 裁定#22）', () => {
  assert.equal(TRIAL_FLAGS.length, 5, 'isTrial の変形が5通りではない');
  assert.equal(TRIAL_END_DATES.length, 6, 'trialEndDate の変形が6通りではない');
  assert.equal(RENEWAL_ANCHORS.length, 4, 'renewalAnchor の変形が4通りではない');

  const cases = allTrialCases();
  assert.equal(cases.length, 120, '組み合わせ数が120ではない');
  // 組み立てが取りこぼしていないこと。キーの有無まで含めて120通りが別物であること
  assert.equal(
    new Set(cases.map((item) => JSON.stringify(Object.entries(item.values)))).size,
    120,
    '同じ入力が重複している（変形が実際には分かれていない）',
  );
  // 4変形が実際に含まれていること（配列を1種類に縮める変異で落ちる）
  assert.ok(TRIAL_FLAGS.includes(true) && TRIAL_FLAGS.includes(false), '真偽の両方が無い');
  assert.ok(TRIAL_FLAGS.includes('on') && TRIAL_FLAGS.includes(''), '文字列の変形が無い');
  assert.ok(TRIAL_FLAGS.includes(OMIT) && TRIAL_END_DATES.includes(OMIT) && RENEWAL_ANCHORS.includes(OMIT), '未指定の変形が無い');
  assert.ok(TRIAL_END_DATES.some((v) => typeof v === 'string' && v !== v.trim()), '前後に空白つきの変形が無い');
  assert.ok(TRIAL_END_DATES.some((v) => typeof v === 'string' && v.trim() !== '' && !isRealDate(v.trim())), '暦として不正な日付の変形が無い');
  assert.ok(TRIAL_END_DATES.includes(null) && RENEWAL_ANCHORS.includes(null), 'null の変形が無い');
});

test('条件7: fromFormValues の戻り値は必ず trialEndDate が null か renewalAnchor と同値（120通り）', () => {
  const cases = allTrialCases();
  let checked = 0;
  let withEnd = 0;
  let withoutEnd = 0;

  for (const item of cases) {
    const out = fromFormValues(item.values);
    assert.ok(
      out.trialEndDate === null || out.trialEndDate === out.renewalAnchor,
      '不変条件が破れた: ' + item.label + ' → ' + JSON.stringify({ trialEndDate: out.trialEndDate, renewalAnchor: out.renewalAnchor }),
    );

    // どちらの枝に落ちるかもテスト側の期待値で固定する（null 固定で自明に通る形を許さない）
    const expectedEnd = expectsTrialOn(item.isTrial) && expectsFilledEnd(item.trialEndDate)
      ? String(item.trialEndDate).trim()
      : null;
    assert.equal(out.trialEndDate, expectedEnd, 'trialEndDate が期待と違う: ' + item.label);
    if (expectedEnd === null) {
      withoutEnd += 1;
    } else {
      withEnd += 1;
      assert.equal(out.renewalAnchor, expectedEnd, '終了日が基準になっていない: ' + item.label);
    }
    checked += 1;
  }

  assert.equal(checked, 120, '検査した組み合わせ数が120ではない（検査が空振りしている）');
  // 「終了日が常に null」で不変条件が自明に成立しているだけ、ではないこと
  assert.equal(withEnd, 24, '終了日が入る組み合わせの数が24ではない');
  assert.equal(withoutEnd, 96, '終了日が null になる組み合わせの数が96ではない');
  assert.ok(withEnd > 0 && withoutEnd > 0, '片方の枝を1件も通っていない');
});

test('条件7: validate(fromFormValues(v)) が trialEndDate.invalid を返すのは終了日が暦として不正なときだけ（120通り）', () => {
  const cases = allTrialCases();
  let checked = 0;
  let invalidCases = 0;
  let cleanCases = 0;

  for (const item of cases) {
    const out = fromFormValues(item.values);
    const hits = validate(out).errors.filter((e) => e.code === 'trialEndDate.invalid');
    const trimmedEnd = expectsFilledEnd(item.trialEndDate) ? String(item.trialEndDate).trim() : '';
    // 期待値は「トライアルONで終了日が入っていて、その終了日が暦として存在しない」とき1件だけ
    const expectsInvalid = expectsTrialOn(item.isTrial) && trimmedEnd !== '' && !isRealDate(trimmedEnd);

    assert.equal(
      hits.length,
      expectsInvalid ? 1 : 0,
      'trialEndDate.invalid の件数が期待と違う: ' + item.label + ' → ' + JSON.stringify(validate(out).errors),
    );
    if (hits.length === 1) {
      assert.equal(hits[0].field, 'trialEndDate', 'field が trialEndDate でない: ' + item.label);
      // 返った理由が②（不一致）ではないこと。暦として不正で、かつ両者は同値のまま
      assert.ok(
        !isRealDate(String(out.trialEndDate)),
        '暦として正しい日付に trialEndDate.invalid が付いた（不一致が成立している）: ' + item.label,
      );
      assert.equal(out.trialEndDate, out.renewalAnchor, '不一致のまま保存しようとしている: ' + item.label);
      invalidCases += 1;
    } else {
      cleanCases += 1;
    }
    checked += 1;
  }

  assert.equal(checked, 120, '検査した組み合わせ数が120ではない（検査が空振りしている）');
  assert.equal(invalidCases, 8, 'trialEndDate.invalid が返る組み合わせの数が8ではない');
  assert.equal(cleanCases, 112, 'エラーにならない組み合わせの数が112ではない');
  assert.ok(invalidCases > 0, '1件もエラーにならない（暦として不正な変形が効いていない）');
});

test('条件7: 不一致で trialEndDate.invalid が返る経路は model 側に実在する（上の総当たりが自明に通っていないこと）', () => {
  // 裁定#77 の②は JSON 読み込み経路では成立する。フォームが作れない形を手で組んで確かめる。
  // ここが通らないなら、上の総当たりは「model が②を見ていない」ために緑なだけになる
  const mismatched = {
    name: 'テストサービスA',
    amount: 1480,
    cycle: 'monthly',
    renewalAnchor: '2026-12-15',
    trialEndDate: '2025-01-01',
    status: 'active',
  };
  const hits = validate(mismatched).errors.filter((e) => e.code === 'trialEndDate.invalid');
  assert.equal(hits.length, 1, '不一致が validate で弾かれていない（裁定#77 が効いていない）');
  assert.equal(hits[0].field, 'trialEndDate');
  // 同じ値を一致させれば通る（②だけが原因であることの確認）
  const matched = { ...mismatched, trialEndDate: '2026-12-15' };
  assert.equal(
    validate(matched).errors.filter((e) => e.code === 'trialEndDate.invalid').length,
    0,
    '一致していても trialEndDate.invalid が返る',
  );
  // フォームに流し込んで保存し直すと、終了日側へ再アンカーされて不一致が消える（編集経路）
  const reanchored = fromFormValues(toFormValues(mismatched));
  assert.equal(reanchored.trialEndDate, '2025-01-01');
  assert.equal(reanchored.renewalAnchor, '2025-01-01', '編集経路で不一致が残っている');
  assert.equal(
    validate(reanchored).errors.filter((e) => e.code === 'trialEndDate.invalid').length,
    0,
    '編集経路を通したのに不一致が残っている',
  );
});

test('条件7: 保存済みの1件を編集経路（toFormValues → fromFormValues）に通しても不変条件が保たれる（16通り）', () => {
  const ends = ['2026-12-10', '2026-02-30', null, undefined];
  const anchors = ['2027-06-01', '2026-12-10', null, undefined];
  let checked = 0;
  let withEnd = 0;

  for (const trialEndDate of ends) {
    for (const renewalAnchor of anchors) {
      const item = { id: 'x1', name: 'テストサービスA', amount: 1480, cycle: 'monthly', status: 'stopped', renewalAnchor, trialEndDate };
      const out = fromFormValues(toFormValues(item));
      const label = JSON.stringify({ trialEndDate, renewalAnchor });
      assert.ok(
        out.trialEndDate === null || out.trialEndDate === out.renewalAnchor,
        '編集経路で不変条件が破れた: ' + label,
      );
      // 保存済みの終了日があればチェックONとして読み込まれ、終了日が基準になる
      if (trialEndDate === null || trialEndDate === undefined) {
        assert.equal(out.trialEndDate, null, label);
      } else {
        assert.equal(out.trialEndDate, trialEndDate, label);
        assert.equal(out.renewalAnchor, trialEndDate, label);
        withEnd += 1;
      }
      assert.equal(out.status, 'stopped', '編集経路で status が落ちている: ' + label);
      checked += 1;
    }
  }

  assert.equal(checked, 16, '検査した組み合わせ数が16ではない（検査が空振りしている）');
  assert.equal(withEnd, 8, '終了日が入る組み合わせの数が8ではない');
});

// js/ui-form.js の文言20種をリテラルで固定する。裁定#82 は「フォーム側の文言を変えない」と
// 決めたので、変えないことを機械検査で固定する（自分の責務として固定した契約なので完全一致でよい / 裁定#54）。
// 実装から取らずここに書く（実装の定数を変える変異で期待値も動くのを防ぐ / 裁定#23）
const EXPECTED_MESSAGES = Object.freeze({
  'name.required': 'サービス名を入力してください',
  'name.tooLong': 'サービス名が長すぎます（60文字まで）',
  'amount.required': '金額を入力してください',
  'amount.invalid': '金額は半角数字で入力してください（0〜9999999）',
  'cycle.invalid': '請求サイクルを選んでください（月額 / 年額）',
  'renewalAnchor.required': '次回更新日を入力してください',
  'renewalAnchor.invalid': '次回更新日は実在する日付を入力してください',
  'paymentMethod.tooLong': '支払い方法が長すぎます（30文字まで）',
  'memo.tooLong': 'メモが長すぎます（200文字まで）',
  'startDate.invalid': '開始日は実在する日付を入力してください',
  'trialEndDate.invalid': 'トライアル終了日は実在する日付を入力してください',
  'trialEndDate.required': 'トライアル終了日を入力してください',
  'status.invalid': '状態の値が不正です。画面を開き直してください',
  'warnDaysOverride.invalid': '警告日数は0〜365の半角数字で入力してください',
  'schema.version': 'データの形式のバージョンが合いません',
  'schema.kind': 'このデータはサブスク台帳のバックアップではありません',
  'schema.items': 'バックアップの項目一覧が壊れています',
  'storage.quota': '端末の空き容量が足りません。JSONを書き出してから不要な項目を停止してください',
  'id.notFound': '対象の項目が見つかりません。画面を開き直してください',
  'id.duplicate': '同じIDの項目が重複しています',
});

test('条件7: messageFor の20種の文言を literal で固定する（裁定#82 / フォーム側の文言は変えない）', () => {
  const codes = Object.keys(EXPECTED_MESSAGES);
  assert.equal(codes.length, 20, '文言表が20種ではない');
  assert.deepEqual([...codes].sort(), [...EXPECTED_CODES].sort(), '文言表のコードが20種と一致しない');

  for (const code of codes) {
    assert.equal(messageFor(code), EXPECTED_MESSAGES[code], code + ' の文言が変わっている');
    assert.equal(messageFor({ field: code.split('.')[0], code }), EXPECTED_MESSAGES[code], code + ' の文言が変わっている（オブジェクト渡し）');
  }

  // 条件7が名指しする1件。js/backup.js 側（2原因を書く）と取り違えていないこと
  const trialInvalid = messageFor('trialEndDate.invalid');
  assert.equal(trialInvalid, 'トライアル終了日は実在する日付を入力してください');
  // 不一致（②）の原因を書かない。トライアルONのとき次回更新日の欄は画面から消えているため、
  // そこを直せと言う表示になってしまう（裁定#82 の理由②）
  assert.ok(!trialInvalid.includes('次回更新日'), 'フォーム側の文言に次回更新日が出てきている（裁定#82）');
  assert.ok(!trialInvalid.includes('一致'), 'フォーム側の文言に不一致の原因が書かれている（裁定#82）');
});

test('条件7: 正常なトライアル項目の保存と、トライアルOFFへの切り替えが従来どおり動く（通るべきケース）', () => {
  const { api, storage, refreshCalls } = setUp();
  fillValues(api, { name: 'テストサービスA', amount: '1480', cycle: 'monthly', renewalAnchor: '2027-06-01' });
  setTrial(api, true);
  fillValues(api, { trialEndDate: '2026-12-10' });

  const saved = api.save();
  assert.equal(saved.ok, true, '正常なトライアル項目が保存できない（裁定#77 の相互検査に引っかかっている）');
  assert.deepEqual(saved.errors === undefined ? [] : saved.errors, [], 'エラーが返っている');
  assert.equal(errorTextOf(api, 'trialEndDate'), '', 'トライアル終了日の欄にエラーが残っている');
  assert.ok(statusTextOf(api).includes('保存しました'), '保存できたことが表示されていない');

  const first = storedItems(storage)[0];
  assert.equal(first.trialEndDate, '2026-12-10');
  assert.equal(first.renewalAnchor, '2026-12-10', '終了日が基準になっていない');
  assert.equal(refreshCalls.length, 1);

  // 同じ項目を編集で開き、トライアルをOFFにして次回更新日を入れ直すと従来どおり保存できる
  api.loadForEdit(first.id);
  assert.equal(inputOf(api, 'isTrial').checked, true, '終了日のある項目でチェックがONにならない');
  setTrial(api, false);
  assert.ok(isShown(fieldOf(api, 'renewalAnchor').row), '次回更新日の欄が復帰していない');
  fillValues(api, { renewalAnchor: '2027-06-01' });

  const switched = api.save();
  assert.equal(switched.ok, true, 'トライアルOFFへの切り替えが保存できない');
  const items = storedItems(storage);
  assert.equal(items.length, 1, '編集なのに件数が増えている');
  assert.equal(items[0].trialEndDate, null, 'OFFにしても終了日が残っている');
  assert.equal(items[0].renewalAnchor, '2027-06-01');
  assert.ok(statusTextOf(api).includes('保存しました'));
});
