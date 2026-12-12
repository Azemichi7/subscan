// T-008: ホーム画面に追加されていないときはデータを入力させない（js/install-guide.js）
//
// 検査方針（T-003 の sw-behavior.test.js の失敗から学んだこと）:
//   - ブラウザAPI（navigator.standalone / matchMedia / navigator.storage.persist）に依存する判定は
//     実装側で「参照先オブジェクト（view）を引数で受け取る純粋関数」に切り出されているため、
//     スタブはテストが渡す素のオブジェクトだけで足りる。グローバルを書き換えない。
//   - 偽のDOM要素は本物より緩くしない:
//       * 属性名はブラウザと同じく大文字小文字を区別せず小文字に正規化して保持する
//       * 「隠れた要素の集合」を期待値と**完全一致**で比べる。
//         隠し漏れ（入力できてしまう）と隠しすぎ（救出導線が消える）の両方が落ちる
//   - 期待値（5つのキー・2つの文面）はテスト側にリテラルで書く。実装の定数を import して比べない
//     （定数を変える変異で期待値も一緒に動いて見逃すため / decisions #23）
//   - ソースのテキスト検査は**コメントを除去してから**行う。
//     コメントに書いてあるだけで通ると、判定本体を消す変異を見逃す
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gateDecision,
  gateHtml,
  hiddenTargets,
  init,
  isStandalone,
  persistMessage,
  renderPersistLine,
  requestPersist,
} from '../js/install-guide.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'js', 'install-guide.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// 隠す対象。チケットが「この5つで固定」と定めた値をそのまま書く（実装から取らない）
const HIDDEN_EXPECTED = ['totals', 'alerts', 'list', 'form', 'toolsIcs'];
// 隠してはいけないもの
//   installGate / backupBanner / toolsBackup … Safariで入力してしまったデータの救出導線
//   bootErrors … 起動失敗の表示はゲート表示中も見える必要がある（裁定#45）
const MUST_STAY_VISIBLE = ['installGate', 'backupBanner', 'toolsBackup', 'bootErrors'];

const PERSIST_GRANTED_TEXT = 'データ保存: 許可済み';
const PERSIST_DENIED_TEXT = 'データ保存: 未許可（JSONの書き出しを忘れないでください）';

// ---------------------------------------------------------------- 偽のDOM

function createFakeDocument() {
  const doc = {
    created: [],
    createElement(tag) {
      const el = createFakeElement(String(tag), doc);
      doc.created.push(el);
      return el;
    },
  };
  return doc;
}

// 子要素を文字列化する（本物の innerHTML が子を直列化して返すのに合わせる）
function serializeChild(child) {
  const tag = String(child.tagName).toLowerCase();
  const cls = child.className ? ' class="' + child.className + '"' : '';
  return '<' + tag + cls + '>' + child.textContent + '</' + tag + '>';
}

