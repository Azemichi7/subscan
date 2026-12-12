// T-001 受け入れ条件14: js/app.js の例外の隔離（initAll / failureText）を検証する
// initAll は DOM に触らない契約なので、偽モジュールの素のオブジェクトだけで検証できる
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  initAll,
  failureText,
  appendBootError,
  swFailureText,
  registerServiceWorker,
} from '../js/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');

// 呼ばれた順を記録する偽モジュールを作る。throwMessage を渡すとその message で throw する
function fakeModules(calls, throwNames = {}) {
  return ['a', 'b', 'c'].map((name) => ({
    name,
    init: (ctx) => {
      calls.push(name);
      if (name in throwNames) throw new Error(throwNames[name]);
      return undefined;
    },
  }));
}

test('initAll: 2番目が throw しても1番目と3番目の init が呼ばれる（順序も a → b → c）', () => {
  const calls = [];
  const ctx = { marker: 'ctx' };
  initAll(fakeModules(calls, { b: 'b が壊れた' }), ctx);
  assert.deepEqual(calls, ['a', 'b', 'c']);
});

test('initAll: ctx がそのまま各 init に渡る', () => {
  const received = [];
  const ctx = { marker: 'ctx' };
  const modules = ['a', 'b'].map((name) => ({ name, init: (arg) => received.push(arg) }));
  initAll(modules, ctx);
  assert.deepEqual(received, [ctx, ctx]);
});

test('initAll: 失敗したモジュールだけが failures に1件入る', () => {
  const calls = [];
  const result = initAll(fakeModules(calls, { b: 'b が壊れた' }), {});
  assert.deepEqual(result, { failures: [{ name: 'b', message: 'b が壊れた' }] });
});

test('initAll: 全モジュール正常なら failures は空配列、failureText([]) は空文字', () => {
  const calls = [];
  const result = initAll(fakeModules(calls), {});
  assert.deepEqual(result.failures, []);
  assert.deepEqual(calls, ['a', 'b', 'c']);
  assert.equal(failureText([]), '');
});

test('initAll: init が値を返しても failures は空（戻り値を使わない契約）', () => {
  const modules = [
    { name: 'a', init: () => ({ cleanup: () => {} }) },
    { name: 'b', init: () => 42 },
  ];
  assert.deepEqual(initAll(modules, {}).failures, []);
});

test('initAll: message を持たない値を throw しても文字列化して記録する', () => {
  const modules = [{ name: 'a', init: () => { throw 'ただの文字列'; } }];
  assert.deepEqual(initAll(modules, {}).failures, [{ name: 'a', message: 'ただの文字列' }]);
});

test('failureText: 2件失敗したら両方の name が文言に含まれる', () => {
  const calls = [];
  const { failures } = initAll(fakeModules(calls, { a: '壊れた1', c: '壊れた2' }), {});
  assert.equal(failures.length, 2);
  const text = failureText(failures);
  // 文言そのものは固定しない（表示文の変更で落ちないようにする）。name が出ていることだけを要求する
  assert.ok(text.includes('a'), `failureText に a が含まれない: ${text}`);
  assert.ok(text.includes('c'), `failureText に c が含まれない: ${text}`);
  assert.ok(text.length > 0);
});

