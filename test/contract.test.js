// T-001: 以降のチケットが前提にする「器」の契約テスト
//
// 検査を書くときの共通方針（毎ラウンド同じ種類の穴が出たため固定する）:
//   - HTMLのタグ名・属性名は大文字小文字を区別しないので、そこは i フラグで照合する
//   - id の「値」はブラウザが区別するので、値は大文字小文字をそのまま照合する
//   - `=` の前後の空白、引用符の有無（" / ' / バッククォート / なし）は常に許容して抽出する
//   - パスは「./ 始まりでなければ失敗」という形にして、/ ・// ・http(s):// をまとめて落とす
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

const REQUIRED_IDS = [
  'boot-errors',
  'install-gate',
  'backup-banner',
  'totals',
  'alerts',
  'list',
  'form',
  'tools-backup',
  'tools-ics',
];

const CSS_FILES = [
  'base.css',
  'form.css',
  'list.css',
  'gate.css',
  'backup.css',
  'totals.css',
  'ics.css',
];

// store.js は createStore、それ以外は init を export する
const JS_MODULES = [
  ['model.js', 'init'],
  ['dates.js', 'init'],
  ['store.js', 'createStore'],
  ['ui-form.js', 'init'],
  ['ui-list.js', 'init'],
  ['install-guide.js', 'init'],
  ['backup.js', 'init'],
  ['totals.js', 'init'],
  ['ics.js', 'init'],
];

// 属性名 id は大文字小文字を区別しない（ID= / Id=）が、値は区別する。
// `=` の前後の空白と、引用符あり/なしの3形を許容する。
const idPattern = (id) => new RegExp(`\\b[iI][dD]\\s*=\\s*(?:"${id}"|'${id}'|${id}\\b)`, 'g');

// src / href の値を引用符あり/なしの3形で抽出する。属性名は大文字小文字を区別しない。
const ATTR_VALUE = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+))/gi;

test('index.html: 必須idが9個すべて、それぞれちょうど1回現れる', () => {
  const html = read('index.html');
  // 必須idは T-001 が固定した契約なので個数も完全一致で縛る（裁定#54）。
  // この行が無いと、REQUIRED_IDS から1つ消す変異が検出できない
  assert.equal(REQUIRED_IDS.length, 9, '必須idの個数が9ではない');
  for (const id of REQUIRED_IDS) {
    const matches = html.match(idPattern(id)) ?? [];
    assert.equal(matches.length, 1, `id="${id}" の出現回数が 1 ではない: ${matches.length}`);
  }
});

test('index.html: 必須idの出現順序が規定どおり', () => {
  const html = read('index.html');
  const positions = REQUIRED_IDS.map((id) => {
    const m = idPattern(id).exec(html);
    return m ? m.index : -1;
  });
  for (const [i, pos] of positions.entries()) {
    assert.ok(pos >= 0, `id="${REQUIRED_IDS[i]}" が見つからない`);
  }
  const sorted = [...positions].sort((a, b) => a - b);
  assert.deepEqual(positions, sorted, 'id の出現順序が規定と違う');
});

test('index.html: すべての src= / href= が ./ 始まりの相対パス', () => {
  const html = read('index.html');
  const values = [...html.matchAll(ATTR_VALUE)].map((m) => m[1] ?? m[2] ?? m[3]);
  assert.ok(values.length > 0, 'src= / href= が1つも見つからない（抽出に失敗している）');
  for (const value of values) {
    assert.ok(
      value.startsWith('./'),
      `./ 始まりでないパスがある: ${value}（GitHub Pages のサブパス配信で壊れる）`,
    );
  }
});

test('index.html: 読み込むスクリプトは ./js/app.js の1本だけ', () => {
  const html = read('index.html');
  // src なしのインラインスクリプトも許さないので、まず script タグ自体の本数を数える
  // タグ名は大文字小文字を区別しない（<SCRIPT> / <Script> もブラウザは実行する）
  const tags = html.match(/<script\b/gi) ?? [];
  assert.equal(tags.length, 1, `script タグの本数が 1 ではない: ${tags.length}`);
  const scripts = [
    ...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+))/gi),
  ].map((m) => m[1] ?? m[2] ?? m[3]);
  assert.deepEqual(scripts, ['./js/app.js']);
});

test('js/: 9モジュールが規定の関数を export している', async () => {
  for (const [file, exportName] of JS_MODULES) {
    const full = path.join(ROOT, 'js', file);
    assert.ok(fs.existsSync(full), `js/${file} が存在しない`);
    const mod = await import(pathToFileURL(full).href);
    assert.equal(
      typeof mod[exportName],
      'function',
      `js/${file} が ${exportName} を関数として export していない`,
    );
  }
});

test('package.json: 依存は1つも宣言されていない', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal('dependencies' in pkg, false, 'dependencies キーが存在する');
  assert.equal('devDependencies' in pkg, false, 'devDependencies キーが存在する');
});

test('node_modules が存在しない', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false);
});

