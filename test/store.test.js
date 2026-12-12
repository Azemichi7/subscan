// T-005: 保存層（js/store.js）のテスト
//
// 検査の方針:
//   - 偽ストレージは Map を包んで自作する。実物の localStorage は使わない（Nodeに無い / 端末を汚さない）
//   - 削除系が呼ばれていないことは、偽ストレージ側の呼び出し回数で数える。
//     数え方そのものが死んでいないことも、末尾のテストで確かめる（0件の空振りを防ぐ）
//   - 期待値は実装の定数から取らない。キー名 'subscan.v1' などは、このファイルに直接書く
//   - 4変形（大文字小文字 / 空白 / 記号・引用符 / 値の形）を検査ごとに洗う
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../js/store.js';
import { ERROR_CODES } from '../js/model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'subscan.v1';
const BROKEN_PREFIX = 'subscan.v1.broken.';

const T1 = '2026-11-29T01:00:00.000Z';
const T2 = '2026-11-29T02:00:00.000Z';
const T3 = '2026-11-29T03:00:00.000Z';

// Map を包んだ偽ストレージ。本物の localStorage に寄せて length / key(i) も持たせる。
// removeItem / clear は呼ばれたら即座に例外を投げる（削除系の呼び出しを実行順に依存せず検出するため /
// 末尾での回数集計はテストを並べ替えると変異を見逃す）。
// options:
//   throwOnSet    : setItem が常に例外を投げる（容量超過の再現）
//   throwOnGet    : getItem が常に例外を投げる
//   mirrorProps   : length / key(i) を持たず、保存キーを自前プロパティとして列挙できる形にする
//   noEnumeration : length / key(i) も自前プロパティも持たず、キーを一切列挙できない
function createFakeStorage(initial = {}, options = {}) {
  const map = new Map(Object.entries(initial));
  const calls = { getItem: 0, setItem: 0 };
  const api = {
    calls,
    keys: () => [...map.keys()],
    brokenKeys: () => [...map.keys()].filter((key) => key.startsWith(BROKEN_PREFIX)),
    snapshot: () => JSON.stringify([...map.entries()]),
    usedBytes: () =>
      [...map.entries()].reduce((total, [key, value]) => total + key.length + value.length, 0),
    getItem(key) {
      calls.getItem += 1;
      if (options.throwOnGet) throw new Error('getItem failed');
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      calls.setItem += 1;
      if (options.throwOnSet) {
        const error = new Error('quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      map.set(key, String(value));
      if (options.mirrorProps) api[key] = String(value);
    },
    removeItem(key) {
      throw new Error('removeItem が呼ばれた（store は削除系APIを呼んではいけない）: ' + String(key));
    },
    clear() {
      throw new Error('clear が呼ばれた（store は削除系APIを呼んではいけない）');
    },
  };
  if (options.mirrorProps) {
    for (const [key, value] of map.entries()) api[key] = value;
  } else if (!options.noEnumeration) {
    Object.defineProperty(api, 'length', { get: () => map.size });
    api.key = (index) => [...map.keys()][index] ?? null;
  }
  return api;
}

// 固定時計。呼ばれるたびに次の値を返し、尽きたら最後の値を返す
function fixedClock(...values) {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    return value;
  };
}

// 値を差し替えられる時計。経過を作りたいテストで now.value を書き換える
function settableClock(initial) {
  const now = { value: initial };
  now.fn = () => now.value;
  return now;
}

// 進む時計。呼ばれるたびに1ミリ秒進んだISO文字列を返す（本物の時計と同じく毎回違う値になる）
function advancingClock(startIso = T1, stepMs = 1) {
  let current = Date.parse(startIso);
  return () => {
    const value = new Date(current).toISOString();
    current += stepMs;
    return value;
  };
}

// console.warn を差し替えて、呼ばれたメッセージを集める
function captureWarn(run) {
  const original = console.warn;
  const messages = [];
  console.warn = (...args) => {
    messages.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    run();
  } finally {
    console.warn = original;
  }
  return messages;
}

// 有効なダミーデータ（実在の契約情報は書かない）
function validItem(overrides = {}) {
  return {
    id: 'dummy-0001',
    name: 'ダミー動画',
    amount: 1000,
    cycle: 'monthly',
    renewalAnchor: '2026-12-01',
    paymentMethod: 'ダミーカードA',
    memo: 'テスト用のダミー',
    startDate: '2026-01-15',
    trialEndDate: null,
    status: 'active',
    warnDaysOverride: null,
    ...overrides,
  };
}

const stored = (storage) => JSON.parse(storage.getItem(KEY));
const codesOf = (result) => result.errors.map((error) => error.code);

// --- 1) 空の状態 ---

test('load: キーが無ければ空のstateを返す', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.deepEqual(store.listAll(), []);
  // 読むだけでは何も書かない
  assert.deepEqual(storage.keys(), []);
});

test('load: 読むだけなら保存キーは作られない（getMeta も同じ）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  assert.deepEqual(store.getMeta(), { lastBackupAt: null });
  assert.equal(storage.keys().length, 0);
});

// --- 2) upsert の正常系 ---

test('upsert: 1件保存すると listAll と保存キーのJSONが一致する', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));

  const result = store.upsert(validItem());
  assert.equal(result.ok, true);
  assert.equal(result.item.id, 'dummy-0001');
  assert.equal(result.item.amount, 1000);

  const list = store.listAll();
  assert.equal(list.length, 1);

  const raw = stored(storage);
  assert.equal(raw.version, 1);
  assert.deepEqual(raw.meta, { lastBackupAt: null });
  assert.deepEqual(raw.items, list);
  assert.deepEqual(raw.items[0], result.item);
  assert.equal(raw.items[0].createdAt, T1);
  assert.equal(raw.items[0].updatedAt, T1);
  // 保存キーはちょうど1つ
  assert.deepEqual(storage.keys(), [KEY]);
});

