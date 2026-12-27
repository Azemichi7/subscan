// T-005: 端末内の保存層。localStorage を引数で受け取り、テストから差し替えられる形にする
//
// 方針（チケット T-005 / ADR 0001・0002）:
//   - 可搬JSONが正で、localStorage は作業用コピー。壊れていても起動でき、
//     壊れた中身を上書きで失わない（壊れたデータは退避してから空stateを返す）
//   - 保存の失敗を黙って捨てない。storage の例外は外へ投げず { ok:false, errors } で返す
//   - 壊れたデータの退避は内容比較で冪等にし、退避キーは最大3件で止める（2026-11-29 裁定 #49）
//   - レコード単位の削除 remove(id) を持つ（2026-12-20 PO要望 / requirements 1-5 改訂 / 裁定#107）。
//     ただしストレージを全消去するAPI（removeItem / clear）は呼ばない
//     ＝退避データと他キーを巻き込まない。消すのは id 一致の1件だけで、全消去・一括削除は作らない。
//     当初 remove を持たせなかったのはデータ損失の防止のため（アプリのデータは端末の中にしかない /
//     ADR 0002。JSONを書き出していなければ戻せない）で、その理由は今も生きている。歯止めは
//     「消すのは id 一致の1件だけ」と「UI側で確認を必須にする（js/ui-form.js）」へ移した。
//     解約は従来どおり status:'stopped' で表す（削除は停止の置き換えではなく追加 / requirements 1-5）
//   - 状態をメモリに溜めない。毎回 storage から読み直すので、どの操作から再開しても齟齬が出ない
//   - 保存前に必ず model.validate を通す。normalize は不正値を原値のまま残す仕様なので、
//     normalize だけを呼ぶと不正値がそのまま永続化される（T-002 / 波を越える制約）
//   - id の一意性はこの層の責務（2026-11-29 裁定）。id.duplicate / id.notFound / storage.quota は
//     この層が返すコードで、model.js の16種には足さない
//
// 検査を書くときの4変形:
//   1) 大文字小文字: JSが区別するので status と id は区別して照合する（'Active' は不正、'ABC' と 'abc' は別のid）
//   2) 空白: 受け取った id は trim して照合する（normalize が id を trim して保存するため）。
//      status は列挙値をそのまま要求する（画面は固定値を渡すので、ずれは呼び出し側の誤り）
//   3) 記号・引用符: 保存形式はJSON文字列1本。壊れた記号列は JSON.parse の失敗として扱う
//   4) 値の形: 空文字 / null / undefined / 型違い / 境界値 / 壊れたJSON / storage 自体の不在を分岐で明示する

import { validate, normalize } from './model.js';

const STORAGE_KEY = 'subscan.v1';
const BROKEN_KEY_PREFIX = 'subscan.v1.broken.';
const STATE_VERSION = 1;
const STATUSES = Object.freeze(['active', 'stopped']);
// 退避キーの総数上限（2026-11-29 裁定 #49）。保全よりも「書き込む余地を残すこと」を優先する
const BROKEN_KEY_MAX = 3;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultMeta() {
  return { lastBackupAt: null };
}

function emptyState() {
  return { version: STATE_VERSION, items: [], meta: defaultMeta() };
}

function isoNow() {
  return new Date().toISOString();
}

// 既定の storage。参照自体が例外になる環境（ストレージがブロックされている等）でも
// createStore() が throw しないよう、既定値は必ずこの関数を通して評価する（2026-11-29 裁定 #51）。
// ここで throw すると js/app.js の createStore() が止まり、全モジュールが起動しない
function readDefaultStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

