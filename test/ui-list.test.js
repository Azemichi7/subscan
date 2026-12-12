// T-007: 一覧と警告の表示（js/ui-list.js）
//
// 検査方針:
//   - 分類・並び・表示文字列は純粋関数 buildListViewModel で検証する。todayISO は固定して渡す
//     （「今日」を実時計から取る検査にすると、日によって結果が変わるテストになる）
//   - 期待値はテスト側にリテラルで書く。実装の定数を import して比べない（裁定#23）。
//     判定そのものは js/dates.js の所有物なので、こちらは「分類の結果」を下限で突き合わせる（裁定#54）
//   - 偽のDOMを本物より緩くしない（裁定#48）。本物に寄せたのは次の5点:
//       * innerHTML への代入で children が消え、属性とインラインstyleは残る
//         （ホーム画面追加前のゲートが隠した状態を、描画で壊していないことを見るため）
//       * 属性名は大文字小文字を区別せず、style は値と優先度（important）を状態として持つ
//       * リスナは type ごとに複数持てる（1つに潰さない）
//       * createElement は毎回別のオブジェクトを返す（複数行が1つに潰れない）
//       * dispatchEvent はリスナの例外をそのまま呼び出し元へ投げる
//   - store は本物の js/store.js ＋ 容量上限のある偽ストレージで動かす。
//     「容量上限が無いスタブ」にすると、保存に失敗した状態での描画を一度も踏めない
//   - 「今日」の読み直しは進む時計（呼ばれるたびに翌日を返す）で検査する（裁定#50・#76）。
//     固定時計では「描画のたびに読み直しているか」が見えない。日付が動く影響を受けない検査
//     （分類・並び・表示文字列）だけ、todayISO をリテラルで固定して渡す
//   - 「今日」の枠（現地日付かUTC日付か）は process.env.TZ を差し替えて見る（裁定#67 と同じ方法。
//     try/finally で必ず元へ戻す）。同じ瞬間でTZによって暦日が変わる時刻を選ぶ
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildListViewModel,
  formatAmount,
  formatCycle,
  formatDays,
  init,
  toTodayISO,
} from '../js/ui-list.js';
import { createStore } from '../js/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'js', 'ui-list.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// 「コードとして書いていないか」を見る検査はコメントを外したものに対して行う（裁定#63）。
// 逆に、チケットが「本文に無いこと」と定めた禁止トークン（経過 / 過ぎ）は
// コメントも含めた全文で検査する（より厳しい側に寄せる）
const stripJsComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/[ \t]\/\/.*$/gm, '');
const CODE = stripJsComments(SOURCE);

// ---------------------------------------------------------------- 期待値（リテラル）

const TODAY = '2026-11-23';
const LABEL_TODAY = '本日更新';
const LABEL_WARN = 'まもなく更新';
const LABEL_EMPTY = 'まだ登録がありません';
const LABEL_EDIT = '編集';
// PO決定 2026-12-06（requirements 1-3-b）。「トライアルは終了した」と読める旧文言に戻さない
const LABEL_TRIAL = 'トライアル中';
const LABEL_TRIAL_OLD = 'トライアル終了';
const YEN_CODE_POINT = 165; // U+00A5（半角）。全角の U+FFE5 は 65509

const MS_PER_DAY = 86400000;

// テスト側の日付計算。js/dates.js を使わないのは、検査対象の判定で期待値を作らないため（裁定#23）
function shiftDays(iso, days) {
  const parts = iso.split('-').map(Number);
  const base = Date.UTC(parts[0], parts[1] - 1, parts[2]) + days * MS_PER_DAY;
  const moved = new Date(base);
  const yyyy = String(moved.getUTCFullYear()).padStart(4, '0');
  const mm = String(moved.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(moved.getUTCDate()).padStart(2, '0');
  return yyyy + '-' + mm + '-' + dd;
}

function makeItem(over) {
  return {
    id: 'id-1',
    name: 'ダミーサービスA',
    amount: 1000,
    cycle: 'monthly',
    renewalAnchor: TODAY,
    paymentMethod: '',
    memo: '',
    startDate: null,
    trialEndDate: null,
    status: 'active',
    warnDaysOverride: null,
    createdAt: '',
    updatedAt: '',
    ...(over === undefined ? {} : over),
  };
}

// 残り days 日で更新される有効な項目（アンカーが未来なので繰り越しは起きない）
const dueIn = (days, over) =>
  makeItem({ renewalAnchor: shiftDays(TODAY, days), ...(over === undefined ? {} : over) });

// ---------------------------------------------------------------- 偽のDOM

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
      // 本物と同じく、リスナの例外は呼び出し元へ伝わる
      for (const handler of (list === undefined ? [] : list).slice()) handler.call(this, event);
      return true;
    },
  };

  // style は値と優先度（important）を状態として持つ。インラインの display:none !important が
  // 残っているかを状態で照合する
  const declarations = new Map();
  el.style = {
    setProperty(name, value, priority) {
      const key = String(name).toLowerCase();
      const pri = priority === undefined || priority === null ? '' : String(priority).toLowerCase();
      if (String(value) === '') declarations.delete(key);
      else declarations.set(key, { value: String(value), priority: pri });
    },
    removeProperty(name) {
      const key = String(name).toLowerCase();
      const before = declarations.has(key) ? declarations.get(key).value : '';
      declarations.delete(key);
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
      // 本物と同じく、子要素は消えるが属性・インラインstyleは残る
      html = String(value);
      el.children.length = 0;
    },
  });

  return el;
}