test('upsert: 文字列の金額や前後の空白は normalize 済みの値で保存される', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.upsert(validItem({ amount: ' 1,200円 ', name: '  ダミー音楽  ' }));
  assert.equal(result.ok, true);
  assert.equal(stored(storage).items[0].amount, 1200);
  assert.equal(stored(storage).items[0].name, 'ダミー音楽');
});

test('upsert: スキーマに無いキーは保存されない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ nextRenewalAt: '2026-12-01', evil: 'x' }));
  const item = stored(storage).items[0];
  assert.equal('nextRenewalAt' in item, false);
  assert.equal('evil' in item, false);
});

test('upsert: 入力オブジェクトを書き換えない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const input = validItem({ createdAt: '', updatedAt: '' });
  const before = JSON.stringify(input);
  store.upsert(input);
  assert.equal(JSON.stringify(input), before);
});

test('upsert: id が異なる2件は追加され、件数が2になる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'dummy-0001' }));
  store.upsert(validItem({ id: 'dummy-0002', name: 'ダミー雑誌' }));
  const items = stored(storage).items;
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.id), ['dummy-0001', 'dummy-0002']);
});

test('upsert: id の大文字小文字は別物として扱う', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'abc' }));
  store.upsert(validItem({ id: 'ABC' }));
  assert.equal(stored(storage).items.length, 2);
});

test('upsert: id の前後の空白は trim され、同じidとして置換される', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'dummy-0001' }));
  const second = store.upsert(validItem({ id: '  dummy-0001  ', name: 'ダミー改' }));
  assert.equal(second.ok, true);
  const items = stored(storage).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'dummy-0001');
  assert.equal(items[0].name, 'ダミー改');
});

test('upsert: id 未指定なら生成され、2回呼べば2件になる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const first = store.upsert(validItem({ id: '' }));
  const second = store.upsert(validItem({ id: undefined }));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual(first.item.id, second.item.id);
  assert.equal(stored(storage).items.length, 2);
});

test('upsert: 同じidで2回呼ぶと1件のまま、createdAt は保持され updatedAt だけ変わる', () => {
  const storage = createFakeStorage();
  const now = settableClock(T1);
  const store = createStore(storage, now.fn);

  const first = store.upsert(validItem({ amount: 500 }));
  assert.equal(first.item.createdAt, T1);
  assert.equal(first.item.updatedAt, T1);

  now.value = T2;
  const second = store.upsert(validItem({ amount: 980 }));
  assert.equal(second.ok, true);

  const items = stored(storage).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].amount, 980);
  assert.equal(items[0].createdAt, T1, 'createdAt が保持されていない');
  assert.equal(items[0].updatedAt, T2, 'updatedAt が更新されていない');
  assert.notEqual(items[0].createdAt, items[0].updatedAt);
});

test('upsert: 入力の createdAt / updatedAt は信用せず store の時刻で上書きする', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ createdAt: '1999-01-01T00:00:00.000Z', updatedAt: 'でたらめ' }));
  const item = stored(storage).items[0];
  assert.equal(item.createdAt, T1);
  assert.equal(item.updatedAt, T1);
});

test('upsert: 金額の境界値（0 と 9999999）は保存できる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  assert.equal(store.upsert(validItem({ id: 'z0', amount: 0 })).ok, true);
  assert.equal(store.upsert(validItem({ id: 'z1', amount: 9999999 })).ok, true);
  assert.deepEqual(stored(storage).items.map((item) => item.amount), [0, 9999999]);
});

// --- 3) upsert の異常系（保存しない） ---

test('upsert: name が空なら ok:false で、ストレージの内容が変化しない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'keep-me' }));
  const before = storage.snapshot();

  const result = store.upsert(validItem({ id: 'ng', name: '' }));
  assert.equal(result.ok, false);
  assert.deepEqual(codesOf(result), ['name.required']);
  assert.equal(storage.snapshot(), before, 'NGなのにストレージが変化した');
  assert.equal(stored(storage).items.length, 1);
});

test('upsert: 空白だけの name も name.required（trim 後に空）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  for (const name of ['   ', '\u3000', '\t\n']) {
    const result = store.upsert(validItem({ name }));
    assert.equal(result.ok, false, 'name=' + JSON.stringify(name));
    assert.deepEqual(codesOf(result), ['name.required']);
  }
  assert.deepEqual(storage.keys(), []);
});