test('js/app.js: 失敗を沈黙させない（bootErrors への代入・console.error・空でない catch）', () => {
  // (a) #boot-errors への表示
  assert.match(
    APP_SOURCE,
    /bootErrors[^=\n]*=\s*[^=]/,
    'els.bootErrors への代入が無い（失敗が画面に出ない）',
  );
  // failureText が定義だけで使われていない状態を防ぐ
  const failureTextUses = APP_SOURCE.match(/failureText/g) ?? [];
  assert.ok(
    failureTextUses.length >= 2,
    `failureText が使われていない（出現 ${failureTextUses.length} 回）`,
  );

  // (b) console.error
  assert.match(APP_SOURCE, /console\s*\.\s*error\s*\(/, 'console.error が無い（失敗が沈黙する）');

  // (c) 黙って飲み込む catch {} を禁止する
  const catchClauses = [
    ...APP_SOURCE.matchAll(/(?<!\.)\bcatch\s*(?:\(([^)]*)\))?\s*\{([\s\S]*?)\}/g),
  ];
  assert.ok(catchClauses.length > 0, 'catch 節が1つも無い（例外が隔離されていない）');
  for (const clause of catchClauses) {
    // コメントだけの catch も「黙って飲み込む」なので、コメントを落としてから中身を見る
    const body = clause[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.ok(
      body.trim().length > 0,
      '本体が空（またはコメントだけ）の catch がある（黙って飲み込む catch は禁止）',
    );
  }
});
// =====================================================================
// 受け入れ条件18: Service Worker の登録失敗を沈黙させない（裁定#85 / 裁定#44）
// =====================================================================

// 画面表示の差し替え口。渡した行をそのまま記録する
function displayRecorder() {
  const lines = [];
  return { lines, show: (line) => lines.push(line) };
}

// console の差し替え口
function loggerRecorder() {
  const calls = [];
  return { calls, error: (...args) => calls.push(args) };
}

// 本物の navigator.serviceWorker.register は Promise を返し、同じURLの再登録は同じ登録に潰れる。
// スタブは「何回・どのURLで呼ばれたか」を記録して、本物より緩くならないようにする（裁定#48）
function fakeNavigator(behaviour) {
  const calls = [];
  const nav = {
    serviceWorker: {
      register: (url) => {
        calls.push(url);
        return behaviour();
      },
    },
  };
  return { calls, nav };
}

const rejecting = (err) => fakeNavigator(() => Promise.reject(err));

test('registerServiceWorker: 登録の Promise が reject したら console.error と画面表示の両方が出る', async () => {
  const { calls, nav } = rejecting(new Error('登録できない'));
  const display = displayRecorder();
  const logger = loggerRecorder();

  await registerServiceWorker(nav, display.show, logger);

  // 登録は ./sw.js へちょうど1回（相対パス / ADR 0003。複数登録に増えても落ちる）
  assert.deepEqual(calls, ['./sw.js']);
  assert.ok(logger.calls.length >= 1, 'console.error が1件も出ていない（失敗が沈黙している）');
  assert.equal(display.lines.length, 1, `画面表示が1行でない: ${display.lines.length}`);
  assert.ok(
    display.lines[0].includes('登録できない'),
    `画面表示にエラーの message が無い: ${display.lines[0]}`,
  );
  assert.ok(
    display.lines[0].includes('オフライン'),
    `画面表示に影響の説明が無い: ${display.lines[0]}`,
  );
  // スタックは console のみ。画面にもスタックを出さない（裁定#44）
  assert.ok(
    !/\n\s*at\s/.test(display.lines[0]),
    `画面表示にスタックが混ざっている: ${display.lines[0]}`,
  );
  assert.ok(
    logger.calls[0].some((arg) => arg instanceof Error),
    'console.error にエラーそのもの（スタックを持つ値）が渡っていない',
  );
});

test('registerServiceWorker: register が同期で throw しても捕まえて表示する', () => {
  const { calls, nav } = fakeNavigator(() => {
    throw new Error('同期で壊れた');
  });
  const display = displayRecorder();
  const logger = loggerRecorder();

  const result = registerServiceWorker(nav, display.show, logger);

  assert.equal(result, null);
  assert.deepEqual(calls, ['./sw.js']);
  assert.equal(display.lines.length, 1);
  assert.ok(display.lines[0].includes('同期で壊れた'), display.lines[0]);
  assert.ok(logger.calls.length >= 1, 'console.error が1件も出ていない');
});

test('registerServiceWorker: message を持たない値が reject されても文字列化して表示する', async () => {
  const { nav } = rejecting('ただの文字列');
  const display = displayRecorder();
  const logger = loggerRecorder();

  await registerServiceWorker(nav, display.show, logger);

  assert.equal(display.lines.length, 1);
  assert.ok(display.lines[0].includes('ただの文字列'), display.lines[0]);
  assert.ok(logger.calls.length >= 1);
});

test('registerServiceWorker: 登録が成功したら画面にも console にも何も出ない（通るべきケース）', async () => {
  const { calls, nav } = fakeNavigator(() => Promise.resolve({ scope: './' }));
  const display = displayRecorder();
  const logger = loggerRecorder();

  await registerServiceWorker(nav, display.show, logger);

  assert.deepEqual(calls, ['./sw.js']);
  assert.deepEqual(display.lines, [], `成功したのに画面へ出ている: ${display.lines.join(' | ')}`);
  assert.deepEqual(logger.calls, [], '成功したのに console.error が出ている');
});

test('registerServiceWorker: serviceWorker が無い環境では何もせず throw しない', () => {
  // 4変形: navigator 自体が無い / serviceWorker が null / serviceWorker に register が無い / register が関数でない
  const variants = [null, { serviceWorker: null }, { serviceWorker: {} }, { serviceWorker: { register: 'x' } }];
  for (const nav of variants) {
    const display = displayRecorder();
    const logger = loggerRecorder();
    let result;
    assert.doesNotThrow(() => {
      result = registerServiceWorker(nav, display.show, logger);
    }, `serviceWorker が無い環境で throw した: ${JSON.stringify(nav)}`);
    assert.equal(result, null);
    assert.deepEqual(display.lines, [], `何もしないはずなのに画面へ出ている: ${JSON.stringify(nav)}`);
    assert.deepEqual(logger.calls, [], `何もしないはずなのに console へ出ている: ${JSON.stringify(nav)}`);
  }

  // Node の既定 navigator（serviceWorker を持たない）でも、引数なしで呼んで落ちない
  assert.doesNotThrow(() => registerServiceWorker(), '既定引数のまま呼ぶと throw する');
});

test('registerServiceWorker: register が Promise でない値を返しても throw しない', () => {
  const { nav } = fakeNavigator(() => undefined);
  const display = displayRecorder();
  const logger = loggerRecorder();
  assert.doesNotThrow(() => registerServiceWorker(nav, display.show, logger));
  assert.deepEqual(display.lines, []);
});

test('registerServiceWorker: 既定の logger は console.error（差し替えて確認）', async () => {
  const { nav } = rejecting(new Error('既定の logger を見る'));
  const display = displayRecorder();
  const seen = [];
  const original = console.error;
  console.error = (...args) => seen.push(args);
  try {
    await registerServiceWorker(nav, display.show);
  } finally {
    console.error = original;
  }
  assert.ok(seen.length >= 1, '既定の logger が console.error に繋がっていない');
  assert.equal(display.lines.length, 1);
});

test('registerServiceWorker: 既定の表示先は #boot-errors（document を差し替えて確認）', async () => {
  const el = { textContent: '既にある行' };
  const askedIds = [];
  const { nav } = rejecting(new Error('既定の表示先を見る'));
  const logger = loggerRecorder();

  const hadDocument = 'document' in globalThis;
  const original = globalThis.document;
  globalThis.document = {
    getElementById: (id) => {
      askedIds.push(id);
      return id === 'boot-errors' ? el : null;
    },
  };
  try {
    // 第2引数を渡さない = 既定の表示経路
    await registerServiceWorker(nav, undefined, logger);
  } finally {
    if (hadDocument) globalThis.document = original;
    else delete globalThis.document;
  }

  assert.deepEqual(askedIds, ['boot-errors'], `引いた id が #boot-errors でない: ${askedIds.join(',')}`);
  assert.ok(el.textContent.startsWith('既にある行'), `既にある表示が消えた: ${el.textContent}`);
  assert.ok(el.textContent.includes('既定の表示先を見る'), el.textContent);
});

test('swFailureText: 影響の説明と message を含み、message が取れなくても空文字にならない', () => {
  const withMessage = swFailureText(new Error('壊れた理由'));
  assert.ok(withMessage.includes('オフライン'), withMessage);
  assert.ok(withMessage.includes('壊れた理由'), withMessage);
  // 4変形: Error / 文字列 / message の無いオブジェクト / undefined
  for (const value of [new Error('x'), '文字列', {}, undefined]) {
    const text = swFailureText(value);
    assert.ok(text.length > 0, `空文字を返した: ${String(value)}`);
    assert.ok(text.includes('オフライン'), text);
  }
});

test('appendBootError: 既にある表示を消さずに書き足す', () => {
  const before = '初期化に失敗した機能があります: ui-list（この機能は使えません）';
  const el = { textContent: before };

  const after = appendBootError('追記する行', el);

  assert.ok(after.startsWith(before), `既にある表示が消えた: ${after}`);
  assert.ok(after.includes('追記する行'), after);
  assert.equal(after, `${before}\n追記する行`, '区切りが入らず行が繋がっている');
  assert.equal(el.textContent, after, '要素に書き戻していない');

  // 2回目を足しても1回目が残る
  const twice = appendBootError('さらに追記', el);
  assert.ok(twice.startsWith(before), twice);
  assert.ok(twice.includes('追記する行'), twice);
  assert.ok(twice.includes('さらに追記'), twice);
});

test('appendBootError: 空の要素には行だけを入れる（先頭に区切りを付けない）', () => {
  const el = { textContent: '' };
  assert.equal(appendBootError('1行目', el), '1行目');
  assert.equal(el.textContent, '1行目');
});

test('appendBootError: 行が空、または要素が無いときは何も変えない', () => {
  const el = { textContent: '元の表示' };
  assert.equal(appendBootError('', el), '');
  assert.equal(el.textContent, '元の表示', '空の行で既存の表示を壊した');
  assert.equal(appendBootError('行', null), '');
  assert.equal(appendBootError('行', undefined), '');
});

test('registerServiceWorker: initAll の失敗表示を上書きしない（boot と同じ順序で通す）', async () => {
  const el = { textContent: '' };
  const { failures } = initAll(fakeModules([], { b: 'b が壊れた' }), {});

  // boot の同期部分と同じ代入
  el.textContent = failureText(failures);
  const initLine = el.textContent;
  assert.ok(initLine.includes('b'), `initAll の失敗表示が作れていない: ${initLine}`);

  // そのあとに（非同期で）Service Worker の登録が失敗する
  const { nav } = rejecting(new Error('登録できない'));
  await registerServiceWorker(nav, (line) => appendBootError(line, el), loggerRecorder());

  assert.ok(
    el.textContent.startsWith(initLine),
    `初期化失敗の表示が消えた（上書きしている）: ${el.textContent}`,
  );
  assert.ok(el.textContent.includes('登録できない'), el.textContent);
});

// --- 静的検査（条件18 / コメント除去後の本文に空の catch が無いこと） ---

// コメントと文字列リテラルの中身を落とす。
// 理由: 裁定や旧実装の形をコメントに書き残せるようにするため（条件18 は「コメント除去後」を指定）。
// 限界: 正規表現リテラルは扱わない（js/app.js は正規表現リテラルを持たない。持ったら下の空振り検査が落ちる）
function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (two === '/*') {
      i += 2;
      while (i < source.length && source.slice(i, i + 2) !== '*/') {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      out += ch;
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') i += 1;
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// 空の catch の4系統。`.catch` は lookbehind で catch 節と区別する
const EMPTY_CATCH_PATTERNS = [
  [/(?<!\.)\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/, '空の catch 節'],
  [/\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*\}\s*\)/, '空のアロー関数を渡した .catch'],
  [/\.catch\s*\(\s*function\s*[\w$]*\s*\([^)]*\)\s*\{\s*\}\s*\)/, '空の function 式を渡した .catch'],
  // 受け皿の形を変えて沈黙させる経路（.then の第2引数など）も塞ぐ歯止め
  [/(?:=>|\bfunction\s*[\w$]*\s*\([^)]*\))\s*\{\s*\}/, '空の関数本体'],
];