function createFakeDocument() {
  const doc = {
    created: [],
    listeners: new Map(),
    // 本物の document と同じく 'visible' / 'hidden' を状態として持つ。
    // visibilitychange は隠れた側でも飛ぶので、どちらで飛んだかを区別できないスタブにしない（裁定#48）
    visibilityState: 'visible',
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

// 進む時計（裁定#50）。呼ばれるたびに日付が1日進む（日を跨ぐ）ので、
// 「描画のたびに読み直しているか」と「1回の描画で何回読んだか」が見える
function createClock(startISO = TODAY) {
  const calls = [];
  const fn = () => {
    const iso = shiftDays(startISO, calls.length);
    calls.push(iso);
    return iso;
  };
  return { fn, calls };
}

function createCtx(items = [], limitBytes = 1000000) {
  const doc = createFakeDocument();
  const storage = createFakeStorage(limitBytes);
  let tick = 0;
  const store = createStore(storage, () => {
    tick += 1;
    return new Date(Date.UTC(2026, 10, 23, 9, 0, tick)).toISOString();
  });
  for (const item of items) {
    const result = store.upsert(item);
    assert.equal(result.ok, true, '前提の保存に失敗した: ' + JSON.stringify(result.errors));
  }
  const els = {
    alerts: createFakeElement('section', doc),
    list: createFakeElement('section', doc),
  };
  const refreshCalls = [];
  const ctx = { store, els, refresh: () => refreshCalls.push(1) };
  return { ctx, doc, els, store, storage, refreshCalls };
}

const childrenWithClass = (el, name) =>
  el.children.filter((child) => String(child.className).split(' ').includes(name));
const firstWithClass = (el, name) => {
  const hit = childrenWithClass(el, name);
  return hit.length === 0 ? null : hit[0];
};
const rowsOf = (listEl) => listEl.children.filter((child) => child.tagName === 'LI');
const textOfClass = (rowEl, name) => {
  for (const part of rowEl.children) {
    const hit = firstWithClass(part, name);
    if (hit !== null) return hit.textContent;
  }
  return null;
};
const editButtonOf = (rowEl) => {
  const hit = rowEl.children.filter((child) => child.tagName === 'BUTTON');
  return hit.length === 0 ? null : hit[0];
};

// ---------------------------------------------------------------- buildListViewModel

test('条件2: 戻り値のキーは6つで、overdue キーは存在しない', () => {
  const model = buildListViewModel([], TODAY);
  assert.deepEqual(Object.keys(model).sort(), [
    'activeCount',
    'normal',
    'stopped',
    'stoppedCount',
    'today',
    'warn',
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(model, 'overdue'), false);
  assert.equal(model.overdue, undefined);
});

test('条件2: 停止済みは today / warn / normal に現れず stopped に入る', () => {
  const items = [
    makeItem({ id: 'a-active', renewalAnchor: TODAY }),
    makeItem({ id: 'b-stopped', status: 'stopped', renewalAnchor: '2025-04-01' }),
    makeItem({ id: 'c-stopped', status: 'stopped', renewalAnchor: '2026-01-10' }),
  ];
  const model = buildListViewModel(items, TODAY);
  const ids = (rows) => rows.map((row) => row.id);
  assert.deepEqual(ids(model.today), ['a-active']);
  assert.deepEqual(ids(model.warn), []);
  assert.deepEqual(ids(model.normal), []);
  assert.deepEqual(ids(model.stopped).sort(), ['b-stopped', 'c-stopped']);
  assert.equal(model.stoppedCount, 2);
  assert.equal(model.activeCount, 1);
  for (const group of [model.today, model.warn, model.normal]) {
    for (const row of group) assert.ok(!String(row.id).includes('stopped'), '停止済みが混ざっている');
  }
});

test('条件2: 月額は残り0日で today、1〜7日で warn、8日で normal', () => {
  const groupOf = (days) => {
    const model = buildListViewModel([dueIn(days)], TODAY);
    if (model.today.length === 1) return 'today';
    if (model.warn.length === 1) return 'warn';
    if (model.normal.length === 1) return 'normal';
    return 'missing';
  };
  assert.equal(groupOf(0), 'today');
  for (const days of [1, 2, 3, 4, 5, 6, 7]) {
    assert.equal(groupOf(days), 'warn', '残り' + days + '日が warn でない');
  }
  assert.equal(groupOf(8), 'normal');
});

test('条件2: 年額は残り30日で warn、31日で normal', () => {
  const groupOf = (days) => {
    const model = buildListViewModel([dueIn(days, { cycle: 'yearly' })], TODAY);
    if (model.today.length === 1) return 'today';
    if (model.warn.length === 1) return 'warn';
    if (model.normal.length === 1) return 'normal';
    return 'missing';
  };
  assert.equal(groupOf(30), 'warn');
  assert.equal(groupOf(31), 'normal');
  // 年額は月額の境目（8日）でも warn のまま。サイクルで違う値が使われていることの確認
  assert.equal(groupOf(8), 'warn');
});

test('条件2: 繰り越しの表示（アンカー 2026-01-15 / 月額 / 今日 2026-11-23 → 2026-12-15）', () => {
  const model = buildListViewModel([makeItem({ renewalAnchor: '2026-01-15' })], '2026-11-23');
  assert.equal(model.normal.length, 1);
  assert.equal(model.normal[0].dueLabel, '2026-12-15');
  assert.notEqual(model.normal[0].dueLabel, '2026-01-15');
});

test('条件2: 月末の繰り越し（アンカー 2026-01-31 / 月額 / 今日 2026-03-01 → 2026-03-31）', () => {
  const model = buildListViewModel([makeItem({ renewalAnchor: '2026-01-31' })], '2026-03-01');
  const rows = model.today.concat(model.warn, model.normal);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dueLabel, '2026-03-31');
});

test('条件2: 停止済みは繰り越さない（アンカーをそのまま / 残り日数は空文字）', () => {
  const model = buildListViewModel(
    [makeItem({ status: 'stopped', renewalAnchor: '2025-04-01' })],
    '2026-11-23',
  );
  assert.equal(model.stopped.length, 1);
  assert.equal(model.stopped[0].dueLabel, '2025-04-01');
  assert.equal(model.stopped[0].daysLabel, '');
});

test('条件2: 停止済みはアンカーが今日・未来でも残り日数を出さない', () => {
  // 過去のアンカーだけで検査すると、残り日数が負になって空文字に倒れるため、
  // 「停止済みは出さない」と「負の日数は出さない」のどちらが効いているか見分けられない
  const items = [
    makeItem({ id: 'stop-today', status: 'stopped', renewalAnchor: TODAY }),
    makeItem({ id: 'stop-future', status: 'stopped', renewalAnchor: shiftDays(TODAY, 5) }),
  ];
  const model = buildListViewModel(items, TODAY);
  assert.equal(model.stoppedCount, 2);
  assert.equal(model.activeCount, 0);
  assert.deepEqual(model.stopped.map((row) => row.dueLabel), [TODAY, shiftDays(TODAY, 5)]);
  for (const row of model.stopped) {
    assert.equal(row.daysLabel, '', '停止済みに残り日数が出ている: ' + row.id);
  }
});

test('条件2: トライアル中は終了日を次回更新日として warn に入る', () => {
  const item = makeItem({
    trialEndDate: shiftDays(TODAY, 3),
    renewalAnchor: shiftDays(TODAY, 365),
  });
  const model = buildListViewModel([item], TODAY);
  assert.equal(model.warn.length, 1, 'トライアル中が warn に入っていない');
  const row = model.warn[0];
  assert.equal(row.dueLabel, shiftDays(TODAY, 3));
  assert.equal(row.isTrial, true);
  assert.equal(row.trialLabel, LABEL_TRIAL);
  assert.notEqual(row.trialLabel, LABEL_TRIAL_OLD, '旧文言に戻っている（requirements 1-3-b）');
  // 印の中に日付を入れない（同じ行の次回更新日と重複するため / requirements 1-3-b）
  assert.ok(!row.trialLabel.includes(shiftDays(TODAY, 3)), '印の中に日付が入っている');
  assert.equal(row.daysLabel, 'あと3日');
  // アンカー（1年後）をそのまま出していないこと
  assert.notEqual(row.dueLabel, shiftDays(TODAY, 365));
});

test('条件2: トライアル終了日の当日は isTrial が false で today グループ', () => {
  const item = makeItem({ trialEndDate: TODAY, renewalAnchor: shiftDays(TODAY, 365) });
  const model = buildListViewModel([item], TODAY);
  assert.equal(model.today.length, 1, '当日が today グループに入っていない');
  const row = model.today[0];
  assert.equal(row.isTrial, false);
  assert.equal(row.trialLabel, '');
  assert.equal(row.dueLabel, TODAY);
  assert.equal(row.daysLabel, LABEL_TODAY);
});

test('条件2: トライアル終了日の翌日（月額）は isTrial が false で終了日の1か月後', () => {
  const end = '2026-11-22';
  const item = makeItem({ trialEndDate: end, renewalAnchor: '2027-11-23' });
  const model = buildListViewModel([item], '2026-11-23');
  const rows = model.today.concat(model.warn, model.normal);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].isTrial, false);
  assert.equal(rows[0].trialLabel, '');
  assert.equal(rows[0].dueLabel, '2026-12-22');
});

test('条件2: normal は次回更新日の近い順（3件を逆順で渡して確認）', () => {
  const items = [
    makeItem({ id: 'far', renewalAnchor: shiftDays(TODAY, 40) }),
    makeItem({ id: 'mid', renewalAnchor: shiftDays(TODAY, 20) }),
    makeItem({ id: 'near', renewalAnchor: shiftDays(TODAY, 10) }),
  ];
  const model = buildListViewModel(items, TODAY);
  assert.deepEqual(
    model.normal.map((row) => row.id),
    ['near', 'mid', 'far'],
  );
  assert.deepEqual(
    model.normal.map((row) => row.dueLabel),
    [shiftDays(TODAY, 10), shiftDays(TODAY, 20), shiftDays(TODAY, 40)],
  );
});