test('upsert: 不正値を含む入力は normalize されても保存されない（原値の永続化を防ぐ）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));

  const cases = [
    [{ amount: null }, 'amount.required'],
    [{ amount: '1 000' }, 'amount.invalid'],
    [{ amount: -1 }, 'amount.invalid'],
    [{ amount: 10000000 }, 'amount.invalid'],
    [{ amount: {} }, 'amount.invalid'],
    [{ cycle: 'Monthly' }, 'cycle.invalid'],
    [{ cycle: 'quarterly' }, 'cycle.invalid'],
    [{ cycle: '' }, 'cycle.invalid'],
    [{ renewalAnchor: '' }, 'renewalAnchor.required'],
    [{ renewalAnchor: '2026/12/01' }, 'renewalAnchor.invalid'],
    [{ renewalAnchor: '2026-02-30' }, 'renewalAnchor.invalid'],
    [{ status: 'deleted' }, 'status.invalid'],
    [{ status: 'Active' }, 'status.invalid'],
    [{ startDate: '2026-13-01' }, 'startDate.invalid'],
    [{ trialEndDate: 12345 }, 'trialEndDate.invalid'],
    [{ warnDaysOverride: -3 }, 'warnDaysOverride.invalid'],
    [{ name: 'あ'.repeat(61) }, 'name.tooLong'],
  ];

  for (const [overrides, code] of cases) {
    const result = store.upsert(validItem(overrides));
    assert.equal(result.ok, false, JSON.stringify(overrides) + ' が通ってしまった');
    assert.ok(codesOf(result).includes(code), JSON.stringify(overrides) + ' のコードが ' + code + ' でない: ' + codesOf(result).join(','));
  }
  assert.deepEqual(storage.keys(), [], '1件でも保存されている');
});

test('upsert: 入力が null / 配列 / 文字列でも例外を投げず ok:false', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  for (const input of [null, undefined, [], 'x', 0]) {
    const result = store.upsert(input);
    assert.equal(result.ok, false, JSON.stringify(input) + ' が通ってしまった');
    assert.ok(result.errors.length > 0);
  }
  assert.deepEqual(storage.keys(), []);
});

// --- 4) setStatus ---

test('setStatus: 該当項目だけ status が変わり、他の項目は変化しない', () => {
  const storage = createFakeStorage();
  const now = settableClock(T1);
  const store = createStore(storage, now.fn);
  store.upsert(validItem({ id: 'a' }));
  store.upsert(validItem({ id: 'b', name: 'ダミー雑誌' }));
  const before = stored(storage).items;

  now.value = T2;
  const result = store.setStatus('a', 'stopped');
  assert.equal(result.ok, true);

  const after = stored(storage).items;
  assert.equal(after.length, 2);
  assert.equal(after[0].status, 'stopped');
  // 他のレコードは1バイトも変わらない
  assert.deepEqual(after[1], before[1], '他のレコードが変化した');
  // 対象レコードで変わるのは status と updatedAt だけ
  assert.equal(after[0].createdAt, T1, 'createdAt が保持されていない');
  assert.equal(after[0].updatedAt, T2, 'updatedAt が更新されていない');
  for (const field of ['id', 'name', 'amount', 'cycle', 'renewalAnchor', 'paymentMethod', 'memo', 'startDate', 'trialEndDate', 'warnDaysOverride']) {
    assert.deepEqual(after[0][field], before[0][field], field + ' が変化した');
  }
});

test('setStatus: active へ戻せる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  assert.equal(store.setStatus('a', 'stopped').ok, true);
  assert.equal(store.setStatus('a', 'active').ok, true);
  assert.equal(stored(storage).items[0].status, 'active');
});

test('setStatus: 前後に空白のある id は trim して照合する（保存済みidは trim 済み）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const result = store.setStatus('  a  ', 'stopped');
  assert.equal(result.ok, true, '空白付きの id で見つけられない');
  assert.equal(stored(storage).items[0].status, 'stopped');
});

test('setStatus: 存在しない id は id.notFound を返し、保存内容が変化しない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const before = storage.snapshot();

  const result = store.setStatus('no-such-id', 'stopped');
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [{ field: 'id', code: 'id.notFound' }]);
  assert.equal(storage.snapshot(), before);
});

test('setStatus: id が空文字 / null / 型違いでも id.notFound で例外を投げない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const before = storage.snapshot();
  for (const id of ['', '   ', null, undefined, 0, {}, ['a']]) {
    const result = store.setStatus(id, 'stopped');
    assert.equal(result.ok, false, JSON.stringify(id) + ' が通ってしまった');
    assert.deepEqual(result.errors, [{ field: 'id', code: 'id.notFound' }]);
  }
  assert.equal(storage.snapshot(), before);
});

test('setStatus: 受け付けない status は status.invalid を返し、保存内容が変化しない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const before = storage.snapshot();

  // 値の形 / 大文字小文字 / 空白の3変形をまとめて確認する
  for (const status of ['deleted', 'Active', 'ACTIVE', 'Stopped', ' active ', 'active ', '', null, undefined, 0, 1, true, {}, ['active']]) {
    const result = store.setStatus('a', status);
    assert.equal(result.ok, false, JSON.stringify(status) + ' が通ってしまった');
    assert.deepEqual(result.errors, [{ field: 'status', code: 'status.invalid' }]);
  }
  assert.equal(storage.snapshot(), before, 'status が不正なのにストレージが変化した');
});

test('setStatus: 存在しない id と不正な status を同時に渡したら status.invalid を先に返す', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.setStatus('no-such-id', 'deleted');
  assert.deepEqual(result.errors, [{ field: 'status', code: 'status.invalid' }]);
});

// --- 5) 壊れたデータ（起動不能にしない / 上書きで失わない） ---

test('load: 壊れたJSONなら空stateを返し、退避キーが1つ作られ、元キーはそのまま残る', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' });
  const store = createStore(storage, fixedClock(T1));

  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.equal(storage.getItem(KEY), '{{{', '元キーがその場で上書きされた');

  const brokenKeys = storage.keys().filter((key) => key.startsWith(BROKEN_PREFIX));
  assert.equal(brokenKeys.length, 1, '退避キーの数が1ではない: ' + brokenKeys.join(','));
  assert.equal(brokenKeys[0], BROKEN_PREFIX + T1);
  assert.equal(storage.getItem(brokenKeys[0]), '{{{', '退避先に元の文字列が入っていない');
});