function emptyCatchFindings(source) {
  const body = stripCommentsAndStrings(source);
  return EMPTY_CATCH_PATTERNS.filter(([pattern]) => pattern.test(body)).map(([, label]) => label);
}

test('静的検査の検出器: 空の catch の各変形を検出し、コメント・文字列の中では誤検出しない', () => {
  const MUST_BE_DETECTED = [
    // catch 節: 引数あり / 引数なし / 空白なし / 改行だけ / コメントだけ（2形）
    'try { x(); } catch (e) {}',
    'try { x(); } catch {}',
    'try{x();}catch(e){}',
    'try { x(); } catch (e) {\n\n}',
    'try { x(); } catch (e) { /* 無視する */ }',
    'try { x(); } catch (e) { // 無視する\n}',
    // .catch(アロー): 引数なし / 空白なし / 括弧なしの引数 / 空白多め
    "r.register('./sw.js').catch(() => {});",
    "r.register('./sw.js').catch(()=>{});",
    "r.register('./sw.js').catch(e => {});",
    "r.register('./sw.js').catch( (e) => { } );",
    // .catch(function 式): 無名 / 空白なし / 名前つき
    "r.register('./sw.js').catch(function () {});",
    "r.register('./sw.js').catch(function(e){});",
    "r.register('./sw.js').catch(function noop () {});",
    // 受け皿を .then の第2引数に移した形
    "r.register('./sw.js').then(r2 => r2, () => {});",
  ];
  for (const sample of MUST_BE_DETECTED) {
    assert.ok(
      emptyCatchFindings(sample).length > 0,
      `検出器が見逃している: ${JSON.stringify(sample)}`,
    );
  }

  const MUST_NOT_BE_DETECTED = [
    'try { x(); } catch (e) { report(e); }',
    "r.register('./sw.js').catch(report);",
    "r.register('./sw.js').catch((e) => report(e));",
    "r.register('./sw.js').catch(function (e) { report(e); });",
    // コメント・文字列の中の記述で誤ヒットしないこと（裁定#63 の線引き）
    '// 旧実装は .catch(() => {}) で黙って捨てていた',
    '/* catch (e) {} と書くと沈黙する */ try { x(); } catch (e) { report(e); }',
    'const sample = ".catch(() => {})";',
  ];
  for (const sample of MUST_NOT_BE_DETECTED) {
    assert.deepEqual(
      emptyCatchFindings(sample),
      [],
      `誤検出している: ${JSON.stringify(sample)}`,
    );
  }
});