test('条件2: today / warn / stopped も近い順に並ぶ', () => {
  const items = [
    makeItem({ id: 'warn-7', renewalAnchor: shiftDays(TODAY, 7) }),
    makeItem({ id: 'warn-2', renewalAnchor: shiftDays(TODAY, 2) }),
    makeItem({ id: 'stop-old', status: 'stopped', renewalAnchor: '2024-01-05' }),
    makeItem({ id: 'stop-new', status: 'stopped', renewalAnchor: '2026-05-05' }),
  ];
  const model = buildListViewModel(items, TODAY);
  assert.deepEqual(
    model.warn.map((row) => row.id),
    ['warn-2', 'warn-7'],
  );
  assert.deepEqual(
    model.stopped.map((row) => row.id),
    ['stop-old', 'stop-new'],
  );
});

test('条件2: amountLabel は3桁区切り（1000 / 980 / 1234567）', () => {
  const labelOf = (amount) => {
    const model = buildListViewModel([makeItem({ amount, renewalAnchor: shiftDays(TODAY, 40) })], TODAY);
    return model.normal[0].amountLabel;
  };
  assert.equal(labelOf(1000), '¥1,000');
  assert.equal(labelOf(980), '¥980');
  assert.equal(labelOf(1234567), '¥1,234,567');
  // 通貨記号は半角のU+00A5（全角のU+FFE5に差し替える変異を落とす）
  assert.equal(labelOf(980).codePointAt(0), YEN_CODE_POINT);
});

test('条件2: cycleLabel は monthly → 月 / yearly → 年', () => {
  const labelOf = (cycle) => {
    const model = buildListViewModel(
      [makeItem({ cycle, renewalAnchor: shiftDays(TODAY, 40) })],
      TODAY,
    );
    return model.normal[0].cycleLabel;
  };
  assert.equal(labelOf('monthly'), '月');
  assert.equal(labelOf('yearly'), '年');
});

test('条件2: daysLabel は 0 → 本日更新 / 3 → あと3日', () => {
  const todayModel = buildListViewModel([dueIn(0)], TODAY);
  assert.equal(todayModel.today[0].daysLabel, LABEL_TODAY);
  const warnModel = buildListViewModel([dueIn(3)], TODAY);
  assert.equal(warnModel.warn[0].daysLabel, 'あと3日');
});

test('条件2: items が空配列なら全グループが空で件数は0', () => {
  const model = buildListViewModel([], TODAY);
  assert.deepEqual(model.today, []);
  assert.deepEqual(model.warn, []);
  assert.deepEqual(model.normal, []);
  assert.deepEqual(model.stopped, []);
  assert.equal(model.stoppedCount, 0);
  assert.equal(model.activeCount, 0);
});

test('条件2: 入力配列を破壊しない（順序・内容・要素の同一性が変わらない）', () => {
  const items = [
    makeItem({ id: 'a', renewalAnchor: '2026-01-15' }),
    makeItem({ id: 'b', status: 'stopped', renewalAnchor: '2025-04-01' }),
    makeItem({ id: 'c', renewalAnchor: shiftDays(TODAY, 3) }),
  ];
  const before = JSON.stringify(items);
  const references = items.slice();
  const model = buildListViewModel(items, TODAY);
  assert.equal(JSON.stringify(items), before, '入力配列の内容が変わった');
  assert.deepEqual(items, references);
  for (const [i, item] of items.entries()) assert.equal(item, references[i], '要素の順序が変わった');
  // 行は入力の項目オブジェクトとは別物（表示用の文字列まで作ったもの）
  for (const row of model.today.concat(model.warn, model.normal, model.stopped)) {
    assert.ok(!references.includes(row), '行が入力の項目オブジェクトそのもの');
    assert.deepEqual(Object.keys(row).sort(), [
      'amountLabel',
      'cycleLabel',
      'daysLabel',
      'dueLabel',
      'id',
      'isTrial',
      'name',
      'trialLabel',
    ]);
  }
});

test('buildListViewModel: id / name はそのまま通す', () => {
  const model = buildListViewModel(
    [makeItem({ id: 'id-あ 1', name: '  空白つき  ', renewalAnchor: shiftDays(TODAY, 40) })],
    TODAY,
  );
  assert.equal(model.normal[0].id, 'id-あ 1');
  assert.equal(model.normal[0].name, '  空白つき  ');
});

test('buildListViewModel: 列挙値は区別する（Active / Monthly を既知の値へ寄せない）', () => {
  const model = buildListViewModel(
    [
      makeItem({ id: 'bad-status', status: 'Active' }),
      makeItem({ id: 'bad-status2', status: 'STOPPED' }),
      makeItem({ id: 'bad-cycle', cycle: 'Monthly', renewalAnchor: shiftDays(TODAY, 40) }),
    ],
    TODAY,
  );
  const shown = model.today.concat(model.warn, model.normal, model.stopped).map((row) => row.id);
  assert.ok(!shown.includes('bad-status'), "status:'Active' を active として扱っている");
  assert.ok(!shown.includes('bad-status2'), "status:'STOPPED' を stopped として扱っている");
  assert.equal(model.stoppedCount, 0);
  assert.equal(model.activeCount, 1);
  // cycle が不正な有効項目は normal に残るが、サイクル表示は空文字（勝手に月額にしない）
  assert.deepEqual(model.normal.map((row) => row.id), ['bad-cycle']);
  assert.equal(model.normal[0].cycleLabel, '');
});

test('buildListViewModel: 壊れた入力でも例外を投げず、1件で画面全体を落とさない（裁定#60）', () => {
  const items = [null, undefined, 'x', 42, [], { status: 'active' }, makeItem({ id: 'ok' })];
  const model = buildListViewModel(items, TODAY);
  assert.equal(model.today.length + model.warn.length + model.normal.length, 2);
  assert.ok(model.normal.concat(model.today, model.warn).some((row) => row.id === 'ok'));
  // 日付が無い項目は表示を空文字に倒す（null をそのまま文字にしない）
  const broken = model.normal.concat(model.today, model.warn).find((row) => row.id === undefined);
  assert.notEqual(broken, undefined);
  assert.equal(broken.dueLabel, '');
  assert.equal(broken.daysLabel, '');
  assert.equal(broken.amountLabel, '');
  assert.equal(broken.cycleLabel, '');
  assert.equal(broken.isTrial, false);
  // 配列以外・todayISO 不正でも落ちない
  assert.equal(buildListViewModel(null, TODAY).activeCount, 0);
  assert.equal(buildListViewModel('abc', TODAY).stoppedCount, 0);
  const noToday = buildListViewModel([makeItem({})], 'きょう');
  assert.equal(noToday.activeCount, 1);
  assert.equal(noToday.normal[0].dueLabel, '');
});

test('buildListViewModel: 同じ項目が複数件あっても1件に潰れない', () => {
  const items = [
    makeItem({ id: 'same-1', name: '同名', renewalAnchor: shiftDays(TODAY, 3) }),
    makeItem({ id: 'same-2', name: '同名', renewalAnchor: shiftDays(TODAY, 3) }),
    makeItem({ id: 'same-3', name: '同名', renewalAnchor: shiftDays(TODAY, 3) }),
  ];
  const model = buildListViewModel(items, TODAY);
  assert.equal(model.warn.length, 3);
  assert.deepEqual(model.warn.map((row) => row.id), ['same-1', 'same-2', 'same-3']);
  assert.notEqual(model.warn[0], model.warn[1]);
});

