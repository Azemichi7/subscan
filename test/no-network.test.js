// T-001 受け入れ条件7: js/ + css/ + index.html に外部参照・通信の手段が無いことを機械的に確認する
//
// 位置づけ: 事故を捕まえる検査であり、意図的な難読化への防壁ではない（チケットの裁定に従う）
//
// 大文字小文字の扱いを対象ごとに変える理由:
//   - URLスキーム（HTTP://）・CSSの at-rule / url()・HTMLの属性名は大文字小文字を区別しないので i で照合する
//   - JavaScriptの識別子は区別するため、そのまま照合する（FETCH( や new WEBSOCKET() は
//     ReferenceError になり通信できないので、検出しなくても通信経路にならない）
// ファイル名による除外指定は作らない（名前を付けるだけで検査を回避できる経路を残さないため）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

const rel = (file) => path.relative(ROOT, file);
const readFile = (file) => fs.readFileSync(file, 'utf8');

// --- 共通（全対象） ---
// スキーム付きの外部URL。スキームは大文字小文字を区別しない
const EXTERNAL_SCHEME = /https?:\/\//i;
// 文字列リテラルの先頭のプロトコル相対URL（"// / '// / `//）
// 引用符と // の間に空白は許容しない（空白があるとURLの先頭ではなくなるうえ、
// JSの `const a = 'x' // コメント` を誤検出するため）
const QUOTED_PROTOCOL_RELATIVE = /["'`]\/\//;

function commonFindings(source) {
  const found = [];
  if (EXTERNAL_SCHEME.test(source)) found.push('http:// または https://');
  if (QUOTED_PROTOCOL_RELATIVE.test(source)) found.push('文字列リテラル先頭の //');
  return found;
}

// 値が外部を指すか（// / http:// / https://、前後の空白と大文字小文字を許容）
const isExternal = (value) => /^\s*(?:https?:)?\/\//i.test(value);

// --- js/ ---
// JavaScriptの識別子は大文字小文字を区別するので、そのまま照合する。
// fetch と ( の間の空白は許容する
const JS_FORBIDDEN = [
  [/\bfetch\s*\(/, 'fetch('],
  [/XMLHttpRequest/, 'XMLHttpRequest'],
  [/sendBeacon/, 'sendBeacon'],
  [/WebSocket/, 'WebSocket'],
  [/EventSource/, 'EventSource'],
];

// --- css/ ---
// at-rule 名・url() は大文字小文字を区別しない。空白・引用符の有無も許容する
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi;
const CSS_IMPORT = /@import\s+([^;]*)/gi;

// --- index.html ---
// 属性名を列挙せず、ファイル全体から外部URLパターンを探す。
// `=` `(` `,` の直後（空白を挟んでもよい）に // が来る形を拾う:
//   action=//x / url( //x ) / srcset="a 1x, //x 2x" / imagesrcset=//x
const HTML_PROTOCOL_RELATIVE = /[=(,]\s*\/\//;

function htmlFindings(source) {
  const found = commonFindings(source);
  if (HTML_PROTOCOL_RELATIVE.test(source)) found.push('属性値や url() の // 始まり');
  return found;
}

test('js/ 配下: 通信API・外部URLが含まれない', () => {
  const files = listFiles(path.join(ROOT, 'js'));
  assert.ok(files.length > 0, 'js/ に走査対象のファイルが1つもない（検査が空振りしている）');

  for (const file of files) {
    const source = readFile(file);
    assert.deepEqual(commonFindings(source), [], `${rel(file)} に外部URLが含まれている`);
    for (const [pattern, label] of JS_FORBIDDEN) {
      assert.ok(!pattern.test(source), `${rel(file)} に ${label} が含まれている`);
    }
  }
});

test('css/ 配下: @import / url() に外部URLが含まれない', () => {
  const files = listFiles(path.join(ROOT, 'css'));
  assert.ok(files.length > 0, 'css/ に走査対象のファイルが1つもない（検査が空振りしている）');

  for (const file of files) {
    const source = readFile(file);
    assert.deepEqual(commonFindings(source), [], `${rel(file)} に外部URLが含まれている`);

    for (const m of source.matchAll(CSS_URL)) {
      const value = m[1] ?? m[2] ?? m[3] ?? '';
      assert.ok(!isExternal(value), `${rel(file)} の url() が外部を参照している: ${value.trim()}`);
    }

    for (const m of source.matchAll(CSS_IMPORT)) {
      const value = m[1]
        .replace(/^url\(\s*/i, '')
        .replace(/\s*\)\s*$/, '')
        .replace(/^["']|["']$/g, '');
      assert.ok(!isExternal(value), `${rel(file)} の @import が外部を参照している: ${value.trim()}`);
    }
  }
});

test('index.html: ファイル全体に外部URLが含まれない', () => {
  const file = path.join(ROOT, 'index.html');
  const source = readFile(file);
  assert.ok(source.length > 0, 'index.html が空（検査が空振りしている）');

  // 検出器が生きていることの確認（属性名を列挙しない方式なので、空振りを別の形で担保する）
  const MUST_BE_DETECTED = [
    '<form action=//ex.test/p>',
    '<form action = //ex.test/p>',
    '<style>body{background:url(//ex.test/x.png)}</style>',
    '<style>@import url( //ex.test/a.css );</style>',
    '<link rel=preload imagesrcset=//ex.test/x.png>',
    '<img src="./a.png" srcset="./a.png 1x, //ex.test/b.png 2x">',
    '<img SRC="HTTPS://ex.test/x.png">',
  ];
  for (const sample of MUST_BE_DETECTED) {
    assert.ok(htmlFindings(sample).length > 0, `検出器が見逃している: ${sample}`);
  }

  assert.deepEqual(htmlFindings(source), [], 'index.html に外部URLが含まれている');
});
