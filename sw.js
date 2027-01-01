// T-003: アプリの殻（HTML/CSS/JS/アイコン）をキャッシュし、オフラインでも起動できるようにする。
//
// このファイルは外部と一切通信しない。
//   - 外部URLの文字列リテラルを書かない（スキーム付き・プロトコル相対のどちらも書かない）
//   - 別スクリプトを読み込むAPI（Service Worker の import 系）を使わない
//   - fetch は「同一オリジンのGET」にだけ使う。これは Service Worker 本来の用途であり外部送信ではない
// 上記は test/pwa.test.js が機械的に検査する（このファイルは T-001 の no-network.test.js の走査対象外）。

// このアプリのキャッシュ名の接頭辞。activate で「自分のキャッシュだけ」を見分けるのに使う。
// Cache Storage はオリジン単位で共有され、<ユーザー名>.github.io は同じアカウントの他リポジトリの
// Pages と同一オリジンになる。接頭辞で絞らないと、他のアプリのキャッシュまで消してしまう。
const CACHE_PREFIX = 'subscan-';

// キャッシュ名。形式は subscan-v<整数> に固定する（CACHE_PREFIX と揃えること）。
// 配信するファイル（PRECACHE が指す実ファイル）の中身が1バイトでも変わったら、必ず数字を1つ上げる
// （裁定#73。「sw.js を変更したら」では空振りする）。上げるのは波の締めで1人が1回だけ行う（裁定#74）。
// これは実装者の義務であり、POの公開手順には含めない（上げ忘れると古い殻が返り続ける）。
const CACHE = 'subscan-v10';

// 配信物（PRECACHE が指す実ファイル。./ は index.html と読み替え、sw.js 自身は含めない）の
// バイト列から計算したダイジェスト。実行時にはこの値をどこからも参照しない。
// それが目的で、書き直すことそれ自体が sw.js のバイト列を変え、ブラウザに新しい
// Service Worker を検出させる（バイト列が同一なら install も activate も再実行されない）。
// 「使われていない」として削除してはいけない（裁定#73・#25・#43）。
// 値の決め方と実ファイルとの突き合わせは test/pwa.test.js の条件12が行う。
const PAYLOAD_DIGEST = 'sha256-ab15ea6b2e8c';

// 配信する静的ファイルの全件。すべて ./ 始まりの相対パス（GitHub Pages のサブパス配信で壊れないため）。
const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/base.css',
  './css/gate.css',
  './css/backup.css',
  './css/totals.css',
  './css/list.css',
  './css/form.css',
  './css/ics.css',
  './js/app.js',
  './js/model.js',
  './js/dates.js',
  './js/store.js',
  './js/ui-form.js',
  './js/ui-list.js',
  './js/install-guide.js',
  './js/backup.js',
  './js/totals.js',
  './js/ics.js',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

// 1件を、必ず新しい中身で取り直す（T-025）。
//   - cache: 'no-store' … ブラウザの一時保存を使わない
//   - ?v=<CACHE> … 配信側に残っている古い控えに当たらないよう、世代ごとに別のURLにする
// 200 以外は例外にする。cache.put は（addAll と違って）エラーの応答もそのまま保存してしまうため。
function fetchFresh(entry) {
  return fetch(entry + '?v=' + CACHE, { cache: 'no-store' }).then((response) => {
    if (response.status !== 200) {
      throw new Error('取得に失敗: ' + entry + '（' + response.status + '）');
    }
    return response;
  });
}

self.addEventListener('install', (event) => {
  // 全件がそろってからキャッシュを開く。1件でも失敗したら install ごと失敗し、前の世代のまま動き続ける。
  // 保存先のキーは ?v= の付かない元のパスにする（fetch は元のURLで探すので、付けるとオフラインで開けない）。
  event.waitUntil(
    Promise.all(PRECACHE.map(fetchFresh))
      .then((responses) =>
        caches
          .open(CACHE)
          .then((cache) =>
            Promise.all(responses.map((response, i) => cache.put(PRECACHE[i], response))),
          ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  // 自分のキャッシュ（CACHE_PREFIX で始まるもの）のうち、今の CACHE 以外だけを捨てる。
  // オリジン全体を対象にしてはいけない。同じ <ユーザー名>.github.io に置いた別のPWAの
  // キャッシュまで消してしまい、互いに消し合うため。
  // これはブラウザのキャッシュ掃除であり、リポジトリのファイル削除ではない。
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // GET以外（POST等）は素通りさせる
  if (request.method !== 'GET') return;

  // 同一オリジン以外は素通りさせる（キャッシュにも触らない）
  let sameOrigin = false;
  try {
    sameOrigin = new URL(request.url).origin === self.location.origin;
  } catch (e) {
    sameOrigin = false;
  }
  if (!sameOrigin) return;

  // cache-first: キャッシュにあればそれを返し、なければネットワークへ（同一オリジンのみ）
  event.respondWith(
    caches.match(request).then((hit) => (hit ? hit : fetch(request))),
  );
});