test('buildListViewModel: 警告日数の個別上書きが効く（しきい値を自前で持っていない）', () => {
  const base = dueIn(10);
  assert.equal(buildListViewModel([base], TODAY).normal.length, 1);
  const overridden = dueIn(10, { warnDaysOverride: 14 });
  assert.equal(buildListViewModel([overridden], TODAY).warn.length, 1);
});

// ---------------------------------------------------------------- 表示用の整形

test('formatAmount / formatCycle / formatDays: 値の形ごとの結果を固定する', () => {
  assert.equal(formatAmount(0), '¥0');
  assert.equal(formatAmount(999), '¥999');
  assert.equal(formatAmount(1000), '¥1,000');
  assert.equal(formatAmount(9999999), '¥9,999,999');
  for (const bad of [null, undefined, '1000', 1000.5, NaN, Infinity, {}]) {
    assert.equal(formatAmount(bad), '', '不正な金額が空文字になっていない: ' + String(bad));
  }
  assert.equal(formatCycle('monthly'), '月');
  assert.equal(formatCycle('yearly'), '年');
  for (const bad of ['Monthly', 'monthly ', '', null, undefined, 'toString', 'constructor']) {
    assert.equal(formatCycle(bad), '', '不正なサイクルが空文字になっていない: ' + String(bad));
  }
  assert.equal(formatDays(0), LABEL_TODAY);
  assert.equal(formatDays(1), 'あと1日');
  assert.equal(formatDays(3), 'あと3日');
  assert.equal(formatDays(365), 'あと365日');
  for (const bad of [null, undefined, -1, -600, 1.5, NaN, '3']) {
    assert.equal(formatDays(bad), '', '日数の表示が空文字になっていない: ' + String(bad));
  }
});

test('toTodayISO: ローカル日付を YYYY-MM-DD に整形する（UTCへ寄せない）', () => {
  const date = new Date(2026, 10, 23, 0, 30, 0);
  assert.equal(toTodayISO(date), '2026-11-23');
  assert.equal(toTodayISO(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05');
  assert.equal(toTodayISO(new Date(NaN)), '');
  assert.equal(toTodayISO(null), '');
  assert.equal(toTodayISO({}), '');
});

// ---------------------------------------------------------------- 描画

test('init: 要素が無ければ null を返し、例外を投げない', () => {
  const base = createCtx();
  assert.equal(init({ els: { list: base.els.list } }, base.doc), null);
  assert.equal(init({ els: { alerts: base.els.alerts } }, base.doc), null);
  assert.equal(init({}, base.doc), null);
  assert.equal(init(null, base.doc), null);
  assert.equal(init(base.ctx, null), null);
  assert.equal(init(base.ctx, {}), null);
});

test('init: 本日更新を最上部、その次に事前警告（該当0件の枠は出さない）', () => {
  const base = createCtx([
    makeItem({ id: 'warn-3', name: '警告のやつ', renewalAnchor: shiftDays(TODAY, 3) }),
    makeItem({ id: 'today-0', name: '本日のやつ', renewalAnchor: TODAY }),
    makeItem({ id: 'normal-40', name: '普通のやつ', renewalAnchor: shiftDays(TODAY, 40) }),
  ]);
  const api = init(base.ctx, base.doc, () => TODAY);
  assert.notEqual(api, null);

  const groups = base.els.alerts.children;
  assert.equal(groups.length, 2, '警告枠の数が2ではない');
  assert.ok(String(groups[0].className).includes('alert-today'), '本日更新が最上部にない');
  assert.ok(String(groups[1].className).includes('alert-warn'));
  assert.equal(firstWithClass(groups[0], 'group-title').textContent, LABEL_TODAY);
  assert.equal(firstWithClass(groups[1], 'group-title').textContent, LABEL_WARN);
  assert.equal(rowsOf(firstWithClass(groups[0], 'rows')).length, 1);
  assert.equal(rowsOf(firstWithClass(groups[1], 'rows')).length, 1);

  const todayRow = rowsOf(firstWithClass(groups[0], 'rows'))[0];
  assert.equal(textOfClass(todayRow, 'row-name'), '本日のやつ');
  assert.equal(textOfClass(todayRow, 'row-days'), LABEL_TODAY);
  assert.equal(textOfClass(todayRow, 'row-amount'), '¥1,000');
  assert.equal(textOfClass(todayRow, 'row-cycle'), '月');
  assert.equal(textOfClass(todayRow, 'row-due'), TODAY);

  // 普通のやつは #list 側だけに出る
  const listRows = rowsOf(firstWithClass(base.els.list, 'list-rows'));
  assert.equal(listRows.length, 1);
  assert.equal(textOfClass(listRows[0], 'row-name'), '普通のやつ');
});

test('init: 該当0件のときは警告の枠そのものを作らない', () => {
  const base = createCtx([makeItem({ id: 'normal', renewalAnchor: shiftDays(TODAY, 40) })]);
  init(base.ctx, base.doc, () => TODAY);
  assert.equal(base.els.alerts.children.length, 0, '0件なのに警告枠が出ている');
  assert.equal(base.els.alerts.innerHTML, '');
});

test('init: 停止済みは details に折りたたみ、件数を見出しに出す', () => {
  const base = createCtx([
    makeItem({ id: 'normal', renewalAnchor: shiftDays(TODAY, 40) }),
    makeItem({ id: 'stop-1', renewalAnchor: '2025-04-01' }),
    makeItem({ id: 'stop-2', renewalAnchor: '2025-06-01' }),
  ]);
  assert.equal(base.store.setStatus('stop-1', 'stopped').ok, true);
  assert.equal(base.store.setStatus('stop-2', 'stopped').ok, true);

  init(base.ctx, base.doc, () => TODAY);
  const details = firstWithClass(base.els.list, 'stopped');
  assert.notEqual(details, null, '停止済みの details が無い');
  assert.equal(details.tagName, 'DETAILS');
  const summary = firstWithClass(details, 'stopped-title');
  assert.equal(summary.tagName, 'SUMMARY');
  assert.equal(summary.textContent, '停止済み（2件）');
  const stoppedRows = rowsOf(firstWithClass(details, 'rows'));
  assert.equal(stoppedRows.length, 2);
  assert.equal(textOfClass(stoppedRows[0], 'row-due'), '2025-04-01');
  assert.equal(textOfClass(stoppedRows[0], 'row-days'), null, '停止済みに残り日数が出ている');
  // 停止済みは通常の一覧には出ない
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1);
});

test('init: 停止済みが0件なら details を出さない', () => {
  const base = createCtx([makeItem({ id: 'normal', renewalAnchor: shiftDays(TODAY, 40) })]);
  init(base.ctx, base.doc, () => TODAY);
  assert.equal(firstWithClass(base.els.list, 'stopped'), null, '0件の停止済み枠が出ている');
});

test('init: 1件も登録が無いときは まだ登録がありません を出す', () => {
  const base = createCtx([]);
  init(base.ctx, base.doc, () => TODAY);
  const empty = firstWithClass(base.els.list, 'list-empty');
  assert.notEqual(empty, null);
  assert.equal(empty.textContent, LABEL_EMPTY);
  assert.equal(base.els.alerts.children.length, 0);
  assert.equal(firstWithClass(base.els.list, 'list-rows'), null);
});

test('init: 停止済みだけが残っている状態を「登録なし」と言わない', () => {
  const base = createCtx([makeItem({ id: 'stop-1', renewalAnchor: '2025-04-01' })]);
  assert.equal(base.store.setStatus('stop-1', 'stopped').ok, true);
  init(base.ctx, base.doc, () => TODAY);
  assert.equal(firstWithClass(base.els.list, 'list-empty'), null, '停止済みがあるのに登録なしと出ている');
  assert.notEqual(firstWithClass(base.els.list, 'stopped'), null);
});

test('init: トライアル中の行に印を出し、トライアルが終わったら出さない', () => {
  const base = createCtx([
    makeItem({
      id: 'trial',
      name: 'トライアル中のやつ',
      trialEndDate: shiftDays(TODAY, 3),
      renewalAnchor: shiftDays(TODAY, 3),
    }),
  ]);
  init(base.ctx, base.doc, () => TODAY);
  const warnGroup = firstWithClass(base.els.alerts, 'alert-warn');
  assert.notEqual(warnGroup, null);
  const row = rowsOf(firstWithClass(warnGroup, 'rows'))[0];
  assert.equal(textOfClass(row, 'row-trial'), LABEL_TRIAL);
  assert.notEqual(textOfClass(row, 'row-trial'), LABEL_TRIAL_OLD, '旧文言に戻っている（requirements 1-3-b）');
  assert.equal(textOfClass(row, 'row-due'), shiftDays(TODAY, 3));

  // 終了日当日は印を出さない
  const after = createCtx([
    makeItem({ id: 'trial', trialEndDate: TODAY, renewalAnchor: TODAY }),
  ]);
  init(after.ctx, after.doc, () => TODAY);
  const todayGroup = firstWithClass(after.els.alerts, 'alert-today');
  const afterRow = rowsOf(firstWithClass(todayGroup, 'rows'))[0];
  assert.equal(textOfClass(afterRow, 'row-trial'), null, 'トライアルが終わった後も印が出ている');
});

test('init: 既にあった中身を消してから差し込む', () => {
  const base = createCtx([makeItem({ id: 'normal', renewalAnchor: shiftDays(TODAY, 40) })]);
  base.els.alerts.innerHTML = '<p>古い警告</p>';
  base.els.list.innerHTML = '<p>古い一覧</p>';
  init(base.ctx, base.doc, () => TODAY);
  assert.ok(!base.els.list.innerHTML.includes('古い一覧'), '古い中身が残っている');
  assert.ok(!base.els.alerts.innerHTML.includes('古い警告'), '古い中身が残っている');
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1);
});