test('load: 壊れたデータで何度 load しても退避キーは増えない', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' });
  const store = createStore(storage, fixedClock(T1));
  store.load();
  store.load();
  store.listAll();
  assert.equal(storage.keys().filter((key) => key.startsWith(BROKEN_PREFIX)).length, 1);
});

test('load: version が 1 でないデータも退避され、空stateが返る', () => {
  const storage = createFakeStorage({ [KEY]: '{"version":99,"items":[{"id":"x"}],"meta":{}}' });
  const store = createStore(storage, fixedClock(T1));

  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.equal(storage.getItem(KEY), '{"version":99,"items":[{"id":"x"}],"meta":{}}');
  const brokenKeys = storage.keys().filter((key) => key.startsWith(BROKEN_PREFIX));
  assert.equal(brokenKeys.length, 1);
  assert.equal(storage.getItem(brokenKeys[0]), '{"version":99,"items":[{"id":"x"}],"meta":{}}');
});

test('load: 値の形がおかしいデータはすべて退避され、空stateが返る', () => {
  // 空文字 / null / 配列 / 数値 / 文字列 / version の型違い / items が配列でない
  const samples = [
    '',
    'null',
    '[]',
    '5',
    '"text"',
    '{}',
    '{"version":"1","items":[],"meta":{}}',
    '{"version":1.0001,"items":[]}',
    '{"version":1,"items":"oops","meta":{}}',
    '{"version":1,"items":null}',
    '{"Version":1,"items":[]}',
  ];
  for (const sample of samples) {
    const storage = createFakeStorage({ [KEY]: sample });
    const store = createStore(storage, fixedClock(T1));
    assert.deepEqual(
      store.load(),
      { version: 1, items: [], meta: { lastBackupAt: null } },
      '空stateが返らない: ' + sample,
    );
    assert.equal(storage.getItem(KEY), sample, '元キーが上書きされた: ' + sample);
    assert.equal(
      storage.keys().filter((key) => key.startsWith(BROKEN_PREFIX)).length,
      1,
      '退避されていない: ' + sample,
    );
  }
});

test('load: version 1.0 は 1 と同じ値なので正常に読める（通るべきケース）', () => {
  const storage = createFakeStorage({ [KEY]: '{"version":1.0,"items":[],"meta":{"lastBackupAt":null}}' });
  const store = createStore(storage, fixedClock(T1));
  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.deepEqual(storage.keys(), [KEY], '正常なデータなのに退避キーが作られた');
});

test('load: meta が壊れていても items は読め、meta だけ既定に戻る（退避はしない）', () => {
  const raw = '{"version":1,"items":[{"id":"a","name":"ダミー"}],"meta":null}';
  const storage = createFakeStorage({ [KEY]: raw });
  const store = createStore(storage, fixedClock(T1));
  const state = store.load();
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].id, 'a');
  assert.deepEqual(state.meta, { lastBackupAt: null });
  assert.deepEqual(storage.keys(), [KEY]);
});

test('load: items の中身がスキーマ違反でも落とさずそのまま返す（上書きで失わない）', () => {
  const raw = '{"version":1,"items":[{"id":"a","name":"","amount":"xx"}],"meta":{"lastBackupAt":null}}';
  const storage = createFakeStorage({ [KEY]: raw });
  const store = createStore(storage, fixedClock(T1));
  const items = store.listAll();
  assert.equal(items.length, 1);
  assert.equal(items[0].amount, 'xx');
  assert.deepEqual(storage.keys(), [KEY]);
});

test('load: meta の追加キーは保持される', () => {
  const raw = '{"version":1,"items":[],"meta":{"lastBackupAt":"' + T1 + '","note":"x"}}';
  const storage = createFakeStorage({ [KEY]: raw });
  const store = createStore(storage, fixedClock(T2));
  assert.deepEqual(store.getMeta(), { lastBackupAt: T1, note: 'x' });
});

test('load: 戻り値を書き換えても保存内容は変わらない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const state = store.load();
  state.items.push({ id: 'injected' });
  state.meta.lastBackupAt = 'でたらめ';
  assert.equal(store.listAll().length, 1);
  assert.deepEqual(store.getMeta(), { lastBackupAt: null });
});

test('upsert: 壊れたデータの上に保存すると、退避済みの内容は残る', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' });
  const store = createStore(storage, fixedClock(T1));
  const result = store.upsert(validItem({ id: 'a' }));
  assert.equal(result.ok, true);
  assert.equal(stored(storage).items.length, 1);
  assert.equal(storage.getItem(BROKEN_PREFIX + T1), '{{{', '退避した内容が失われた');
});

test('upsert: 保存済みの createdAt が空白だけなら現在時刻で埋める（手で壊れた値の救済）', () => {
  const broken = '{"version":1,"items":[{"id":"a","name":"ダミー","amount":100,"cycle":"monthly","renewalAnchor":"2026-12-01","status":"active","createdAt":"   ","updatedAt":""}],"meta":{"lastBackupAt":null}}';
  const storage = createFakeStorage({ [KEY]: broken });
  const store = createStore(storage, fixedClock(T2));
  const result = store.upsert(validItem({ id: 'a' }));
  assert.equal(result.ok, true);
  const item = stored(storage).items[0];
  assert.equal(item.createdAt, T2, '空白だけの createdAt が残っている');
  assert.equal(item.updatedAt, T2);
});