function createFakeElement(tag, doc) {
  const el = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: doc,
    // ブラウザは属性名の大文字小文字を区別しないので、ここも小文字に正規化する
    attrs: new Map(),
    children: [],
    className: '',
    textContent: '',
    // style.setProperty の呼び出しを記録する。優先度（第3引数）まで残すのは、
    // 'important' の無いインライン指定では #form { display: block !important } に負けるため
    styleCalls: [],
    setAttribute(name, value) {
      this.attrs.set(String(name).toLowerCase(), String(value));
    },
    hasAttribute(name) {
      return this.attrs.has(String(name).toLowerCase());
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };

  // CSSOM の setProperty はプロパティ名・値・優先度の綴りの大文字小文字を区別しないので、
  // 記録はそのまま持ち、照合側（inlineHidden）で小文字化する
  el.style = {
    setProperty(name, value, priority) {
      el.styleCalls.push({
        name: String(name),
        value: String(value),
        priority: priority === undefined || priority === null ? '' : String(priority),
      });
    },
  };

  // 本物の DOM では innerHTML への代入で既存の子要素が消え、子を追加すると innerHTML に現れる。
  // children と独立にしておくと「案内を描画したあとに1行を追加する」順序を入れ替える変異
  // （本物なら1行が消える）を見逃すため、両者を連動させる（条件7-d）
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

// index.html の8セクションに対応する ctx.els を作る
function createCtx() {
  const doc = createFakeDocument();
  // 裁定#45 で必須idは9個（先頭に boot-errors）。bootErrors も「隠さないもの」として置く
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
  return { ctx: { store: null, els, refresh() {} }, els, doc, keys };
}

const hiddenKeys = (els) =>
  Object.keys(els).filter((key) => els[key] && els[key].hasAttribute('hidden'));

// インラインで display:none !important が指定されたか。
// CSSOM は綴りの大文字小文字を区別しないので、照合も区別しない（本物より厳しくしない）
const inlineHidden = (el) =>
  Boolean(el) &&
  el.styleCalls.some(
    (call) =>
      call.name.toLowerCase() === 'display' &&
      call.value.toLowerCase() === 'none' &&
      call.priority.toLowerCase() === 'important',
  );

const inlineHiddenKeys = (els) => Object.keys(els).filter((key) => inlineHidden(els[key]));

// CSS のメディアクエリは空白と大文字小文字を区別しないので、偽の matchMedia も同じ寛容さにする
// （本物より厳しくすると、正しい綴りの実装を落としてしまう）。
// 一方で「何を問い合わせているか」は区別する: display-mode: fullscreen などは一致させない。
// 正規の綴り（小文字・コロンのあとに空白）を要求するのは受け入れ条件4のソース検査側の役割
const STANDALONE_QUERY = /^\(\s*display-mode\s*:\s*standalone\s*\)$/i;
const matchesStandaloneQuery = (query) => STANDALONE_QUERY.test(String(query).trim());

// standalone と判定される view（メディアクエリ経路）
const standaloneView = () => ({
  navigator: {},
  matchMedia: (query) => ({ matches: matchesStandaloneQuery(query) }),
});

// standalone と判定されない view（Safariのタブ相当）
const browserView = () => ({
  navigator: {},
  matchMedia: () => ({ matches: false }),
});

// 永続化APIを持つ view。extra（standaloneView など）の他のプロパティは保ちつつ、
// navigator には storage.persist を必ず載せる（Object.assign の順で navigator を潰さない）
const viewWithPersist = (persistImpl, extra) => {
  const view = Object.assign({}, extra);
  view.navigator = Object.assign({}, view.navigator, { storage: { persist: persistImpl } });
  return view;
};

// ---------------------------------------------------------------- gateDecision

test('gateDecision: standalone なら pass、そうでなければ block（受け入れ条件2）', () => {
  assert.equal(gateDecision({ standalone: true }), 'pass');
  assert.equal(gateDecision({ standalone: false }), 'block');
});

test('gateDecision: true 以外の値の形はすべて block（判定不能は安全側）', () => {
  const notStandalone = [
    { standalone: undefined },
    { standalone: null },
    { standalone: 0 },
    { standalone: '' },
    { standalone: 'false' },
    { standalone: 'true' },
    { standalone: 1 },
    { standalone: {} },
    { standalone: [] },
    {},
  ];
  for (const input of notStandalone) {
    assert.equal(
      gateDecision(input),
      'block',
      `standalone が真偽値の true でないのに pass になった: ${JSON.stringify(input)}`,
    );
  }
});

test('gateDecision: 引数が無い / null / 非オブジェクトでも例外にならず block', () => {
  assert.equal(gateDecision(), 'block');
  assert.equal(gateDecision(null), 'block');
  assert.equal(gateDecision(undefined), 'block');
  assert.equal(gateDecision('standalone'), 'block');
  assert.equal(gateDecision(1), 'block');
});

// ---------------------------------------------------------------- hiddenTargets

test('hiddenTargets: 戻り値が規定の5キーと完全一致する（受け入れ条件3）', () => {
  assert.deepEqual(hiddenTargets(), ['totals', 'alerts', 'list', 'form', 'toolsIcs']);
});

test('hiddenTargets: 救出導線のキーを含まない（含まれていたら失敗）', () => {
  const targets = hiddenTargets();
  for (const key of MUST_STAY_VISIBLE) {
    assert.equal(targets.includes(key), false, `${key} が隠す対象に含まれている`);
  }
  assert.equal(targets.length, 5, `隠す対象の件数が5ではない: ${targets.length}`);
});

test('hiddenTargets: 呼ぶたびに新しい配列を返す（書き換えが波及しない）', () => {
  const first = hiddenTargets();
  first.push('toolsBackup');
  first[0] = 'xxx';
  assert.deepEqual(hiddenTargets(), ['totals', 'alerts', 'list', 'form', 'toolsIcs']);
});

// ctx.els は T-001 の所有物なので「下限」で検証する（裁定#54）。
// キー数を固定すると、bootErrors の追加のような**他チケットの正当な変更で落ちる**（条件7-e）
test('hiddenTargets: 全キーが js/app.js の ctx.els に実在する（キー数は固定しない）', () => {
  const appSource = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
  const elsKeys = [...appSource.matchAll(/(\w+)\s*:\s*document\.getElementById/g)].map((m) => m[1]);
  assert.ok(
    elsKeys.length >= 5,
    `app.js から抽出した els のキーが5未満（抽出が空振りしている疑い）: ${elsKeys.length}`,
  );
  for (const key of hiddenTargets()) {
    assert.ok(elsKeys.includes(key), `ctx.els に存在しないキーを隠そうとしている: ${key}`);
  }
  assert.ok(elsKeys.includes('installGate'), 'app.js の els に installGate が無い');
});

test('hiddenTargets: bootErrors を隠さない（起動失敗の表示はゲート表示中も見える / 裁定#45）', () => {
  assert.equal(hiddenTargets().includes('bootErrors'), false, 'bootErrors が隠す対象に入っている');
});

// ---------------------------------------------------------------- isStandalone

test('isStandalone: navigator.standalone === true なら true', () => {
  assert.equal(isStandalone({ navigator: { standalone: true } }), true);
});

test('isStandalone: display-mode: standalone のメディアクエリが一致すれば true', () => {
  assert.equal(isStandalone(standaloneView()), true);
});

test('isStandalone: 問い合わせるメディアクエリが display-mode: standalone であること', () => {
  const asked = [];
  const view = {
    navigator: {},
    matchMedia: (query) => {
      asked.push(query);
      // standalone 以外のクエリにだけ true を返す偽物。
      // 実装が別のクエリを見ていれば true になってしまうので、それを落とす
      return { matches: !matchesStandaloneQuery(query) };
    },
  };
  assert.equal(isStandalone(view), false, '想定と違うメディアクエリを見ている');
  assert.ok(asked.length > 0, 'matchMedia が呼ばれていない');
  assert.ok(
    asked.some((query) => matchesStandaloneQuery(query)),
    `問い合わせたクエリに display-mode: standalone が無い: ${JSON.stringify(asked)}`,
  );
});

test('isStandalone: どちらの判定材料も無ければ false（Safariのタブ / PCのブラウザ）', () => {
  assert.equal(isStandalone(browserView()), false);
  assert.equal(isStandalone({ navigator: { standalone: false }, matchMedia: () => ({ matches: false }) }), false);
  assert.equal(isStandalone({}), false, 'navigator も matchMedia も無い環境で true になった');
  assert.equal(isStandalone({ navigator: {} }), false);
});

test('isStandalone: navigator.standalone が true 以外の値の形では true にしない', () => {
  for (const value of ['true', 'yes', 1, {}, [], 'false', 0, null, undefined]) {
    assert.equal(
      isStandalone({ navigator: { standalone: value }, matchMedia: () => ({ matches: false }) }),
      false,
      `navigator.standalone = ${JSON.stringify(value)} で standalone 扱いになった`,
    );
  }
});

test('isStandalone: matchMedia の戻り値の形が崩れていても true にせず例外も出さない', () => {
  const cases = [
    () => undefined,
    () => null,
    () => ({}),
    () => ({ matches: undefined }),
    () => ({ matches: 'true' }),
    () => ({ matches: 1 }),
    () => ({ matches: null }),
  ];
  for (const matchMedia of cases) {
    assert.equal(isStandalone({ navigator: {}, matchMedia }), false);
  }
});

test('isStandalone: API が例外を投げても false を返して起動を壊さない', () => {
  const throwingMatchMedia = {
    navigator: {},
    matchMedia: () => {
      throw new Error('matchMedia unsupported');
    },
  };
  assert.equal(isStandalone(throwingMatchMedia), false);

  const throwingNavigator = {
    get navigator() {
      throw new Error('navigator unavailable');
    },
    matchMedia: () => ({ matches: false }),
  };
  assert.equal(isStandalone(throwingNavigator), false);

  const throwingStandalone = {
    navigator: {
      get standalone() {
        throw new Error('standalone unavailable');
      },
    },
    matchMedia: () => ({ matches: true }),
  };
  // navigator.standalone が読めなくても、メディアクエリ側の判定は生きている
  assert.equal(isStandalone(throwingStandalone), true);
});

test('isStandalone: matchMedia が関数でない場合も false（古いブラウザ）', () => {
  assert.equal(isStandalone({ navigator: {}, matchMedia: null }), false);
  assert.equal(isStandalone({ navigator: {}, matchMedia: {} }), false);
  assert.equal(isStandalone({ navigator: {}, matchMedia: 'standalone' }), false);
});

test('isStandalone: view が無い / 非オブジェクトでも false（判定不能は安全側）', () => {
  assert.equal(isStandalone(null), false);
  assert.equal(isStandalone(0), false);
  assert.equal(isStandalone('window'), false);
  // 引数なし = 既定の参照先（このテスト環境には navigator.standalone も matchMedia も無い）
  assert.equal(isStandalone(), false);
});

// ---------------------------------------------------------------- requestPersist

test('requestPersist: API が無ければ null を返し、何もしない', async () => {
  assert.equal(requestPersist({}), null, 'navigator が無いのに null でない');
  assert.equal(requestPersist({ navigator: {} }), null, 'storage が無いのに null でない');
  assert.equal(
    requestPersist({ navigator: { storage: {} } }),
    null,
    'persist が無いのに null でない',
  );
  assert.equal(
    requestPersist({ navigator: { storage: { persist: 'yes' } } }),
    null,
    'persist が関数でないのに null でない',
  );
  assert.equal(requestPersist(null), null);
  assert.equal(
    requestPersist({
      get navigator() {
        throw new Error('navigator unavailable');
      },
    }),
    null,
  );
});

test('requestPersist: persist() が許可を返したら true、拒否なら false', async () => {
  const calls = [];
  const grantedView = viewWithPersist(function persist() {
    calls.push(this);
    return Promise.resolve(true);
  });
  assert.equal(await requestPersist(grantedView), true);
  assert.equal(calls.length, 1, 'persist の呼び出し回数が1ではない');
  assert.equal(calls[0], grantedView.navigator.storage, 'persist の呼び出し先が storage でない');

  assert.equal(await requestPersist(viewWithPersist(() => Promise.resolve(false))), false);
});

test('requestPersist: 戻り値が Promise でなくても扱える', async () => {
  assert.equal(await requestPersist(viewWithPersist(() => true)), true);
  assert.equal(await requestPersist(viewWithPersist(() => false)), false);
});

test('requestPersist: true 以外の真値は許可とみなさない', async () => {
  for (const value of ['granted', 1, {}, 'true']) {
    assert.equal(
      await requestPersist(viewWithPersist(() => value)),
      false,
      `persist が ${JSON.stringify(value)} を返したのに許可扱いになった`,
    );
  }
});

test('requestPersist: reject / 同期例外でも起動を壊さず false になる', async () => {
  const rejecting = viewWithPersist(() => Promise.reject(new Error('denied')));
  assert.equal(await requestPersist(rejecting), false);

  const throwing = viewWithPersist(() => {
    throw new Error('not allowed');
  });
  const result = requestPersist(throwing);
  assert.notEqual(result, null, 'APIがあるのに null（何もしない）になっている');
  assert.equal(await result, false);
});

// ---------------------------------------------------------------- persistMessage

test('persistMessage: 許可済み / 未許可の文面', () => {
  assert.equal(persistMessage(true), 'データ保存: 許可済み');
  assert.equal(persistMessage(false), 'データ保存: 未許可（JSONの書き出しを忘れないでください）');
  for (const value of [undefined, null, 0, 'granted', 1]) {
    assert.equal(
      persistMessage(value),
      'データ保存: 未許可（JSONの書き出しを忘れないでください）',
      `${JSON.stringify(value)} が許可済み扱いになった`,
    );
  }
});

// ---------------------------------------------------------------- gateHtml

test('gateHtml: 「ホーム画面に追加」と「見えません」を含む（受け入れ条件6）', () => {
  const html = gateHtml();
  assert.ok(html.includes('ホーム画面に追加'), '「ホーム画面に追加」が含まれていない');
  assert.ok(html.includes('見えません'), '「見えません」が含まれていない');
});

test('gateHtml: 案内に必要な4点がすべて入っている', () => {
  const html = gateHtml();
  const needed = [
    'ホーム画面に追加してから使ってください', // 1) 何をすべきか
    '共有ボタン', // 2) 手順
    'アイコンから開く',
    '警告', // 3) 警告
    'ホーム画面アプリからは見えません',
    'JSONを書き出す', // 4) 入力済みデータの救出
    '読み込んでください',
  ];
  for (const phrase of needed) {
    assert.ok(html.includes(phrase), `案内に「${phrase}」が含まれていない`);
  }
});

test('gateHtml: ゲートを回避するボタンを作っていない（スコープ外の機能）', () => {
  const html = gateHtml();
  assert.equal(/<button/i.test(html), false, '案内にボタンがある（回避経路になりうる）');
  for (const phrase of ['このまま', '無視して', 'スキップ']) {
    assert.equal(html.includes(phrase), false, `回避を促す文言がある: ${phrase}`);
  }
});

test('gateHtml: 外部URLを含まない（no-network の方針と同じ）', () => {
  const html = gateHtml();
  assert.equal(/https?:\/\//i.test(html), false, '外部スキームのURLが含まれている');
  assert.equal(/[=(,]\s*\/\//.test(html), false, 'プロトコル相対URLが含まれている');
});

test('gateHtml: タグが正しく入れ子になって閉じている（偽DOMは構文を見ないため別途検査）', () => {
  const html = gateHtml();
  const stack = [];
  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);
  for (const m of html.matchAll(/<(\/?)([a-zA-Z0-9]+)[^>]*?(\/?)>/g)) {
    const [, closing, rawName, selfClosing] = m;
    const name = rawName.toLowerCase();
    if (VOID_TAGS.has(name) || selfClosing === '/') continue;
    if (closing) {
      assert.equal(stack.pop(), name, `閉じタグが対応していない: </${name}>`);
    } else {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], `閉じられていないタグがある: ${stack.join(', ')}`);
  assert.ok(html.length > 100, '案内が短すぎる（描画内容が空に近い）');
});

// ---------------------------------------------------------------- init: block

test('init: block のとき入力系の5要素だけに hidden が付く（隠し漏れ・隠しすぎの両方を落とす）', () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
});

test('init: block のとき救出導線（installGate / backupBanner / toolsBackup）は隠さない', () => {
  const { ctx, els } = createCtx();
  init(ctx, browserView());
  for (const key of MUST_STAY_VISIBLE) {
    assert.equal(
      els[key].hasAttribute('hidden'),
      false,
      `${key} が隠されている（Safariで入力したデータの救出導線が消える）`,
    );
  }
});

test('init: block のとき5要素に hidden 属性とインライン display:none !important の両方が付く（条件7-b）', () => {
  const { ctx, els } = createCtx();
  init(ctx, browserView());

  for (const key of HIDDEN_EXPECTED) {
    assert.ok(els[key].hasAttribute('hidden'), `${key} に hidden 属性が付いていない`);
    assert.ok(
      inlineHidden(els[key]),
      `${key} にインラインの display:none !important が付いていない` +
        '（他のCSSの #form { display: block !important } に負ける）',
    );
  }

  // 2段構えの対象も完全一致で見る（隠しすぎ＝救出導線が消えるのも落とす）
  assert.deepEqual(inlineHiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
  for (const key of MUST_STAY_VISIBLE) {
    assert.equal(els[key].hasAttribute('hidden'), false, `${key} に hidden 属性が付いている`);
    assert.deepEqual(
      els[key].styleCalls,
      [],
      `${key} のインラインスタイルが書き換えられている: ${JSON.stringify(els[key].styleCalls)}`,
    );
  }
});

test('init: pass のときはインラインの display も書き換えない（条件7-b の裏）', () => {
  const { ctx, els } = createCtx();
  init(ctx, standaloneView());
  assert.deepEqual(inlineHiddenKeys(els), []);
  for (const key of Object.keys(els)) {
    assert.deepEqual(els[key].styleCalls, [], `${key} のインラインスタイルが書き換えられている`);
  }
});

test('init: installGate が無い（null）場合でも入力5要素は隠れる（条件7-c）', () => {
  const { ctx, els } = createCtx();
  ctx.els.installGate = null;
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  for (const key of HIDDEN_EXPECTED) {
    assert.ok(els[key].hasAttribute('hidden'), `installGate が無いと ${key} が隠れない`);
    assert.ok(inlineHidden(els[key]), `installGate が無いと ${key} のインライン指定が付かない`);
  }
});

test('init: installGate のキー自体が無い場合でも入力5要素は隠れる（条件7-c）', () => {
  const { ctx, els } = createCtx();
  delete ctx.els.installGate;
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  for (const key of HIDDEN_EXPECTED) {
    assert.ok(els[key].hasAttribute('hidden'), `installGate のキーが無いと ${key} が隠れない`);
    assert.ok(inlineHidden(els[key]), `installGate のキーが無いと ${key} のインライン指定が付かない`);
  }
});

test('init: block のとき installGate に案内が描画される', () => {
  const { ctx, els } = createCtx();
  init(ctx, browserView());
  assert.ok(els.installGate.innerHTML.includes('ホーム画面に追加'), '案内が描画されていない');
  assert.ok(els.installGate.innerHTML.includes('見えません'), '警告文が描画されていない');
  assert.equal(els.installGate.innerHTML, gateHtml(), '描画内容が gateHtml() と一致しない');
});

test('init: 判定に使える API が無い環境（引数なし = この実行環境）では block に倒れる', () => {
  const { ctx, els } = createCtx();
  const result = init(ctx);
  assert.equal(result.decision, 'block', 'APIが無い環境で pass になった');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
});

test('init: navigator.standalone 経路でも pass になる', () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, { navigator: { standalone: true } });
  assert.equal(result.decision, 'pass');
  assert.deepEqual(hiddenKeys(els), []);
});

// ---------------------------------------------------------------- init: pass

test('init: pass のときは何も隠さず、案内も描画しない', () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, standaloneView());
  assert.equal(result.decision, 'pass');
  assert.deepEqual(hiddenKeys(els), [], 'pass なのに hidden が付いた要素がある');
  assert.equal(els.installGate.innerHTML, '', 'pass なのに案内が描画されている');
});

