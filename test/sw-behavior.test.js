// T-003 受け入れ条件11: sw.js の「挙動」を検証する（2026-11-29 追加 / レビュー Major 1 の穴を塞ぐ）
//
// 背景: 条件5・6・8・10 はいずれも sw.js を「テキストとして」走査するか構文を見るだけで、
// install / activate / fetch の分岐を1行も実行していなかった。activate がオリジン全体の
// キャッシュを消す欠陥は、まさにその穴から出た。
//
// 実現方法（テックリード指定 / 新規依存ゼロ）:
//   Node 標準の node:vm で sw.js のソースを評価し、サンドボックスに最小限のスタブを与えて
//   登録されたハンドラを呼ぶ。Service Worker は Node では動かないので、
//   self / caches / fetch / Request / Response を偽物に差し替える。
//   sw.js の const は vm のグローバルに載らないため、ソースの末尾に1行だけ
//   「CACHE / CACHE_PREFIX / PRECACHE を外に出す」コードを足してから評価する
//   （sw.js 本体は書き換えない。読み込んだ文字列に足すだけ）。
//
// スタブを本物に寄せるための約束（第2回レビューの指摘に対応）:
//   1) リスナは種別ごとに「配列」で保持し、登録順に**全部**呼ぶ。実ブラウザがそうするため。
//      あわせて各種別のリスナ数がちょうど1であることを検査する。
//      1つしか呼ばない作りだと、既存リスナの前に
//      `self.addEventListener('fetch', (e) => { fetch(e.request); });` を1行足すだけで、
//      全リクエストを素通しする経路ができるのにテストが通ってしまう（レビュアー実測）。
//      この1行はURL文字列リテラルを含まないので条件6のテキスト検査にも掛からない。
//   2) 偽 addAll のキーは、実物と同じく **Service Worker のベースURLに解決した絶対URL**にする。
//      相対パスのままだと install と fetch が繋がらず、
//      `caches.open(CACHE).then((c) => c.match(request))` という**正しい実装を落とす**。
//   3) CACHE の値はテストに書かず、sw.js から読んだ値を使う（値は実装側の管理物）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 配信先を模した架空のオリジン（.test は RFC 2606 の予約TLDで名前解決されない）
const ORIGIN = 'https://pages.example.test';
const SCOPE = ORIGIN + '/subscan/';
const BASE = SCOPE + 'sw.js'; // Service Worker 自身のURL = 相対パスの解決基準
const OTHER_ORIGIN = 'https://cdn.example.test';

// このファイルが扱うイベント種別。各種別のリスナはちょうど1つであることを要求する
const EVENT_TYPES = ['install', 'activate', 'fetch'];

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

// 配信する静的ファイルの実体から、PRECACHE に入っているべき一覧を組み立てる。
// sw.js の PRECACHE 定数と比べるのではなく実ファイルと比べることで、
// 「PRECACHE を1件減らす」変異もこのテスト単独で落ちるようにする。
function expectedPrecache() {
  const fromDirs = ['css', 'js', 'icons'].flatMap((dir) =>
    listFiles(path.join(ROOT, dir)).map(
      (file) => './' + path.relative(ROOT, file).split(path.sep).join('/'),
    ),
  );
  return ['./', './index.html', './manifest.webmanifest', ...fromDirs];
}

// --- スタブ一式 ---------------------------------------------------------

class FakeResponse {
  constructor(body, init) {
    this.body = body;
    this.status = (init && init.status) ?? 200;
  }
}

class FakeRequest {
  constructor(url, init) {
    this.url = String(url);
    this.method = ((init && init.method) ?? 'GET').toUpperCase();
  }
}

// name -> Map(絶対URL -> FakeResponse)
function createCaches(initialNames, log) {
  const stores = new Map();
  for (const name of initialNames) stores.set(name, new Map());

  const wrap = (name) => ({
    addAll(list) {
      log.addAll.push({ name, list: [...list] });
      const store = stores.get(name);
      for (const entry of list) {
        // 実物と同じく、ベースURLに解決した絶対URLをキーにする
        store.set(new URL(entry, BASE).href, new FakeResponse('precached:' + entry));
      }
      return Promise.resolve();
    },
    match(request) {
      return Promise.resolve(stores.get(name).get(request.url));
    },
    put(request, response) {
      stores.get(name).set(request.url, response);
      return Promise.resolve();
    },
  });

  return {
    stores,
    api: {
      open(name) {
        log.opened.push(name);
        if (!stores.has(name)) stores.set(name, new Map());
        return Promise.resolve(wrap(name));
      },
      keys() {
        return Promise.resolve([...stores.keys()]);
      },
      delete(name) {
        log.deleted.push(name);
        return Promise.resolve(stores.delete(name));
      },
      match(request) {
        for (const store of stores.values()) {
          const hit = store.get(request.url);
          if (hit) return Promise.resolve(hit);
        }
        return Promise.resolve(undefined);
      },
    },
  };
}