test('setStatus: 保存済みの createdAt が空白だけなら現在時刻で埋める（手で壊れた値の救済）', () => {
  const broken = '{"version":1,"items":[{"id":"a","name":"ダミー","amount":100,"cycle":"monthly","renewalAnchor":"2026-12-01","status":"active","createdAt":"   ","updatedAt":""}],"meta":{"lastBackupAt":null}}';
  const storage = createFakeStorage({ [KEY]: broken });
  const store = createStore(storage, fixedClock(T2));
  assert.equal(store.setStatus('a', 'stopped').ok, true);
  const item = stored(storage).items[0];
  assert.equal(item.createdAt, T2, '空白だけの createdAt が残っている');
  assert.equal(item.status, 'stopped');
});

test('load: 退避先への書き込みが失敗しても例外を投げず空stateを返す', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' }, { throwOnSet: true });
  const store = createStore(storage, fixedClock(T1));
  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.equal(storage.getItem(KEY), '{{{');
});

// --- 6) ストレージが使えない場合 ---

test('upsert: setItem が常に例外を投げても外へ漏らさず storage.quota を返す', () => {
  const storage = createFakeStorage({}, { throwOnSet: true });
  const store = createStore(storage, fixedClock(T1));

  let result = null;
  assert.doesNotThrow(() => {
    result = store.upsert(validItem());
  }, '例外が外へ漏れた');
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [{ field: 'storage', code: 'storage.quota' }]);
  assert.deepEqual(storage.keys(), [], '保存できていないのにキーができた');
  assert.ok(storage.calls.setItem > 0, 'setItem が呼ばれていない（検査が空振りしている）');
});

test('setStatus / setMeta / replaceAll も setItem の例外を storage.quota にする', () => {
  const storage = createFakeStorage(
    { [KEY]: '{"version":1,"items":[{"id":"a","status":"active","createdAt":"' + T1 + '"}],"meta":{"lastBackupAt":null}}' },
    { throwOnSet: true },
  );
  const store = createStore(storage, fixedClock(T2));
  for (const result of [
    store.setStatus('a', 'stopped'),
    store.setMeta({ lastBackupAt: T2 }),
    store.replaceAll([validItem()], {}),
  ]) {
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, [{ field: 'storage', code: 'storage.quota' }]);
  }
});

test('load: getItem が例外を投げても空stateを返し、保存は続けられる', () => {
  const storage = createFakeStorage({}, { throwOnGet: true });
  const store = createStore(storage, fixedClock(T1));
  assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  assert.deepEqual(store.listAll(), []);
  assert.equal(store.upsert(validItem()).ok, true, '書き込みまで止まっている');
});

test('storage が無い / メソッドを持たない場合も起動でき、書き込みは storage.quota を返す', () => {
  for (const storage of [undefined, null, {}, { getItem: 'no' }, 'string', 0]) {
    const store = createStore(storage, fixedClock(T1));
    const label = JSON.stringify(storage) ?? 'undefined';
    assert.deepEqual(
      store.load(),
      { version: 1, items: [], meta: { lastBackupAt: null } },
      '空stateが返らない: ' + label,
    );
    assert.deepEqual(store.listAll(), [], label);
    assert.deepEqual(store.getMeta(), { lastBackupAt: null }, label);
    assert.deepEqual(store.upsert(validItem()).errors, [{ field: 'storage', code: 'storage.quota' }], label);
    assert.deepEqual(store.setMeta({ lastBackupAt: T1 }).errors, [{ field: 'storage', code: 'storage.quota' }], label);
    assert.deepEqual(store.replaceAll([], {}).errors, [{ field: 'storage', code: 'storage.quota' }], label);
  }
});

test('createStore: 引数なしで呼んでも例外を投げない（app.js はこの形で呼ぶ）', () => {
  let store = null;
  assert.doesNotThrow(() => {
    store = createStore();
  });
  for (const name of ['load', 'listAll', 'upsert', 'setStatus', 'getMeta', 'setMeta', 'replaceAll']) {
    assert.equal(typeof store[name], 'function', name + ' が関数でない');
  }
  assert.doesNotThrow(() => store.load());
});

test('createStore: nowFn が関数でなければ既定の時計を使う（ISO文字列が入る）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, 'not a function');
  const result = store.upsert(validItem());
  assert.equal(result.ok, true);
  assert.match(result.item.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

// --- 7) replaceAll ---

test('replaceAll: 全件正常なら差し替わる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'old-1' }));
  store.upsert(validItem({ id: 'old-2' }));

  const result = store.replaceAll(
    [validItem({ id: 'new-1' }), validItem({ id: 'new-2', name: 'ダミー雑誌' })],
    { lastBackupAt: T3 },
  );
  assert.equal(result.ok, true);

  const state = stored(storage);
  assert.equal(state.version, 1);
  assert.deepEqual(state.items.map((item) => item.id), ['new-1', 'new-2']);
  assert.deepEqual(state.meta, { lastBackupAt: T3 });
  assert.deepEqual(store.listAll(), state.items);
});

test('replaceAll: id が全て異なる2件は差し替わる（一意性チェックが正常系を壊していない）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: 'a' }), validItem({ id: 'b' })]);
  assert.equal(result.ok, true);
  assert.equal(stored(storage).items.length, 2);
});

test('replaceAll: 大文字小文字だけ違う id は別物として受け入れる（通るべきケース）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: 'abc' }), validItem({ id: 'ABC' })]);
  assert.equal(result.ok, true);
  assert.deepEqual(stored(storage).items.map((item) => item.id), ['abc', 'ABC']);
});