test('init: ゲートが隠した状態（hidden 属性とインラインの display）を壊さない', () => {
  const base = createCtx([makeItem({ id: 'normal', renewalAnchor: shiftDays(TODAY, 40) })]);
  for (const el of [base.els.alerts, base.els.list]) {
    el.setAttribute('hidden', '');
    el.style.setProperty('display', 'none', 'important');
  }
  init(base.ctx, base.doc, () => TODAY);
  for (const el of [base.els.alerts, base.els.list]) {
    assert.equal(el.hasAttribute('hidden'), true, 'hidden 属性を外している（裁定#52 の隠しを壊す）');
    assert.equal(el.style.getPropertyValue('display'), 'none', 'インラインの display を消している');
    assert.equal(el.style.getPropertyPriority('display'), 'important');
  }
});

test('init: 自分では要素を隠さない（hidden を付けるのはゲートの責務 / 裁定#47・#52）', () => {
  const base = createCtx([
    makeItem({ id: 'today-0', renewalAnchor: TODAY }),
    makeItem({ id: 'stop-1', renewalAnchor: '2025-04-01' }),
  ]);
  assert.equal(base.store.setStatus('stop-1', 'stopped').ok, true);
  init(base.ctx, base.doc, () => TODAY);
  const walk = (el) => {
    assert.equal(el.hasAttribute('hidden'), false, '自分で hidden を付けている: ' + el.className);
    assert.equal(el.style.getPropertyValue('display'), '', '自分で display を指定している');
    for (const child of el.children) walk(child);
  };
  for (const el of [base.els.alerts, base.els.list]) for (const child of el.children) walk(child);
});

// ---------------------------------------------------------------- イベント

test('init: 編集ボタンで subscan:edit を document に発火する（detail.id つき）', () => {
  const base = createCtx([makeItem({ id: 'target-id', renewalAnchor: shiftDays(TODAY, 40) })]);
  const received = [];
  base.doc.addEventListener('subscan:edit', (event) => received.push(event.detail));
  init(base.ctx, base.doc, () => TODAY);

  const row = rowsOf(firstWithClass(base.els.list, 'list-rows'))[0];
  const button = editButtonOf(row);
  assert.notEqual(button, null, '編集ボタンが無い');
  assert.equal(button.textContent, LABEL_EDIT);
  assert.equal(button.getAttribute('type'), 'button', 'type=button を指定していない');

  button.dispatchEvent({ type: 'click' });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { id: 'target-id' });

  // 2回押せば2回発火する（1回に潰れない）
  button.dispatchEvent({ type: 'click' });
  assert.equal(received.length, 2);
});

test('init: 行ごとに別の id を発火する（複数行が1つに潰れない）', () => {
  const base = createCtx([
    makeItem({ id: 'id-a', renewalAnchor: shiftDays(TODAY, 40) }),
    makeItem({ id: 'id-b', renewalAnchor: shiftDays(TODAY, 41) }),
    makeItem({ id: 'id-c', renewalAnchor: TODAY }),
  ]);
  const received = [];
  base.doc.addEventListener('subscan:edit', (event) => received.push(event.detail.id));
  init(base.ctx, base.doc, () => TODAY);

  for (const row of rowsOf(firstWithClass(base.els.list, 'list-rows'))) {
    editButtonOf(row).dispatchEvent({ type: 'click' });
  }
  const todayGroup = firstWithClass(base.els.alerts, 'alert-today');
  for (const row of rowsOf(firstWithClass(todayGroup, 'rows'))) {
    editButtonOf(row).dispatchEvent({ type: 'click' });
  }
  assert.deepEqual(received, ['id-a', 'id-b', 'id-c']);
});

test('init: subscan:changed で再描画する（保存した内容が一覧に出る）', () => {
  const base = createCtx([makeItem({ id: 'first', name: '最初', renewalAnchor: shiftDays(TODAY, 40) })]);
  init(base.ctx, base.doc, () => TODAY);
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1);

  assert.equal(
    base.store.upsert(makeItem({ id: 'second', name: '二番目', renewalAnchor: shiftDays(TODAY, 41) }))
      .ok,
    true,
  );
  base.doc.dispatchEvent({ type: 'subscan:changed' });

  const names = rowsOf(firstWithClass(base.els.list, 'list-rows')).map((row) =>
    textOfClass(row, 'row-name'),
  );
  assert.deepEqual(names, ['最初', '二番目']);

  // 停止すると一覧から消えて停止済みへ移る（requirements 1-5）
  assert.equal(base.store.setStatus('first', 'stopped').ok, true);
  base.doc.dispatchEvent({ type: 'subscan:changed' });
  assert.deepEqual(
    rowsOf(firstWithClass(base.els.list, 'list-rows')).map((row) => textOfClass(row, 'row-name')),
    ['二番目'],
  );
  assert.equal(firstWithClass(firstWithClass(base.els.list, 'stopped'), 'stopped-title').textContent, '停止済み（1件）');
});