function loadServiceWorker({ cacheNames = [] } = {}) {
  const log = { opened: [], addAll: [], deleted: [], fetched: [], skipWaiting: 0, claim: 0 };
  // 種別 -> リスナの配列（実ブラウザと同じく、登録順に全部呼ぶ）
  const handlers = new Map();
  const caches = createCaches(cacheNames, log);

  const selfStub = {
    addEventListener(type, handler) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(handler);
    },
    skipWaiting() {
      log.skipWaiting += 1;
      return Promise.resolve();
    },
    clients: {
      claim() {
        log.claim += 1;
        return Promise.resolve();
      },
    },
    location: { origin: ORIGIN, href: BASE },
  };

  const context = {
    self: selfStub,
    caches: caches.api,
    fetch(request) {
      log.fetched.push(request.url);
      return Promise.resolve(new FakeResponse('network:' + request.url));
    },
    URL,
    Request: FakeRequest,
    Response: FakeResponse,
    Promise,
  };
  vm.createContext(context);

  const source = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  // const は vm のグローバルに載らないので、同じスクリプトの末尾で外に出す
  const exposed = '\n;globalThis.__SW__ = { CACHE, CACHE_PREFIX, PRECACHE };\n';
  vm.runInContext(source + exposed, context, { filename: 'sw.js' });

  return { log, handlers, caches, constants: context.__SW__ };
}

// 種別ごとのリスナを取り出す。ちょうど1つであることをここで要求する。
// 2つ目が増えると、増えた側は条件6のテキスト検査にも掛からないまま無検査になる。
function listenersOf(sw, type) {
  const list = sw.handlers.get(type) ?? [];
  assert.equal(
    list.length,
    1,
    `${type} のリスナが1つではない（${list.length}個）。` +
      'リスナを増やすと、増えた側は条件6のテキスト検査にも掛からないまま無検査になる',
  );
  return list;
}

const request = (url, method) => new FakeRequest(url, { method });

// 登録された全リスナに、登録順でイベントを渡す（実ブラウザと同じ）
async function runLifecycle(sw, type) {
  const waits = [];
  for (const handler of listenersOf(sw, type)) {
    handler({ waitUntil: (p) => waits.push(p) });
  }
  await Promise.all(waits);
}

function dispatchFetch(sw, req) {
  const responded = [];
  for (const handler of listenersOf(sw, 'fetch')) {
    handler({ request: req, respondWith: (p) => responded.push(p) });
  }
  return responded;
}

// --- 0) リスナの登録 ----------------------------------------------------

test('sw.js: install / activate / fetch のリスナがそれぞれちょうど1つだけ登録される', () => {
  const sw = loadServiceWorker();
  for (const type of EVENT_TYPES) {
    assert.ok(sw.handlers.has(type), `${type} のリスナが登録されていない`);
    assert.equal(sw.handlers.get(type).length, 1, `${type} のリスナが1つではない`);
  }
  // 想定外の種別のリスナが増えていないことも見る
  assert.deepEqual([...sw.handlers.keys()].sort(), [...EVENT_TYPES].sort());
});

// --- 1) install ---------------------------------------------------------

test('sw.js install: PRECACHE の全件を CACHE に追加し、skipWaiting する', async () => {
  const sw = loadServiceWorker();
  await runLifecycle(sw, 'install');

  assert.deepEqual(sw.log.opened, [sw.constants.CACHE], 'open したキャッシュ名が CACHE ではない');
  assert.equal(sw.log.addAll.length, 1, 'addAll が1回だけ呼ばれていない');

  const added = [...sw.log.addAll[0].list].sort();
  const expected = [...expectedPrecache()].sort();
  // 実ファイル由来の一覧と突き合わせる（PRECACHE 定数と比べると、定数を削る変異を見逃すため）
  assert.deepEqual(added, expected, 'install が追加しようとした一覧が、配信する静的ファイルと一致しない');
  assert.ok(added.length >= 23, '追加件数が23件を下回っている（現在の構成は23件）: ' + added.length);
  assert.equal(sw.log.skipWaiting, 1, 'skipWaiting が呼ばれていない');
});

// --- 1-b) install と fetch の繋がり（オフライン起動の本体） --------------