test('replaceAll: id が空の2件は生成されたidで通る（通るべきケース）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: '' }), validItem({ id: '  ' })]);
  assert.equal(result.ok, true);
  const ids = stored(storage).items.map((item) => item.id);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

test('replaceAll: 同じ id が2件あれば id.duplicate を返し、保存内容が変化しない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'keep-me' }));
  const before = storage.snapshot();

  const result = store.replaceAll([validItem({ id: 'same' }), validItem({ id: 'same', name: 'ダミー別' })]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [{ field: 'id', code: 'id.duplicate' }]);
  assert.equal(storage.snapshot(), before, '1件も書かないはずが書かれた');
  assert.deepEqual(stored(storage).items.map((item) => item.id), ['keep-me']);
});

test('replaceAll: 前後の空白違いの id も重複として扱う（trim 後に同じ）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: ' same ' }), validItem({ id: 'same' })]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [{ field: 'id', code: 'id.duplicate' }]);
  assert.deepEqual(storage.keys(), []);
});

test('replaceAll: 1件でも不正なら ok:false で保存内容が変化しない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'keep-me' }));
  const before = storage.snapshot();

  const result = store.replaceAll([validItem({ id: 'ok-1' }), validItem({ id: 'ng-1', amount: 'たくさん' })]);
  assert.equal(result.ok, false);
  assert.ok(codesOf(result).includes('amount.invalid'));
  assert.deepEqual(result.errors.map((error) => error.index), [1], '何件目かが分からない');
  assert.equal(storage.snapshot(), before);
  assert.deepEqual(stored(storage).items.map((item) => item.id), ['keep-me']);
});

test('replaceAll: 配列でない引数は schema.items を返し、何も書かない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  for (const input of [null, undefined, 'x', 0, {}, { items: [] }]) {
    const result = store.replaceAll(input, {});
    assert.equal(result.ok, false, JSON.stringify(input) + ' が通ってしまった');
    assert.deepEqual(result.errors, [{ field: 'items', code: 'schema.items' }]);
  }
  assert.deepEqual(storage.keys(), []);
});

test('replaceAll: 空配列は正常に差し替わる（境界値 / 通るべきケース）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  const result = store.replaceAll([], { lastBackupAt: T2 });
  assert.equal(result.ok, true);
  assert.deepEqual(stored(storage), { version: 1, items: [], meta: { lastBackupAt: T2 } });
});

test('replaceAll: meta を省略すると既定の meta になり、meta が非オブジェクトでも既定になる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  assert.equal(store.replaceAll([validItem({ id: 'a' })]).ok, true);
  assert.deepEqual(stored(storage).meta, { lastBackupAt: null });
  assert.equal(store.replaceAll([validItem({ id: 'a' })], 'でたらめ').ok, true);
  assert.deepEqual(stored(storage).meta, { lastBackupAt: null });
});

test('replaceAll: 取り込んだ createdAt / updatedAt は保持し、無い分だけ現在時刻を入れる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T2));
  const result = store.replaceAll([
    validItem({ id: 'a', createdAt: T1, updatedAt: T1 }),
    validItem({ id: 'b', createdAt: '', updatedAt: '   ' }),
  ]);
  assert.equal(result.ok, true);
  const items = stored(storage).items;
  assert.equal(items[0].createdAt, T1);
  assert.equal(items[0].updatedAt, T1);
  assert.equal(items[1].createdAt, T2);
  assert.equal(items[1].updatedAt, T2);
});

test('replaceAll: 不正値と id 重複が同時にあるときは validate の指摘を返す', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: 'same', name: '' }), validItem({ id: 'same' })]);
  assert.equal(result.ok, false);
  assert.deepEqual(codesOf(result), ['name.required']);
  assert.deepEqual(storage.keys(), []);
});

test('replaceAll: 壊れたデータの上に差し替えても、元の内容は退避されている', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' });
  const store = createStore(storage, fixedClock(T1));
  assert.equal(store.replaceAll([validItem({ id: 'a' })], {}).ok, true);
  assert.equal(storage.getItem(BROKEN_PREFIX + T1), '{{{', '退避されずに上書きされた');
  assert.equal(stored(storage).items.length, 1);
});

test('replaceAll: 件数の多い配列でも全件保存できる（巨大データ）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const items = [];
  for (let index = 0; index < 500; index += 1) {
    items.push(validItem({ id: 'dummy-' + String(index), memo: 'あ'.repeat(200) }));
  }
  const result = store.replaceAll(items, {});
  assert.equal(result.ok, true);
  assert.equal(stored(storage).items.length, 500);
});

// --- 8) meta の読み書き ---

test('getMeta / setMeta: 書いた値が保存をまたいで保持される', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));

  const result = store.setMeta({ lastBackupAt: T3 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.meta, { lastBackupAt: T3 });
  assert.deepEqual(store.getMeta(), { lastBackupAt: T3 });
  assert.deepEqual(stored(storage).meta, { lastBackupAt: T3 });

  // 同じストレージを別のstoreインスタンスから読んでも保持されている
  const reopened = createStore(storage, fixedClock(T3));
  assert.deepEqual(reopened.getMeta(), { lastBackupAt: T3 });
  // items は meta の書き込みで変化しない
  assert.deepEqual(reopened.listAll().map((item) => item.id), ['a']);
});

test('setMeta: 浅いマージで、指定しなかったキーは残る', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.setMeta({ lastBackupAt: T1 });
  store.setMeta({ note: 'ダミー' });
  assert.deepEqual(store.getMeta(), { lastBackupAt: T1, note: 'ダミー' });
  store.setMeta({ lastBackupAt: null });
  assert.deepEqual(store.getMeta(), { lastBackupAt: null, note: 'ダミー' });
});