test('init: 再描画のあとでも編集ボタンが新しい行の id を発火する', () => {
  const base = createCtx([makeItem({ id: 'old', renewalAnchor: shiftDays(TODAY, 40) })]);
  const received = [];
  base.doc.addEventListener('subscan:edit', (event) => received.push(event.detail.id));
  init(base.ctx, base.doc, () => TODAY);
  assert.equal(base.store.upsert(makeItem({ id: 'new', renewalAnchor: shiftDays(TODAY, 1) })).ok, true);
  base.doc.dispatchEvent({ type: 'subscan:changed' });

  const warnGroup = firstWithClass(base.els.alerts, 'alert-warn');
  editButtonOf(rowsOf(firstWithClass(warnGroup, 'rows'))[0]).dispatchEvent({ type: 'click' });
  assert.deepEqual(received, ['new']);
});

// ---------------------------------------------------------------- 条件6（今日の枠と読み直し）
//
// 旧テスト『init: 今日の日付は1回だけ取得する（進む時計でも描画結果が変わらない）』は、
// 裁定#76（描画のたびに読み直す）と正面から矛盾するため削除し、ここの4本に置き換えた。
// 1回しか読まない実装に戻したら、下の『描画のたびに読み直す』が落ちる

test('条件6: toTodayISO は現地日付の枠で返す（同じ瞬間でもTZで暦日が変わる）', () => {
  // 日本時間では翌日になっている瞬間を選ぶ。UTCの暦日に退化すると下の2本のどちらかが落ちる
  const instant = '2026-12-06T17:30:00.000Z';
  const original = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Tokyo';
    assert.equal(
      toTodayISO(new Date(instant)),
      '2026-12-07',
      'UTCの暦日になっている（日本時間の 00:00〜09:00 が前日になる）',
    );
    process.env.TZ = 'UTC';
    assert.equal(toTodayISO(new Date(instant)), '2026-12-06', 'TZ の差し替えが効いていない');
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
  // 出力の形は 'YYYY-MM-DD' の10文字（T-009 の書き出しと同じ文字列を返す前提）
  assert.match(toTodayISO(new Date(2026, 0, 5, 23, 59, 59)), /^\d{4}-\d{2}-\d{2}$/);
});

test('条件6: 既定の取得経路（todayFn を渡さない init）も現地日付の枠で読む', () => {
  // 本番（js/app.js）は init(ctx) の1引数で呼ぶので、実際に動くのは既定の取得経路。
  // 既定経路は実時計を読むため瞬間を選べないので、かわりに
  // 「どの瞬間でも現地の暦日が必ず食い違う2つの地域」で読み比べる。
  // UTC+14（Pacific/Kiritimati）と UTC-11（Pacific/Midway）はどちらも夏時間を持たず、
  // 現地時刻が常に25時間離れている。25時間の差は1つの暦日（24時間）に収まらないので、
  // 同じ瞬間の現地暦日は常に異なる。UTCの暦日へ退化すると両者が一致して、この検査が落ちる
  const original = process.env.TZ;
  const readDefault = () => {
    const base = createCtx([makeItem({ id: 'z', renewalAnchor: shiftDays(TODAY, 40) })]);
    // 第3引数を渡さない = app.js と同じ経路
    const api = init(base.ctx, base.doc);
    assert.notEqual(api, null);
    return api.todayISO();
  };
  let ahead = '';
  let behind = '';
  try {
    process.env.TZ = 'Pacific/Kiritimati';
    ahead = readDefault();
    process.env.TZ = 'Pacific/Midway';
    behind = readDefault();
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
  assert.match(ahead, /^\d{4}-\d{2}-\d{2}$/, '既定経路が YYYY-MM-DD を返していない');
  assert.match(behind, /^\d{4}-\d{2}-\d{2}$/, '既定経路が YYYY-MM-DD を返していない');
  assert.notEqual(
    ahead,
    behind,
    '既定経路がUTCの暦日になっている（現地時刻が25時間離れた2地域で同じ暦日を返した）: ' + ahead,
  );
  // 進んでいる地域のほうが後の暦日になる（YYYY-MM-DD は辞書順が日付順）
  assert.ok(ahead > behind, '現地枠の向きが逆になっている: ' + ahead + ' / ' + behind);
});

test('条件6: 今日は描画のたびに読み直す（進む時計で分類が変わる）', () => {
  const base = createCtx([makeItem({ id: 'tomorrow', renewalAnchor: shiftDays(TODAY, 1) })]);
  const clock = createClock(TODAY);
  const api = init(base.ctx, base.doc, clock.fn);
  assert.equal(clock.calls.length, 1, '初回の描画で今日を読んでいない（または2回以上読んでいる）');
  assert.equal(api.todayISO(), TODAY);
  assert.deepEqual(api.model().warn.map((row) => row.id), ['tomorrow'], '1日後が warn に入っていない');
  assert.equal(api.model().today.length, 0);

  // 日を跨いだ時計で再描画すると、新しい今日で分類し直される
  base.doc.dispatchEvent({ type: 'subscan:changed' });
  assert.equal(clock.calls.length, 2, '再描画で今日を読み直していない（1描画あたり1回読む）');
  assert.equal(api.todayISO(), shiftDays(TODAY, 1));
  assert.deepEqual(
    api.model().today.map((row) => row.id),
    ['tomorrow'],
    '読み直しが効いていない（前日の基準のまま分類している）',
  );
  assert.equal(api.model().warn.length, 0);
  const todayGroup = firstWithClass(base.els.alerts, 'alert-today');
  assert.notEqual(todayGroup, null, '本日更新の枠へ移っていない');
  assert.equal(firstWithClass(base.els.alerts, 'alert-warn'), null, 'まもなく更新の枠が残っている');
  // 残り日数の表示も新しい今日で作り直される
  assert.equal(
    textOfClass(rowsOf(firstWithClass(todayGroup, 'rows'))[0], 'row-days'),
    LABEL_TODAY,
    '残り日数が前日の基準のまま',
  );

  // もう一度跨ぐと、今日より前になった行はどの枠にも残らない（繰り越しで未来へ移る）
  base.doc.dispatchEvent({ type: 'subscan:changed' });
  assert.equal(clock.calls.length, 3);
  assert.equal(api.todayISO(), shiftDays(TODAY, 2));
  assert.equal(api.model().today.length, 0, '過去になった行が本日更新に残っている');
  assert.deepEqual(api.model().normal.map((row) => row.id), ['tomorrow']);
  // 月の加算は日数の加算ではないのでリテラルで書く（アンカー 2026-11-24 の1か月後）
  assert.equal(api.model().normal[0].dueLabel, '2026-12-24', '繰り越し後の更新日になっていない');
});

test('条件6: visibilitychange の可視復帰で再描画する（リスナはちょうど1つ）', () => {
  const base = createCtx([makeItem({ id: 'tomorrow', renewalAnchor: shiftDays(TODAY, 1) })]);
  const clock = createClock(TODAY);
  const api = init(base.ctx, base.doc, clock.fn);

  const registered = base.doc.listeners.get('visibilitychange');
  assert.notEqual(registered, undefined, 'visibilitychange を購読していない');
  assert.equal(registered.length, 1, 'visibilitychange のリスナがちょうど1つではない（未登録 / 二重登録）');

  // 上の「ちょうど1つ」が意味を持つ前提: 偽 doc は複数登録を1つに潰さない（裁定#48）
  base.doc.addEventListener('visibilitychange', () => {});
  base.doc.addEventListener('visibilitychange', () => {});
  assert.equal(
    base.doc.listeners.get('visibilitychange').length,
    3,
    '偽 doc が複数のリスナを1つに潰している（リスナ数の検査が空振りする）',
  );

  // 隠れた側では描き直さない（visibilitychange は隠れたときにも飛ぶ）
  base.doc.visibilityState = 'hidden';
  base.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(clock.calls.length, 1, '隠れたときにも描き直している');
  assert.equal(api.todayISO(), TODAY);
  assert.notEqual(firstWithClass(base.els.alerts, 'alert-warn'), null);

  // 可視に戻ると、進んだ時計の新しい値で描き直す
  base.doc.visibilityState = 'visible';
  base.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(clock.calls.length, 2, '可視に戻ったときに描き直していない');
  assert.equal(api.todayISO(), shiftDays(TODAY, 1));
  assert.deepEqual(api.model().today.map((row) => row.id), ['tomorrow']);
  assert.notEqual(firstWithClass(base.els.alerts, 'alert-today'), null, '本日更新の枠へ移っていない');
  assert.equal(firstWithClass(base.els.alerts, 'alert-warn'), null);

  // 値の形: visibilityState を持たない doc では描き直す側へ倒す
  // （描き直しが1回余るだけで害は無いが、飛ばすと日付の更新を落とす）
  delete base.doc.visibilityState;
  base.doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(clock.calls.length, 3, '可視かどうかが分からないときに描き直していない');
  assert.equal(api.todayISO(), shiftDays(TODAY, 2));
});

test('条件6: 時計が日付以外を返しても throw せず、行は消えない（値の形）', () => {
  const base = createCtx([makeItem({ id: 'x', renewalAnchor: shiftDays(TODAY, 40) })]);
  let api = null;
  assert.doesNotThrow(() => {
    api = init(base.ctx, base.doc, () => undefined);
  });
  assert.notEqual(api, null);
  // 純粋関数へ渡すのは必ず文字列（日付でない値も文字列へ寄せてから渡す）
  assert.equal(typeof api.todayISO(), 'string', '今日を文字列へ寄せずに純粋関数へ渡している');
  // 分類はできないが、1件の壊れた値で画面全体を落とさない（裁定#60）
  assert.equal(api.model().activeCount, 1);
  assert.equal(api.model().today.length, 0);
  assert.equal(api.model().warn.length, 0);
  assert.deepEqual(api.model().normal.map((row) => row.id), ['x']);
  assert.equal(api.model().normal[0].dueLabel, '');
  assert.equal(api.model().normal[0].daysLabel, '');
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1, '行が消えている');

  // 型違い: 差し替え口に関数以外を渡しても throw せず、既定の今日（現地日付）へ落ちる。
  // 既定の今日は実時計なので、値ではなく形で見る（期待値を実装の定数から取らない / 裁定#23）
  const fallbackCtx = createCtx([makeItem({ id: 'y', renewalAnchor: shiftDays(TODAY, 40) })]);
  let fallback = null;
  assert.doesNotThrow(() => {
    fallback = init(fallbackCtx.ctx, fallbackCtx.doc, null);
  });
  assert.notEqual(fallback, null);
  assert.match(fallback.todayISO(), /^\d{4}-\d{2}-\d{2}$/, '既定の今日へ落ちていない');
  assert.equal(fallback.model().activeCount, 1);
});