test('js/app.js: 本文（コメント除去後）に空の catch が1つも無い', () => {
  const body = stripCommentsAndStrings(APP_SOURCE);

  // 空振り防止: 走査器が本文を食べていないこと / コメントは落ちていること
  assert.ok(
    body.includes('export function registerServiceWorker'),
    '走査器が本文を壊している（検査が空振りしている）',
  );
  assert.ok(/(?<!\.)\bcatch\b/.test(body), 'catch 節が1つも残っていない（検査が空振りしている）');
  assert.ok(!body.includes('裁定'), 'コメントが落ちていない（コメント除去が効いていない）');

  assert.deepEqual(
    emptyCatchFindings(APP_SOURCE),
    [],
    'js/app.js に黙って飲み込む形が残っている（裁定#44 / 条件18）',
  );
});

test('js/app.js: boot が registerServiceWorker を既定引数で呼ぶ', () => {
  const body = stripCommentsAndStrings(APP_SOURCE);
  assert.match(
    body,
    /registerServiceWorker\(\s*\)/,
    'boot から registerServiceWorker() が呼ばれていない（直しが本番経路に繋がっていない）',
  );
  const uses = body.match(/registerServiceWorker/g) ?? [];
  assert.ok(uses.length >= 2, `registerServiceWorker が定義だけで使われていない（出現 ${uses.length} 回）`);
  // 登録の失敗を捨てる旧実装が戻っていないこと
  assert.ok(
    !/\.register\s*\([^)]*\)\s*\.catch/.test(body) || /\.catch\s*\(\s*report\s*\)/.test(body),
    'register の結果を素の .catch で受けている（表示と console を経由していない）',
  );
});