test('css/: 規定の7ファイルが存在する', () => {
  for (const file of CSS_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, 'css', file)), `css/${file} が存在しない`);
  }
});

test('.gitignore: 指定の4行があり、*.json という行はない', () => {
  const lines = read('.gitignore').split(/\r?\n/).map((line) => line.trim());
  for (const needed of ['subscan-backup-*.json', 'subscan-*.ics', '/data/', '_backup/']) {
    assert.ok(lines.includes(needed), `.gitignore に ${needed} がない`);
  }
  assert.equal(
    lines.includes('*.json'),
    false,
    '*.json は広すぎる（package.json / manifest.webmanifest が追跡対象から外れる）',
  );
});

test('test/: すべての .js が <名前>.test.js で、既知の2ファイルが存在する', () => {
  const testDir = path.join(ROOT, 'test');
  // 「JSファイルかどうか」は安全側に倒して大文字小文字を無視して拾う（helper.JS も対象にする）
  const jsFiles = listFiles(testDir).filter((file) => /\.js$/i.test(file));
  assert.ok(jsFiles.length > 0, 'test/ に .js が1つもない（検査が空振りしている）');

  for (const file of jsFiles) {
    // テストコマンドの glob は小文字の test/**/*.test.js なので、綴りも小文字で厳密に要求する
    assert.ok(
      /\.test\.js$/.test(path.basename(file)),
      `${path.relative(ROOT, file)} は <名前>.test.js ではない（glob から外れ、実行されないまま緑になる）`,
    );
  }

  for (const known of ['contract.test.js', 'no-network.test.js']) {
    assert.ok(fs.existsSync(path.join(testDir, known)), `test/${known} が存在しない`);
  }
});

// 表示名。変更するときは index.html の <title> と <h1> の両方と、この定数を一緒に変える
const APP_NAME = 'サブスク台帳';

test('index.html: <title> と <h1> が一致し、表示名と同じ', () => {
  const html = read('index.html');

  // タグ名は大文字小文字を区別しない。属性付き（<h1 class="x">）も許容し、
  // 入れ子のタグを除いたテキストを前後の空白を落として比べる
  const pickText = (tag) => {
    const matches = [
      ...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'gi')),
    ];
    assert.equal(matches.length, 1, `<${tag}> の数が 1 ではない: ${matches.length}`);
    return matches[0][1].replace(/<[^>]*>/g, '').trim();
  };

  const title = pickText('title');
  const h1 = pickText('h1');

  assert.equal(title, h1, `<title>（${title}）と <h1>（${h1}）が一致しない`);
  assert.equal(title, APP_NAME, `表示名が ${APP_NAME} ではない: ${title}`);
});

// --- 条件15〜17: 「隠したのに入力できる」を作れないことの機械的な歯止め（裁定#53） ---
// 責務の所有は T-008（css/gate.css）だが、走査対象が css/ 全体と index.html なので検査は T-001 が持つ。
// CSSのプロパティ名・キーワード・属性セレクタ名は大文字小文字を区別しないので i で照合する。
// id セレクタは要素の id と同じ綴りでしか当たらないため、そこは区別したまま照合する。

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const cssFilesExcept = (excluded) =>
  fs
    .readdirSync(path.join(ROOT, 'css'))
    .filter((name) => name.endsWith('.css') && name !== excluded);

test('css/: gate.css 以外に [hidden] の定義が無い', () => {
  const files = cssFilesExcept('gate.css');
  assert.ok(files.length > 0, 'css/ に gate.css 以外の .css が無い（検査が空振りしている）');

  for (const name of files) {
    const css = stripCssComments(read(path.join('css', name)));
    assert.ok(
      !/\[\s*hidden\s*[\]~^$*|=]/i.test(css),
      `css/${name} が [hidden] を定義している（定義場所は css/gate.css だけ）`,
    );
  }
});

test('css/: 必須id9個のセレクタに display を !important で指定していない', () => {
  const files = cssFilesExcept(null);
  assert.ok(files.length > 0, 'css/ に .css が無い（検査が空振りしている）');

  for (const name of files) {
    const css = stripCssComments(read(path.join('css', name)));
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const hit = REQUIRED_IDS.find((id) => new RegExp(`#${id}(?![\\w-])`).test(selector));
      if (!hit) continue;
      assert.ok(
        !/\bdisplay\s*:[^;]*!\s*important/i.test(body),
        `css/${name} が #${hit} に display を !important で指定している`
          + '（[hidden] の打ち消しになり「隠したのに入力できる」状態が作れる）',
      );
    }
  }
});

test('index.html: ./css/gate.css を stylesheet として読み込んでいる', () => {
  const html = read('index.html');
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>"'=]+))`, 'i'));
    return m ? (m[1] ?? m[2] ?? m[3]) : '';
  };
  const found = links.some(
    (tag) => attr(tag, 'href') === './css/gate.css' && /\bstylesheet\b/i.test(attr(tag, 'rel')),
  );
  assert.ok(found, 'index.html が ./css/gate.css を読み込んでいない（[hidden] の定義が消える）');
});