test('条件6: addEventListener が無い doc でも throw せず、初回の描画は行われる（裁定#44）', () => {
  const base = createCtx([makeItem({ id: 'only', renewalAnchor: shiftDays(TODAY, 40) })]);
  const bareDoc = { createElement: (tag) => createFakeElement(tag, null) };
  const clock = createClock(TODAY);
  let api = null;
  assert.doesNotThrow(() => {
    api = init(base.ctx, bareDoc, clock.fn);
  });
  assert.notEqual(api, null, 'addEventListener が無いだけで null を返している');
  assert.equal(clock.calls.length, 1, '初回の描画が行われていない');
  assert.deepEqual(api.model().normal.map((row) => row.id), ['only']);
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1, '一覧に行が描かれていない');
  // 購読できない環境でも、呼び出し側から描き直せる（そのときも今日を読み直す）
  assert.notEqual(api.render(), null);
  assert.equal(clock.calls.length, 2, '明示的な再描画で今日を読み直していない');
  assert.equal(api.todayISO(), shiftDays(TODAY, 1));
});

test('init: listeners は type ごとに積まれる（他モジュールの購読を奪わない）', () => {
  const base = createCtx([]);
  const seen = [];
  base.doc.addEventListener('subscan:changed', () => seen.push('before'));
  init(base.ctx, base.doc, () => TODAY);
  base.doc.addEventListener('subscan:changed', () => seen.push('after'));
  base.doc.dispatchEvent({ type: 'subscan:changed' });
  assert.deepEqual(seen, ['before', 'after']);
  assert.equal(base.doc.listeners.get('subscan:changed').length, 3);
});

test('init: 発火先が例外を投げても沈黙させず、画面は壊さない（裁定#44）', () => {
  const base = createCtx([makeItem({ id: 'target', renewalAnchor: shiftDays(TODAY, 40) })]);
  base.doc.addEventListener('subscan:edit', () => {
    throw new Error('受け側の失敗');
  });
  const api = init(base.ctx, base.doc, () => TODAY);
  const button = editButtonOf(rowsOf(firstWithClass(base.els.list, 'list-rows'))[0]);

  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.map(String).join(' '));
  try {
    assert.doesNotThrow(() => button.dispatchEvent({ type: 'click' }));
    assert.equal(api.dispatchEdit('target'), false);
  } finally {
    console.error = original;
  }
  assert.ok(logged.length >= 1, '例外を黙って飲み込んでいる（console.error が無い）');
  assert.ok(logged.some((line) => line.includes('受け側の失敗')), 'エラーの内容を記録していない');
  // 行は消えていない
  assert.equal(rowsOf(firstWithClass(base.els.list, 'list-rows')).length, 1);
});

test('init: APIが無い環境でも落ちない（addEventListener / dispatchEvent / listAll の不在）', () => {
  const base = createCtx([makeItem({ id: 'x', renewalAnchor: shiftDays(TODAY, 40) })]);
  const bareDoc = { createElement: (tag) => createFakeElement(tag, null) };
  const api = init(base.ctx, bareDoc, () => TODAY);
  assert.notEqual(api, null, 'addEventListener が無いだけで null を返している');
  assert.equal(api.dispatchEdit('x'), false);

  // store が無い / listAll が配列を返さない
  const noStore = createCtx([]);
  const api2 = init({ els: noStore.els }, noStore.doc, () => TODAY);
  assert.notEqual(api2, null);
  assert.equal(firstWithClass(noStore.els.list, 'list-empty').textContent, LABEL_EMPTY);

  const weird = createCtx([]);
  const api3 = init(
    { els: weird.els, store: { listAll: () => 'not-an-array' } },
    weird.doc,
    () => TODAY,
  );
  assert.equal(api3.model().activeCount, 0);
});

test('init: 容量上限で保存に失敗した項目は一覧に出ない（上限のある偽ストレージで確認）', () => {
  const base = createCtx([makeItem({ id: 'kept', renewalAnchor: shiftDays(TODAY, 40) })], 600);
  const result = base.store.upsert(
    makeItem({ id: 'dropped', name: 'あ'.repeat(60), memo: 'い'.repeat(200) }),
  );
  assert.equal(result.ok, false, '容量上限のない偽ストレージになっている（裁定#48）');
  assert.deepEqual(result.errors, [{ field: 'storage', code: 'storage.quota' }]);
  init(base.ctx, base.doc, () => TODAY);
  const ids = rowsOf(firstWithClass(base.els.list, 'list-rows')).map((row) =>
    textOfClass(row, 'row-name'),
  );
  assert.deepEqual(ids, ['ダミーサービスA']);
});