// 文字列として意味のある値だけ残す。空・空白のみ・型違いは差し替える
function keepString(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

function quotaError() {
  return { ok: false, errors: [{ field: 'storage', code: 'storage.quota' }] };
}

export function createStore(storage = readDefaultStorage(), nowFn = isoNow) {
  const clock = typeof nowFn === 'function' ? nowFn : isoNow;
  const stampNow = () => String(clock());

  // 上限に達したことの警告は1回だけ出す（毎操作で出すと本物の警告が埋もれる）
  let warnedOnLimit = false;
  // 列挙できない storage でも増殖させないための、このインスタンスが作った退避キーの数
  let quarantinedByThisStore = 0;

  // storage が無い / 壊れている（Safariのプライベートモード等）場合も起動できるようにする
  const hasMethod = (name) =>
    storage !== null && storage !== undefined && typeof storage[name] === 'function';

  function readRaw(key) {
    if (!hasMethod('getItem')) return null;
    try {
      const raw = storage.getItem(key);
      return raw === undefined ? null : raw;
    } catch {
      return null;
    }
  }

  function writeRaw(key, text) {
    if (!hasMethod('setItem')) return false;
    try {
      storage.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }

  function writeState(state) {
    let text = '';
    try {
      text = JSON.stringify(state);
    } catch {
      return false;
    }
    return writeRaw(STORAGE_KEY, text);
  }

  // 退避キー（subscan.v1.broken. で始まるもの）の一覧。
  // Storage の length / key(i) があればそれで走査し、無ければ列挙できる自前プロパティから拾う。
  // どちらも使えない storage では一覧が空になるため、上限は quarantinedByThisStore でも掛ける
  function listBrokenKeys() {
    const found = [];
    try {
      if (typeof storage.key === 'function' && typeof storage.length === 'number') {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (typeof key === 'string' && key.startsWith(BROKEN_KEY_PREFIX)) found.push(key);
        }
        return found;
      }
    } catch {
      return found;
    }
    try {
      for (const key of Object.keys(storage)) {
        if (key.startsWith(BROKEN_KEY_PREFIX)) found.push(key);
      }
    } catch {
      // 列挙できない storage では空のまま返す
    }
    return found;
  }

  // 壊れた文字列を subscan.v1.broken.<ISO文字列> へ退避する。元キーはここでは触らない。
  // load() は listAll / getMeta / upsert / setStatus / setMeta / replaceAll の全操作から呼ばれるため、
  // 壊れたデータが入っている間はここを何度も通る。したがって:
  //   - 同じ内容がすでにどこかの退避キーに入っていれば、新しいキーを作らない（内容で比較する。
  //     時計は進むので、キー名のISO文字列の一致で判定すると毎回コピーが増えて容量を食い尽くす）
  //   - 退避キーは最大3件。上限に達したら作らず、console.warn で知らせる（沈黙させない）
  //     削除系APIを持たない仕様なので、容量を使い切ると復旧経路の replaceAll も失敗する
  // 退避に成功したかどうかで load() の戻り値は変えない（常に空stateを返す）
  function quarantine(raw) {
    const keys = listBrokenKeys();
    for (const key of keys) {
      // すでに同じ内容が退避済み
      if (readRaw(key) === raw) return false;
    }

    if (keys.length >= BROKEN_KEY_MAX || quarantinedByThisStore >= BROKEN_KEY_MAX) {
      if (!warnedOnLimit) {
        warnedOnLimit = true;
        console.warn(
          '[store] 壊れたデータの退避キーが上限（' +
            String(BROKEN_KEY_MAX) +
            '件）に達したため、これ以上退避しません。JSONバックアップからの読み込みで復旧してください。',
        );
      }
      return false;
    }

    const key = BROKEN_KEY_PREFIX + stampNow();
    // 同じキーに別の内容が入っているときは上書きしない（退避済みの内容を失わないため）
    if (readRaw(key) !== null) return false;
    if (!writeRaw(key, raw)) return false;
    quarantinedByThisStore += 1;
    return true;
  }

  function load() {
    const raw = readRaw(STORAGE_KEY);
    if (raw === null) return emptyState();

    let parsed = null;
    let broken = false;
    try {
      parsed = JSON.parse(raw);
    } catch {
      broken = true;
    }
    // version が 1 でないもの、オブジェクトでないもの、items が配列でないものは
    // そのまま使えないので「壊れたデータ」として同じ経路で扱う
    if (
      !broken &&
      (!isPlainObject(parsed) || parsed.version !== STATE_VERSION || !Array.isArray(parsed.items))
    ) {
      broken = true;
    }
    if (broken) {
      quarantine(raw);
      return emptyState();
    }

    return {
      version: STATE_VERSION,
      items: parsed.items.slice(),
      // meta が壊れていても items は読めるので、meta だけ既定へ寄せる
      meta: isPlainObject(parsed.meta) ? { ...defaultMeta(), ...parsed.meta } : defaultMeta(),
    };
  }

  // 並び替え・絞り込みはしない（表示の都合は T-007 が持つ）
  function listAll() {
    return load().items;
  }

  function findIndexById(items, id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (key === '') return -1;
    return items.findIndex((candidate) => isPlainObject(candidate) && candidate.id === key);
  }

  function upsert(input) {
    const checked = validate(input);
    if (!checked.ok) return { ok: false, errors: checked.errors };

    const item = normalize(input);
    const state = load();
    const stamp = stampNow();
    const index = findIndexById(state.items, item.id);

    if (index >= 0) {
      // 更新: createdAt は保存済みの値を保ち、updatedAt だけ進める
      item.createdAt = keepString(state.items[index].createdAt, stamp);
      item.updatedAt = stamp;
      state.items[index] = item;
    } else {
      item.createdAt = stamp;
      item.updatedAt = stamp;
      state.items.push(item);
    }

    if (!writeState(state)) return quotaError();
    return { ok: true, item };
  }

  function setStatus(id, status) {
    if (typeof status !== 'string' || !STATUSES.includes(status)) {
      return { ok: false, errors: [{ field: 'status', code: 'status.invalid' }] };
    }

    const state = load();
    const index = findIndexById(state.items, id);
    if (index < 0) return { ok: false, errors: [{ field: 'id', code: 'id.notFound' }] };

    const stamp = stampNow();
    const current = state.items[index];
    const updated = {
      ...current,
      status,
      createdAt: keepString(current.createdAt, stamp),
      updatedAt: stamp,
    };
    state.items[index] = updated;

    if (!writeState(state)) return quotaError();
    return { ok: true, item: updated };
  }

  function getMeta() {
    return load().meta;
  }

  function setMeta(patch) {
    const state = load();
    const meta = { ...state.meta, ...(isPlainObject(patch) ? patch : {}) };
    state.meta = meta;
    if (!writeState(state)) return quotaError();
    return { ok: true, meta };
  }

  // 全件差し替え（T-009 のインポートが使う）。1件でも不正、または id が重複したら何も書かない
  function replaceAll(items, meta) {
    if (!Array.isArray(items)) {
      return { ok: false, errors: [{ field: 'items', code: 'schema.items' }] };
    }

    const errors = [];
    items.forEach((item, index) => {
      for (const error of validate(item).errors) {
        errors.push({ field: error.field, code: error.code, index });
      }
    });
    if (errors.length > 0) return { ok: false, errors };

    const normalized = items.map((item) => normalize(item));
    const seen = new Set();
    for (const item of normalized) {
      if (seen.has(item.id)) return { ok: false, errors: [{ field: 'id', code: 'id.duplicate' }] };
      seen.add(item.id);
    }

    // 既に壊れたデータが入っている場合は、差し替えの前に退避させる（上書きで失わない）
    load();

    const stamp = stampNow();
    for (const item of normalized) {
      // 取り込んだ値があれば保つ（バックアップの作成時刻を失わない）。無ければ今を入れる
      item.createdAt = keepString(item.createdAt, stamp);
      item.updatedAt = keepString(item.updatedAt, stamp);
    }

    const state = {
      version: STATE_VERSION,
      items: normalized,
      meta: { ...defaultMeta(), ...(isPlainObject(meta) ? meta : {}) },
    };
    if (!writeState(state)) return quotaError();
    return { ok: true, items: normalized };
  }

  // レコード単位の削除（2026-12-20 PO要望 / requirements 1-5 改訂 / 裁定#107）。
  // 消すのは id 一致の1件だけ。state.items から1件外して writeState で書き戻すので、
  // ストレージのキーを消すAPIは一度も通らない（退避キー subscan.v1.broken.* と meta は残る）。
  // 戻り値は setStatus と対称: 見つからなければ id.notFound、書き込めなければ storage.quota、
  // 成功なら消したレコードを返す（呼び出し側が「何を消したか」を文言に出せるようにする）
  function remove(id) {
    const state = load();
    // id の照合は upsert / setStatus と同じ findIndexById（受け取った id は trim して照合し、
    // 大文字小文字は区別する。空id / null / undefined / 型違いは -1 になる）
    const index = findIndexById(state.items, id);
    if (index < 0) return { ok: false, errors: [{ field: 'id', code: 'id.notFound' }] };

    const item = state.items[index];
    // createdAt / updatedAt は書き換えない（消すだけ）。meta もそのまま持ち回る
    state.items.splice(index, 1);

    // 書けなかったときは何も失わない（load の戻り値を書き戻していないので保存内容は元のまま）
    if (!writeState(state)) return quotaError();
    return { ok: true, item };
  }

  return { load, listAll, upsert, setStatus, getMeta, setMeta, replaceAll, remove };
}