test('setMeta: patch が非オブジェクトなら何も変えない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.setMeta({ lastBackupAt: T1 });
  for (const patch of [null, undefined, 'x', 0, ['lastBackupAt']]) {
    const result = store.setMeta(patch);
    assert.equal(result.ok, true, JSON.stringify(patch) + ' で ok:false になった');
    assert.deepEqual(store.getMeta(), { lastBackupAt: T1 }, JSON.stringify(patch) + ' で meta が変化した');
  }
});

test('setMeta: items を1件も壊さない', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 'a' }));
  store.upsert(validItem({ id: 'b' }));
  const before = stored(storage).items;
  store.setMeta({ lastBackupAt: T2 });
  assert.deepEqual(stored(storage).items, before);
});

// --- 9) APIの形（削除系を持たない） ---

test('store: 削除系のAPIを持たない', () => {
  const store = createStore(createFakeStorage(), fixedClock(T1));
  const names = Object.keys(store);
  for (const required of ['load', 'listAll', 'upsert', 'setStatus', 'getMeta', 'setMeta', 'replaceAll']) {
    assert.equal(typeof store[required], 'function', required + ' が無い');
  }
  for (const name of names) {
    assert.ok(
      !/remove|delete|clear|destroy|drop|purge|reset|truncate/i.test(name),
      '削除系に見えるAPIがある: ' + name,
    );
  }
  assert.equal(names.length, 7, 'APIの数が7ではない: ' + names.join(','));
});