test('sw.js: install でプリキャッシュした殻が、実際のリクエストURLでキャッシュから返る', async () => {
  const sw = loadServiceWorker();
  await runLifecycle(sw, 'install');

  // './' と './index.html' は、ベースURLに解決すると SCOPE と SCOPE+index.html になる。
  // ここが繋がっていないとオフライン起動そのものが成立しない
  for (const url of [SCOPE, SCOPE + 'index.html', SCOPE + 'js/app.js']) {
    const responded = dispatchFetch(sw, request(url, 'GET'));
    assert.equal(responded.length, 1, `respondWith が呼ばれていない: ${url}`);
    const response = await responded[0];
    assert.ok(response, `キャッシュから応答が返っていない: ${url}`);
    assert.ok(
      String(response.body).startsWith('precached:'),
      `プリキャッシュした応答ではない: ${url}（body=${response && response.body}）`,
    );
  }
  assert.deepEqual(sw.log.fetched, [], 'プリキャッシュ済みなのにネットワークへ出ている');
});

// --- 2) activate --------------------------------------------------------

test('sw.js activate: subscan- で始まる古いキャッシュだけを消し、他アプリのキャッシュを残す', async () => {
  const { CACHE, CACHE_PREFIX } = loadServiceWorker().constants;
  // CACHE の固定値はテストに書かない。sw.js から読んだ値から「自分の古い名前」を作る
  const stale = CACHE === CACHE_PREFIX + 'v0' ? CACHE_PREFIX + 'v1' : CACHE_PREFIX + 'v0';
  const names = [stale, CACHE, 'other-app-v1', 'workbox-precache'];

  const sw = loadServiceWorker({ cacheNames: names });
  await runLifecycle(sw, 'activate');

  assert.deepEqual(sw.log.deleted, [stale], '削除されたキャッシュが「自分の古いもの1件」ではない');

  const remaining = [...sw.caches.stores.keys()];
  assert.ok(remaining.includes('other-app-v1'), '他アプリのキャッシュ other-app-v1 が消されている');
  assert.ok(remaining.includes('workbox-precache'), '他アプリのキャッシュ workbox-precache が消されている');
  assert.ok(remaining.includes(CACHE), '現行の CACHE が消されている');
  assert.equal(remaining.includes(stale), false, '自分の古いキャッシュが残っている');
  assert.equal(sw.log.claim, 1, 'clients.claim が呼ばれていない');
});

// --- 3) fetch -----------------------------------------------------------

test('sw.js fetch: 同一オリジンのGETでキャッシュが無ければネットワークへ出る', async () => {
  const url = SCOPE + 'index.html';
  const sw = loadServiceWorker(); // install していないのでキャッシュは空

  const responded = dispatchFetch(sw, request(url, 'GET'));
  assert.equal(responded.length, 1, 'respondWith が呼ばれていない');
  const response = await responded[0];
  assert.equal(response.body, 'network:' + url);
  assert.deepEqual(sw.log.fetched, [url], 'ネットワークへ出ていない');
});

test('sw.js fetch: クロスオリジンのGETは respondWith せず素通りさせる', async () => {
  const url = OTHER_ORIGIN + '/tracker.js';
  const sw = loadServiceWorker();
  await runLifecycle(sw, 'install');

  const responded = dispatchFetch(sw, request(url, 'GET'));
  assert.equal(responded.length, 0, 'クロスオリジンに respondWith している（外部リクエストに介入している）');
  assert.deepEqual(sw.log.fetched, [], 'クロスオリジンへ自分から fetch している');
});

test('sw.js fetch: 同一オリジンでもGET以外は respondWith せず素通りさせる', async () => {
  const url = SCOPE + 'index.html';
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
    const sw = loadServiceWorker();
    await runLifecycle(sw, 'install'); // キャッシュに入っていても介入しないこと
    const responded = dispatchFetch(sw, request(url, method));
    assert.equal(responded.length, 0, method + ' に respondWith している');
    assert.deepEqual(sw.log.fetched, [], method + ' でネットワークへ出ている');
  }
});

test('sw.js: 取り出した定数が規約どおり（CACHE は接頭辞付き / PRECACHE は配列）', () => {
  const { CACHE, CACHE_PREFIX, PRECACHE } = loadServiceWorker().constants;
  assert.equal(CACHE_PREFIX, 'subscan-');
  assert.ok(CACHE.startsWith(CACHE_PREFIX), 'CACHE が CACHE_PREFIX で始まっていない');
  assert.ok(Array.isArray(PRECACHE) && PRECACHE.length > 0, 'PRECACHE が配列でない');
});