// ---------------------------------------------------------------- init: 永続化の1行

test('init: 永続化が許可されたら installGate に1行だけ表示する', async () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, viewWithPersist(() => Promise.resolve(true), standaloneView()));
  assert.equal(result.decision, 'pass');
  await result.persist;
  assert.equal(els.installGate.children.length, 1, '表示された行数が1ではない');
  assert.equal(els.installGate.children[0].textContent, PERSIST_GRANTED_TEXT);
  assert.equal(els.installGate.children[0].tagName, 'P');
});

test('init: 永続化が不許可なら未許可の1行を表示する（block のときも表示する）', async () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, viewWithPersist(() => Promise.resolve(false), browserView()));
  assert.equal(result.decision, 'block');
  await result.persist;
  assert.equal(els.installGate.children.length, 1);
  assert.equal(els.installGate.children[0].textContent, PERSIST_DENIED_TEXT);
  // 1行の表示が、案内そのものを消していないこと
  assert.ok(els.installGate.innerHTML.includes('ホーム画面に追加'));
});

test('init: 永続化APIが無い環境では行を追加せず、起動も止めない', () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, browserView());
  assert.equal(result.persist, null, 'APIが無いのに要求している');
  assert.equal(els.installGate.children.length, 0, 'APIが無いのに行が追加された');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
});