test('init: store の全件を読む（並び替え・絞り込みは store ではなくこちらの責務）', () => {
  const base = createCtx([
    makeItem({ id: 'a', renewalAnchor: shiftDays(TODAY, 40) }),
    makeItem({ id: 'b', renewalAnchor: shiftDays(TODAY, 2) }),
    makeItem({ id: 'c', renewalAnchor: TODAY }),
  ]);
  const api = init(base.ctx, base.doc, () => TODAY);
  const model = api.model();
  assert.equal(model.activeCount, 3);
  assert.deepEqual(base.store.listAll().map((item) => item.id), ['a', 'b', 'c']);
  assert.deepEqual(model.today.map((row) => row.id), ['c']);
  assert.deepEqual(model.warn.map((row) => row.id), ['b']);
  assert.deepEqual(model.normal.map((row) => row.id), ['a']);
});

// ---------------------------------------------------------------- 静的検査（条件3）

const containsToken = (source, token) => source.includes(token);

test('条件3: 警告日数のしきい値（7 / 30）を直書きしていない', () => {
  const numbers = CODE.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
  assert.ok(numbers.length > 0, '数値リテラルが1つも見つからない（検査が空振りしている）');
  for (const value of numbers) {
    assert.ok(value !== '7' && value !== '30', 'しきい値らしい数値を直書きしている: ' + value);
  }
  assert.ok(!containsToken(CODE, 'DEFAULT_WARN_DAYS'), '既定の警告日数を自分で参照している');
  assert.ok(!containsToken(CODE, 'warnDaysFor'), '警告日数の判定を自分でやっている');
});

test('条件3: js/dates.js の alertState を import して使っている', () => {
  const sources = Array.from(CODE.matchAll(/from\s+['"]([^'"]+)['"]/g)).map((m) => m[1]);
  assert.deepEqual(sources, ['./dates.js'], 'import 先が ./dates.js だけになっていない');
  const imported = /import\s*\{([^}]*)\}\s*from\s*['"]\.\/dates\.js['"]/.exec(CODE);
  assert.notEqual(imported, null, './dates.js からの名前つき import が無い');
  const names = imported[1].split(',').map((name) => name.trim());
  for (const name of ['alertState', 'daysUntilDue', 'isTrial', 'nextRenewalDate', 'sortByDueAsc']) {
    assert.ok(names.includes(name), name + ' を import していない');
  }
  assert.ok(/\balertState\s*\(/.test(CODE), 'alertState を呼んでいない');
  assert.ok(/\bnextRenewalDate\s*\(/.test(CODE), 'nextRenewalDate を呼んでいない');
  assert.ok(/\bisTrial\s*\(/.test(CODE), 'isTrial を呼んでいない');
  assert.ok(/\bsortByDueAsc\s*\(/.test(CODE), 'sortByDueAsc を呼んでいない');
  // コメント除去が空振りしていないことの確認（除去後も本体のコードは残っている）
  assert.ok(containsToken(CODE, 'export function init'), 'コメント除去でコード本体まで消えている');
  assert.ok(!containsToken(CODE, 'T-007'), 'コメントが除去されていない');
});

test('条件3: 更新日より後になったことを示す文字列が本文に無い（コメントも含めて検査）', () => {
  for (const token of ['経過', '過ぎ']) {
    assert.ok(!containsToken(SOURCE, token), '禁止トークンが本文にある: ' + token);
  }
  // 検出器が生きていることの確認
  assert.ok(containsToken('更新日を過ぎています', '過ぎ'));
  assert.ok(containsToken('3日経過', '経過'));
  assert.ok(!containsToken(SOURCE, 'overdue'), 'overdue が本文にある');
});

test('条件3: item.renewalAnchor を表示に使っていない', () => {
  assert.ok(!containsToken(CODE, 'renewalAnchor'), 'renewalAnchor を参照している（dueLabel は計算値のみ）');
  assert.ok(!containsToken(CODE, 'anchorFor'), 'アンカーを自分で取り出している');
  // アンカーをそのまま出す実装になっていないことは、繰り越しの表示テストが振る舞いで見ている
});

test('条件3: 計算した更新日を保存データへ書き戻さない / 外部送信しない', () => {
  for (const token of ['upsert', 'setStatus', 'setMeta', 'replaceAll', 'localStorage']) {
    assert.ok(!containsToken(CODE, token), '保存系のAPIを呼んでいる: ' + token);
  }
  for (const token of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource']) {
    assert.ok(!containsToken(CODE, token), '通信のAPIが本文にある: ' + token);
  }
  assert.ok(containsToken(CODE, 'listAll'), 'store.listAll を使っていない');
});

test('条件3: 削除ボタン・並び替えUI・合計表示を作っていない', () => {
  for (const token of ['削除', '並び替え', '絞り込み', '検索', '合計', 'ctx.els.totals', 'innerText']) {
    assert.ok(!containsToken(SOURCE, token), 'スコープ外の要素が本文にある: ' + token);
  }
});

test('条件5: node --check が終了コード0', () => {
  const output = execFileSync(process.execPath, ['--check', MODULE_PATH], { encoding: 'utf8' });
  assert.equal(String(output).trim(), '');
});

// ---------------------------------------------------------------- css/list.css

const listCssBody = () =>
  fs.readFileSync(path.join(ROOT, 'css', 'list.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

test('css/list.css: 押す要素の font-size がすべて16px以上（iOS の自動ズーム対策）', () => {
  const rules = Array.from(listCssBody().matchAll(/([^{}]+)\{([^{}]*)\}/g));
  assert.ok(rules.length > 0, 'css/list.css に規則が1つも無い（検査が空振りしている）');

  let checked = 0;
  for (const rule of rules) {
    if (!/\b(?:button|summary|input|select|textarea)\b/i.test(rule[1])) continue;
    for (const found of rule[2].matchAll(/font-size\s*:\s*([^;]+)/gi)) {
      const value = found[1].trim();
      const px = /^(\d+(?:\.\d+)?)px$/i.exec(value);
      const rem = /^(\d+(?:\.\d+)?)rem$/i.exec(value);
      const sizePx = px !== null ? Number(px[1]) : rem !== null ? Number(rem[1]) * 16 : NaN;
      assert.ok(Number.isFinite(sizePx), '押す要素の font-size を px / rem で書いていない: ' + value);
      assert.ok(sizePx >= 16, rule[1].trim() + ' の font-size が16px未満: ' + value);
      checked += 1;
    }
  }
  assert.ok(checked >= 2, '編集ボタンと停止済みの見出しに font-size の指定が無い');
});

test('css/list.css: !important も [hidden] の定義も書いていない', () => {
  const body = listCssBody();
  assert.ok(!/!\s*important/i.test(body), 'css/list.css が !important を使っている');
  assert.ok(!/\[\s*hidden\s*[\]~^$*|=]/i.test(body), 'css/list.css が [hidden] を定義している（裁定#47）');
  assert.ok(!/@import/i.test(body), 'css/list.css が @import を使っている');
  assert.ok(!/url\(/i.test(body), 'css/list.css が url() を使っている');
});

test('css/list.css: 描画する class にスタイルが当たっている', () => {
  const body = listCssBody();
  for (const name of [
    'alert-today',
    'alert-warn',
    'group-title',
    'row-name',
    'row-meta',
    'row-trial',
    'row-days',
    'row-edit',
    'list-empty',
    'stopped-title',
  ]) {
    // 末尾に文字を足しただけの別名（.list-empty-x）を「ある」と見ないように境目を見る
    const selector = new RegExp('\\.' + name + '(?![\\w-])');
    assert.ok(selector.test(body), '.' + name + ' のスタイルが無い');
  }
});