test('js/store.js: 削除系のストレージAPIを呼ぶ記述が無い', () => {
  const source = fs.readFileSync(path.join(ROOT, 'js', 'store.js'), 'utf8');
  // 検出器が生きていることの確認（空振り防止）
  for (const sample of ['storage.removeItem(key)', 'storage.clear()', 'storage[ "removeItem" ]']) {
    assert.ok(/removeItem|\bclear\s*\(|["']removeItem["']/.test(sample), '検出器が見逃している: ' + sample);
  }
  assert.ok(!/removeItem/.test(source), 'removeItem を呼ぶ記述がある');
  assert.ok(!/\bclear\s*\(/.test(source), 'clear() を呼ぶ記述がある');
  assert.ok(!/\bdelete\s+/.test(source), 'delete 演算子を使っている');
});

test('store が返すコードは model の16種と重ならない（id の一意性は store の責務）', () => {
  for (const code of ['id.duplicate', 'id.notFound', 'storage.quota']) {
    assert.equal(ERROR_CODES.includes(code), false, code + ' が model の16種に入っている');
  }
  // model 側のコードは store からもそのまま返る（validate の指摘を自前で言い換えない）
  assert.ok(ERROR_CODES.includes('status.invalid'));
  assert.ok(ERROR_CODES.includes('schema.items'));
});

// --- 10) 削除系APIの検出（実行順に依存しない） ---

test('偽ストレージ: removeItem / clear は呼ばれたら即座に例外を投げる', () => {
  const storage = createFakeStorage({ x: '1' });
  assert.throws(() => storage.removeItem('x'), /removeItem/, '呼ばれても例外にならない');
  assert.throws(() => storage.clear(), /clear/, '呼ばれても例外にならない');
  // 検査のために中身を壊していないことも確認する
  assert.equal(storage.getItem('x'), '1');
});

// --- 11) 退避の冪等性と上限（進む時計で検証する / 波3レビュー Blocker） ---

test('load: 進む時計でも、壊れたデータのまま12回参照しても退避キーは1個で総使用量が増えない', () => {
  const brokenRaw = '{' + 'x'.repeat(100000);
  const storage = createFakeStorage({ [KEY]: brokenRaw });
  const store = createStore(storage, advancingClock(T1));

  store.load();
  const keysAfterFirst = storage.brokenKeys();
  const bytesAfterFirst = storage.usedBytes();
  assert.equal(keysAfterFirst.length, 1, '1回目で退避キーが1個になっていない');

  for (let round = 0; round < 11; round += 1) {
    store.load();
    store.listAll();
  }

  assert.equal(storage.brokenKeys().length, 1, '退避キーが増えた: ' + storage.brokenKeys().length + '個');
  assert.equal(storage.usedBytes(), bytesAfterFirst, '総使用量が増えた');
  assert.equal(storage.getItem(KEY), brokenRaw, '元キーが書き換わった');
  assert.equal(storage.getItem(keysAfterFirst[0]), brokenRaw);
});

test('load: 進む時計で全操作（listAll / getMeta / setMeta / upsert / setStatus / replaceAll）を通しても退避キーは1個', () => {
  const brokenRaw = '{{{壊れている';
  const storage = createFakeStorage({ [KEY]: brokenRaw });
  const store = createStore(storage, advancingClock(T1));

  store.listAll();
  store.getMeta();
  store.load();
  assert.equal(storage.brokenKeys().length, 1);
  const quarantined = storage.brokenKeys()[0];

  // ここから先は保存操作。元キーは上書きされるが、退避した内容は残り続ける
  store.setMeta({ lastBackupAt: T2 });
  store.upsert(validItem({ id: 'a' }));
  store.setStatus('a', 'stopped');
  store.replaceAll([validItem({ id: 'b' })], {});

  assert.equal(storage.brokenKeys().length, 1, '退避キーが増えた');
  assert.equal(storage.getItem(quarantined), brokenRaw, '退避した内容が失われた');
});

test('load: 内容の違う壊れ方が4回起きると退避キーは3個で止まり、4回目に console.warn が1回出る', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, advancingClock(T1));
  const contents = ['{{{one', '{{{two', '{{{three', '{{{four'];

  // 1〜3回目: 上限内なので退避され、警告は出ない（通るべき側の確認も含む）
  const firstThree = captureWarn(() => {
    for (const content of contents.slice(0, 3)) {
      storage.setItem(KEY, content);
      store.load();
    }
  });
  assert.equal(storage.brokenKeys().length, 3, '上限内の退避ができていない');
  assert.deepEqual(firstThree, [], '上限前に警告が出た');

  // 4回目: 新しい退避は作らず、警告を1回だけ出す
  const fourth = captureWarn(() => {
    storage.setItem(KEY, contents[3]);
    assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
  });
  assert.equal(storage.brokenKeys().length, 3, '退避キーが3個を超えた: ' + storage.brokenKeys().length);
  assert.equal(fourth.length, 1, 'console.warn の回数が1ではない: ' + fourth.length);
  assert.match(fourth[0], /退避/, '警告の内容が退避の話になっていない');

  // 上限に達したあとも参照は続けられ、警告が毎回出て埋もれることはない
  const after = captureWarn(() => {
    store.load();
    store.listAll();
  });
  assert.equal(storage.brokenKeys().length, 3);
  assert.deepEqual(after, [], '上限の警告が繰り返し出ている');
  // 4件目の内容は退避されていないが、元キーには残っている
  assert.equal(storage.getItem(KEY), contents[3]);
});

test('load: 内容の違う壊れ方が2回なら退避キーは2個になる（通るべきケース）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, advancingClock(T1));
  const messages = captureWarn(() => {
    storage.setItem(KEY, '{{{one');
    store.load();
    storage.setItem(KEY, '{{{two');
    store.load();
  });
  const keys = storage.brokenKeys();
  assert.equal(keys.length, 2, '別内容が2件とも退避されていない');
  assert.deepEqual(keys.map((key) => storage.getItem(key)).sort(), ['{{{one', '{{{two']);
  assert.deepEqual(messages, [], '上限に達していないのに警告が出た');
  for (const key of keys) {
    assert.ok(key.startsWith(BROKEN_PREFIX), 'キー形式が subscan.v1.broken.<ISO> でない: ' + key);
    assert.match(key.slice(BROKEN_PREFIX.length), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
});

test('load: length / key(i) を持たない storage でも、自前プロパティの列挙で冪等になる', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' }, { mirrorProps: true });
  assert.equal(typeof storage.key, 'undefined', '前提が崩れている（key を持っている）');
  const store = createStore(storage, advancingClock(T1));
  for (let round = 0; round < 10; round += 1) store.load();
  assert.equal(storage.brokenKeys().length, 1, '退避キーが増えた: ' + storage.brokenKeys().length);
});

test('load: キーを一切列挙できない storage でも退避は3件で止まる', () => {
  const storage = createFakeStorage({ [KEY]: '{{{' }, { noEnumeration: true });
  assert.equal(typeof storage.key, 'undefined');
  const store = createStore(storage, advancingClock(T1));
  const messages = captureWarn(() => {
    for (let round = 0; round < 12; round += 1) store.load();
  });
  const brokenCount = storage.keys().filter((key) => key.startsWith(BROKEN_PREFIX)).length;
  assert.ok(brokenCount <= 3, '退避キーが3個を超えた: ' + brokenCount);
  assert.equal(messages.length, 1, '上限の警告が1回出ていない: ' + messages.length);
});

// --- 12) localStorage の参照自体が例外になる環境（波3レビュー Major） ---

test('createStore: globalThis.localStorage の参照が throw しても createStore() は例外を投げない', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      const error = new Error('storage is blocked');
      error.name = 'SecurityError';
      throw error;
    },
  });
  try {
    // 前提の確認: 参照が実際に例外になっている（スタブが空振りしていないこと）
    assert.throws(() => globalThis.localStorage, /blocked/);

    let store = null;
    assert.doesNotThrow(() => {
      store = createStore();
    }, 'createStore() が例外を投げた（app.js の起動が全部止まる）');

    assert.deepEqual(store.load(), { version: 1, items: [], meta: { lastBackupAt: null } });
    assert.deepEqual(store.listAll(), []);
    assert.deepEqual(store.getMeta(), { lastBackupAt: null });

    let result = null;
    assert.doesNotThrow(() => {
      result = store.upsert(validItem());
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, [{ field: 'storage', code: 'storage.quota' }]);
    assert.equal(store.setStatus('a', 'stopped').ok, false);
    assert.equal(store.replaceAll([], {}).ok, false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

// --- 13) 非文字列の id（波3レビュー Minor ③ / 仕様として固定） ---

test('replaceAll: 非文字列の同じ id を持つ2件は id.duplicate にならず2件として取り込まれる', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  const result = store.replaceAll([validItem({ id: 7 }), validItem({ id: 7, name: 'ダミー別' })], {});
  assert.equal(result.ok, true, 'normalize が新しいUUIDを割り当てるので重複にはならない');
  const items = stored(storage).items;
  assert.equal(items.length, 2);
  assert.notEqual(items[0].id, items[1].id, 'id が同じまま保存された');
  for (const item of items) {
    assert.equal(typeof item.id, 'string');
    assert.notEqual(item.id, '7');
  }
});

test('upsert: 非文字列の id は毎回新しいUUIDになるため置換されない（仕様の帰結）', () => {
  const storage = createFakeStorage();
  const store = createStore(storage, fixedClock(T1));
  store.upsert(validItem({ id: 7 }));
  store.upsert(validItem({ id: 7 }));
  assert.equal(stored(storage).items.length, 2);
});