test('init: persist() が reject / 例外でも起動が壊れず未許可の行になる', async () => {
  for (const persistImpl of [
    () => Promise.reject(new Error('denied')),
    () => {
      throw new Error('not allowed');
    },
  ]) {
    const { ctx, els } = createCtx();
    const result = init(ctx, viewWithPersist(persistImpl, browserView()));
    assert.equal(result.decision, 'block');
    await result.persist;
    assert.equal(els.installGate.children.length, 1);
    assert.equal(els.installGate.children[0].textContent, PERSIST_DENIED_TEXT);
  }
});

test('renderPersistLine: gate が null でも例外にならない', async () => {
  const result = renderPersistLine(null, viewWithPersist(() => Promise.resolve(true)));
  assert.equal(await result, true);
  assert.equal(renderPersistLine(null, {}), null);
});

test('偽DOM: innerHTML への代入で children が置き換わる（スタブの自己検証 / 条件7-d）', () => {
  const doc = createFakeDocument();
  const el = createFakeElement('section', doc);
  const child = doc.createElement('p');
  child.className = 'gate__persist';
  child.textContent = 'データ保存: 許可済み';

  el.appendChild(child);
  assert.equal(el.children.length, 1);
  assert.ok(
    el.innerHTML.includes('データ保存: 許可済み'),
    'appendChild した内容が innerHTML に現れない（本物より緩い）',
  );

  el.innerHTML = '<p>別の内容</p>';
  assert.deepEqual(el.children, [], 'innerHTML の代入で children が消えていない（本物より緩い）');
  assert.equal(el.innerHTML, '<p>別の内容</p>');
});

test('init: 永続化の1行が案内の描画で消えない（描画が先、1行が後）', async () => {
  const { ctx, els } = createCtx();
  const result = init(ctx, viewWithPersist(() => Promise.resolve(false), browserView()));
  await result.persist;
  const html = els.installGate.innerHTML;
  assert.ok(html.includes('ホーム画面に追加'), '案内が消えている');
  assert.ok(html.includes('見えません'), '警告が消えている');
  assert.ok(html.includes(PERSIST_DENIED_TEXT), '永続化の1行が消えている');
  assert.equal(els.installGate.children.length, 1, '1行の数が1ではない');
});

// ---------------------------------------------------------------- init: 壊れた入力

test('init: ctx が壊れていても例外を投げない（後続モジュールの init を止めない）', () => {
  const broken = [
    undefined,
    null,
    {},
    { els: null },
    { els: 'x' },
    { els: {} },
    { els: { installGate: null, form: null, list: undefined } },
    { els: { installGate: {}, form: {} } },
  ];
  for (const ctx of broken) {
    const result = init(ctx, browserView());
    assert.equal(result.decision, 'block', `壊れた ctx で block にならなかった: ${JSON.stringify(ctx)}`);
  }
});

test('init: 一部の要素が setAttribute で例外を投げても、他の要素は隠される', () => {
  const { ctx, els } = createCtx();
  els.form.setAttribute = () => {
    throw new Error('setAttribute failed');
  };
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  // form 以外は hidden 属性が付く（最初に失敗した1件で打ち切られない。
  // toolsIcs は form より後ろなので、ここが早期離脱の検出点になる）
  for (const key of HIDDEN_EXPECTED.filter((key) => key !== 'form')) {
    assert.ok(els[key].hasAttribute('hidden'), `${key} が隠れていない（form の失敗で打ち切られた）`);
  }
  // 属性が付けられなかった form も、もう一段のインライン指定は効いている
  assert.ok(inlineHidden(els.form), 'setAttribute が失敗した要素にインライン指定が付いていない');
  // 5要素すべてがインラインでも隠れている
  assert.deepEqual(inlineHiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
  for (const key of MUST_STAY_VISIBLE) {
    assert.equal(els[key].hasAttribute('hidden'), false, `${key} が隠されている`);
  }
});

test('init: 一部の要素が style.setProperty で例外を投げても、hidden 属性と他要素は効く', () => {
  const { ctx, els } = createCtx();
  els.list.style.setProperty = () => {
    throw new Error('setProperty failed');
  };
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
  for (const key of HIDDEN_EXPECTED.filter((key) => key !== 'list')) {
    assert.ok(inlineHidden(els[key]), `${key} のインライン指定が付いていない`);
  }
});

test('init: style を持たない要素でも hidden 属性は付き、例外も出ない', () => {
  const { ctx, els } = createCtx();
  for (const key of HIDDEN_EXPECTED) delete els[key].style;
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
});

test('init: innerHTML の代入が例外を投げても hidden は付く（入力を先に止める）', () => {
  const { ctx, els } = createCtx();
  Object.defineProperty(els.installGate, 'innerHTML', {
    get() {
      return '';
    },
    set() {
      throw new Error('innerHTML failed');
    },
  });
  const result = init(ctx, browserView());
  assert.equal(result.decision, 'block');
  assert.deepEqual(hiddenKeys(els).sort(), [...HIDDEN_EXPECTED].sort());
});

// ---------------------------------------------------------------- ソースの静的検査

// 行コメント / ブロックコメントを除去する。文字列リテラル（' " `）の中は消さない。
// 注意: この除去器は正規表現リテラルを解釈しない。js/install-guide.js は正規表現リテラルを
// 使わない方針なので足りる（使い始めたらこの検査を見直す）。
function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (quote) {
      if (c === '\\') {
        out += c + (next ?? '');
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      out += c;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

test('stripComments: 除去器自身が正しく動く（コメントだけの出現を見逃さないため）', () => {
  assert.equal(stripComments('a; // navigator.standalone\nb;'), 'a; \nb;');
  assert.equal(stripComments('a; /* navigator.standalone */ b;'), 'a;  b;');
  assert.equal(stripComments('a; /* 複数\n行 */ b;'), 'a;  b;');
  // 文字列の中は消さない
  assert.ok(stripComments('const s = "x // navigator.standalone";').includes('navigator.standalone'));
  assert.ok(stripComments("const s = 'x /* keep */';").includes('keep'));
  assert.ok(stripComments('const s = `x // keep`;').includes('keep'));
  // エスケープされた引用符で状態が壊れない
  assert.ok(
    stripComments('const s = "a\\"b"; // navigator.standalone').includes('a\\"b'),
    'エスケープ処理が壊れている',
  );
  assert.equal(
    stripComments('const s = "a\\"b"; // navigator.standalone').includes('navigator.standalone'),
    false,
    'コメントが除去されていない',
  );
});

const CODE = stripComments(SOURCE);

test('js/install-guide.js: navigator.standalone と display-mode: standalone の両方で判定している（受け入れ条件4）', () => {
  // JavaScript の識別子・プロパティ名は大文字小文字を区別するのでそのまま照合する。
  // `.` の前後の空白は意味が変わらないので許容する。
  assert.match(CODE, /navigator\s*\.\s*standalone/, 'navigator.standalone の判定が無い');
  // メディアクエリは文字列なので引用符の種類（' " `）を問わず本文に現れればよい。
  // `:` の前後の空白はCSS側で意味が変わらないため許容する。
  assert.match(CODE, /display-mode\s*:\s*standalone/, 'display-mode: standalone の判定が無い');
  // コメント内だけに書いて済ませていないことを、除去前後の差で裏取りする
  assert.ok(SOURCE.includes('navigator.standalone'), '前提が崩れている');
});

test('js/install-guide.js: navigator.storage.persist を呼んでいる（受け入れ条件5）', () => {
  assert.match(
    CODE,
    /navigator\s*\.\s*storage\s*\.\s*persist/,
    'navigator.storage.persist の呼び出しが無い',
  );
});

test('js/install-guide.js: 隠す対象をコード上でも5キーだけ持っている', () => {
  for (const key of HIDDEN_EXPECTED) {
    assert.ok(CODE.includes(`'${key}'`), `コードに ${key} が無い`);
  }
  // 隠してはいけないキーを hidden の対象として書いていない
  for (const key of MUST_STAY_VISIBLE) {
    assert.equal(
      hiddenTargets().includes(key),
      false,
      `${key} が隠す対象に入っている`,
    );
  }
});

test('js/install-guide.js: node --check が通る（受け入れ条件8）', () => {
  execFileSync(process.execPath, ['--check', MODULE_PATH], { stdio: 'pipe' });
});

test('css/gate.css: 外部参照を書いていない（no-network の方針と同じ）', () => {
  const css = fs.readFileSync(path.join(ROOT, 'css', 'gate.css'), 'utf8');
  assert.ok(css.length > 0, 'css/gate.css が空');
  assert.equal(/https?:\/\//i.test(css), false, '外部スキームのURLがある');
  assert.equal(/@import/i.test(css), false, '@import がある');
  // 案内で使うクラスがCSS側に定義されている
  for (const cls of ['.gate', '.gate__warn', '.gate__persist']) {
    assert.ok(css.includes(cls), `${cls} の定義が無い`);
  }
  // hidden 属性が他モジュールの display 指定に負けないようにしている
  // （負けると「隠したのに入力できる」状態になるため、ここは消させない）
  assert.match(
    css,
    /\[hidden\][\s\S]*?display\s*:\s*none\s*!important/,
    'css/gate.css に [hidden] を display:none !important で効かせる指定が無い',
  );
});
