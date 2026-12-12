// T-003: ホーム画面に追加できる状態（manifest / Service Worker / アイコン / 公開手順）の検査
//
// 検査を書くときの共通方針（T-001 と同じ。毎ラウンド同じ種類の穴が出たため固定する）:
//   1) 大文字小文字 … 「言語・仕様が区別するか」で線引きする
//      - JSONのキー（start_url 等）はブラウザが区別するので、そのまま厳密に照合する
//      - HTMLのタグ名（<TITLE> / <Title>）は区別しないので i フラグで照合し、
//        表示名そのもの（<title> のテキスト / manifest の name）は値なので区別して完全一致で比べる
//      - URLスキーム（HTTP:// / HttpS://）は区別しないので i フラグで照合する
//      - manifest の sizes / type（MIMEタイプ）は仕様上 ASCII 大文字小文字を区別しないので、
//        小文字に正規化してから照合する（192X192 も 192x192 と同じものとして数える）
//      - JavaScriptの識別子（importScripts）は区別するので、そのまま照合する。
//        IMPORTSCRIPTS( は ReferenceError になり実行経路にならないため検出不要
//   2) 空白の有無 … `=` の前後、`(` の後、sizes の前後空白を常に許容する。
//      文字列リテラル先頭の空白も許容する（URLパーサは先頭の空白を捨てるため、
//      " //ex.test/a" は実際にプロトコル相対URLとして解決される）
//   3) 引用符の有無と種類 … " / ' / バッククォート の3種をすべて許容して抽出する
//   4) パスの形 … 「./ 始まりでなければ失敗」という形にして、/ ・// ・http(s):// をまとめて落とす
//
// 外部URL検査の対象は sw.js と tools/ 配下。ここは T-001 の no-network.test.js の
// 走査パス（js/ / css/ / index.html）に含まれないため、この検査が唯一の歯止めになる。
// ファイル名による除外指定は作らない（名前を付けるだけで検査を回避できる経路を残さないため）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');
const readBytes = (relPath) => fs.readFileSync(path.join(ROOT, relPath));
const exists = (relPath) => fs.existsSync(path.join(ROOT, relPath));

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICON_SIZES = [
  ['icons/icon-180.png', 180],
  ['icons/icon-192.png', 192],
  ['icons/icon-512.png', 512],
];

// 表示名はPO判断で「サブスク台帳」に確定（2026-11-24）。このファイルでの定義はここ1箇所だけにする。
// 変更するときは index.html の <title> / <h1>、manifest の name / short_name、
// test/contract.test.js の APP_NAME を同時に変える（受け入れ条件2-b と T-001 の条件13 が機械的に縛る）
const APP_NAME = 'サブスク台帳';

// ---------------------------------------------------------------- manifest

const manifest = () => JSON.parse(read('manifest.webmanifest'));

test('manifest.webmanifest: JSON として読め、起動に必要なキーが確定値になっている', () => {
  const m = manifest();
  assert.equal(m.start_url, './');
  assert.equal(m.scope, './');
  assert.equal(m.display, 'standalone');
  assert.equal(m.lang, 'ja');
});

test('manifest.webmanifest: 表示名と配色が確定値になっている', () => {
  const m = manifest();
  assert.equal(m.name, APP_NAME);
  assert.equal(m.background_color, '#1f2937');
  assert.equal(m.theme_color, '#1f2937');
});

// 受け入れ条件2-b（2026-11-24 追加）: 表示名が <title> / <h1> / manifest の3箇所でずれる事故を塞ぐ。
// <h1> と <title> の一致は T-001 の contract.test.js が見るので、ここでは manifest と <title> を突き合わせる。
test('manifest.webmanifest: name が <title> と完全一致し、short_name が name の短縮形になっている', () => {
  const html = read('index.html');
  // タグ名は大文字小文字を区別しない（<TITLE> もブラウザは同じに扱う）。
  // 属性付き（<title id=x>）と、閉じタグの > の前の空白（</title >）も許容する
  const matches = [...html.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi)];
  assert.equal(matches.length, 1, `<title> の数が 1 ではない: ${matches.length}`);
  // 入れ子のタグを除き、前後の空白を落としたテキストで比べる
  const title = matches[0][1].replace(/<[^>]*>/g, '').trim();
  assert.ok(title.length > 0, '<title> が空（検査が空振りしている）');

  const m = manifest();
  assert.equal(typeof m.name, 'string', 'name が文字列でない');
  assert.equal(typeof m.short_name, 'string', 'short_name が文字列でない');

  // manifest仕様は name / short_name の前後空白を落として解釈するので、こちらも落としてから比べる。
  // 表示名は「値」なので大文字小文字はそのまま照合する（完全一致）
  const name = m.name.trim();
  assert.equal(name, title, `manifest の name（${name}）が <title>（${title}）と一致しない`);

  // short_name は name と同じか、name の部分文字列。iOSのホーム画面ラベル用の短い別名を許しつつ、
  // 旧称の取り残し（name に含まれない文字列）は部分文字列にならないので検出できる
  const shortName = m.short_name.trim();
  assert.ok(shortName.length > 0, 'short_name が空');
  // 「12文字以内」はコードポイントで数える（JSの .length は絵文字などを2と数えるため）
  assert.ok(
    [...shortName].length <= 12,
    `short_name が12文字を超えている: ${shortName}（${[...shortName].length}文字）`,
  );
  assert.ok(
    name.includes(shortName),
    `short_name（${shortName}）が name（${name}）の部分文字列でない`,
  );
});

test('manifest.webmanifest: icons に 192x192 と 512x512 のPNGが各1つ、src は全て ./ 始まり', () => {
  const m = manifest();
  assert.ok(Array.isArray(m.icons), 'icons が配列でない');
  assert.ok(m.icons.length > 0, 'icons が空（検査が空振りしている）');

  for (const icon of m.icons) {
    assert.equal(typeof icon.src, 'string', `src が文字列でない: ${JSON.stringify(icon)}`);
    // ./ 以外（/ ・// ・http(s):// ・裸の相対パス）はすべて落とす。
    // GitHub Pages はリポジトリ名のサブパス配信なので、./ でないと壊れる
    assert.ok(icon.src.startsWith('./'), `./ 始まりでない src がある: ${icon.src}`);
    assert.ok(exists(icon.src.slice(2)), `src の実ファイルが無い: ${icon.src}`);
  }

  // sizes は空白区切りのリスト、MIMEタイプと合わせて大文字小文字を区別しない仕様
  const countBySize = (wanted) =>
    m.icons.filter((icon) => {
      const tokens = String(icon.sizes ?? '').trim().toLowerCase().split(/\s+/);
      const type = String(icon.type ?? '').trim().toLowerCase();
      return tokens.includes(wanted) && type === 'image/png';
    }).length;

  assert.equal(countBySize('192x192'), 1, '192x192 のPNGエントリがちょうど1つではない');
  assert.equal(countBySize('512x512'), 1, '512x512 のPNGエントリがちょうど1つではない');

  // purpose は指定しない（チケットの確定値）
  for (const icon of m.icons) {
    assert.equal('purpose' in icon, false, `purpose が指定されている: ${icon.src}`);
  }
});

// ---------------------------------------------------------------- icons

test('icons/: 3ファイルがPNG署名を持ち、IHDRの幅と高さが規定どおり', () => {
  for (const [relPath, size] of ICON_SIZES) {
    assert.ok(exists(relPath), `${relPath} が存在しない`);
    const bytes = readBytes(relPath);

    assert.ok(bytes.length > 8 + 25, `${relPath} が短すぎる（IHDRまで読めない）`);
    assert.deepEqual(
      bytes.subarray(0, 8),
      PNG_SIGNATURE,
      `${relPath} の先頭8バイトがPNG署名ではない`,
    );
    // 8..12 = IHDRの長さ, 12..16 = 'IHDR', 16..20 = 幅, 20..24 = 高さ
    assert.equal(bytes.subarray(12, 16).toString('latin1'), 'IHDR', `${relPath} の最初のチャンクがIHDRでない`);
    assert.equal(bytes.readUInt32BE(16), size, `${relPath} の幅が ${size} でない`);
    assert.equal(bytes.readUInt32BE(20), size, `${relPath} の高さが ${size} でない`);
  }
});

// ---------------------------------------------------------------- sw.js の PRECACHE

// PRECACHE 配列の中の文字列を、引用符3種すべてから抽出する（`=` 前後と改行・空白は許容）
const QUOTED = /"([^"]*)"|'([^']*)'|`([^`]*)`/g;

function precachePaths() {
  const source = read('sw.js');
  const decl = /\bPRECACHE\s*=\s*\[/.exec(source);
  assert.ok(decl, 'sw.js に PRECACHE 配列の宣言が見つからない');
  const open = decl.index + decl[0].length - 1;
  const close = source.indexOf(']', open);
  assert.ok(close > open, 'sw.js の PRECACHE 配列が閉じていない');
  const block = source.slice(open + 1, close);
  assert.equal(block.includes('['), false, 'PRECACHE 配列に入れ子の [ がある（抽出が壊れる）');
  return [...block.matchAll(QUOTED)].map((m) => m[1] ?? m[2] ?? m[3]);
}

test('sw.js: PRECACHE の全パスに実ファイルがある（1つでも欠けたら失敗する）', () => {
  const paths = precachePaths();
  assert.ok(paths.length > 1, 'PRECACHE から1件以下しか抽出できていない（検査が空振りしている）');

  for (const entry of paths) {
    assert.ok(entry.startsWith('./'), `./ 始まりでないパスがある: ${entry}`);
    // './' はディレクトリのインデックス（index.html）を指す
    const target = entry === './' ? 'index.html' : entry.slice(2);
    assert.ok(exists(target), `PRECACHE のパスに対応する実ファイルが無い: ${entry}`);
    assert.ok(fs.statSync(path.join(ROOT, target)).isFile(), `ファイルではない: ${entry}`);
  }
});

test('sw.js: 配信する静的ファイルが PRECACHE に全件入っている（オフライン起動の前提）', () => {
  const paths = new Set(precachePaths());
  const required = ['./', './index.html', './manifest.webmanifest'];
  for (const entry of required) {
    assert.ok(paths.has(entry), `PRECACHE に ${entry} が無い`);
  }

  for (const dir of ['css', 'js', 'icons']) {
    const files = listFiles(path.join(ROOT, dir));
    assert.ok(files.length > 0, `${dir}/ に走査対象のファイルが1つもない（検査が空振りしている）`);
    for (const file of files) {
      const entry = './' + path.relative(ROOT, file).split(path.sep).join('/');
      assert.ok(paths.has(entry), `${entry} が PRECACHE に列挙されていない（オフラインで欠ける）`);
    }
  }
});

// ---------------------------------------------------------------- 外部通信経路が無いこと

// コメントを空白に置き換える（文字列リテラルの中の // は残す）。
// 対象2ファイルには正規表現リテラルを書かない方針なので、/ の扱いはコメント判定だけで足りる。
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          out += source[i] + (source[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += source[i];
        const closed = source[i] === ch;
        i += 1;
        if (closed) break;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// スキームは大文字小文字を区別しない
const EXTERNAL_SCHEME = /https?:\/\//i;
// 引用符の直後の // （T-001 と同じ形。行コメントを誤検出しない）
const QUOTED_PROTOCOL_RELATIVE = /["'`]\/\//;
// 引用符の後に空白を挟む形。コメントを剥がしてから使う
// （URLパーサは先頭の空白を捨てるので " //ex.test/a" も外部を指す）
const QUOTED_PROTOCOL_RELATIVE_WS = /["'`]\s*\/\//;
// JavaScriptの識別子なので大文字小文字はそのまま照合する。呼び出し形（( の有無・前後の空白）を問わず
// 識別子そのものを禁止する（受け入れ条件6の文言どおり「含まれない」を厳密に取る）
const IMPORT_SCRIPTS = /importScripts/;

function externalFindings(source) {
  const found = [];
  const code = stripComments(source);
  if (EXTERNAL_SCHEME.test(source)) found.push('http:// または https://');
  if (QUOTED_PROTOCOL_RELATIVE.test(source) || QUOTED_PROTOCOL_RELATIVE_WS.test(code)) {
    found.push('文字列リテラル先頭の //');
  }
  if (IMPORT_SCRIPTS.test(source)) found.push('importScripts');
  return found;
}

function scannedFiles() {
  const files = [path.join(ROOT, 'sw.js'), ...listFiles(path.join(ROOT, 'tools'))];
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'make-icons.js')), 'tools/make-icons.js が存在しない');
  return files;
}

test('sw.js / tools/: 外部URL・importScripts が含まれない', () => {
  const files = scannedFiles();
  assert.ok(files.length >= 2, '走査対象が足りない（検査が空振りしている）');

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.ok(source.length > 0, `${path.relative(ROOT, file)} が空（検査が空振りしている）`);
    assert.deepEqual(
      externalFindings(source),
      [],
      `${path.relative(ROOT, file)} に外部通信の経路が含まれている`,
    );
  }
});

test('sw.js / tools/: 検出器が生きている（4変形を落とす / 正当な記述は落とさない）', () => {
  const MUST_BE_DETECTED = [
    "const u = 'https://ex.test/a';",
    "const u = 'http://ex.test/a';",
    "const u = 'HTTPS://ex.test/a';", // スキームは大文字小文字を区別しない
    "const u = 'HtTpS://ex.test/a';",
    "const u = '//ex.test/a';", // プロトコル相対・シングルクォート
    'const u = "//ex.test/a";', // ダブルクォート
    'const u = `//ex.test/a`;', // バッククォート
    'const u = " //ex.test/a";', // 引用符と // の間に空白
    'const u = `\n//ex.test/a`;', // 改行を挟む形
    "importScripts('./x.js');",
    'importScripts ("./x.js");', // ( の前に空白
    'const f = importScripts;', // 呼び出し形でなくても落とす（識別子そのものを禁止する）
    'await fetch("https://ex.test/a");',
  ];
  for (const sample of MUST_BE_DETECTED) {
    assert.ok(externalFindings(sample).length > 0, `検出器が見逃している: ${sample}`);
  }

  const MUST_NOT_BE_DETECTED = [
    "const CACHE = 'subscan-v1'; // 更新時に数字を上げる",
    "const p = './index.html' // 行コメント",
    '// 説明のための行コメント\nconst a = 1;',
    '/* ブロック\n   コメント */\nconst a = 1;',
    "event.respondWith(caches.match(request).then((hit) => hit ? hit : fetch(request)));", // 同一オリジンのfetchは正当
    "const paths = ['./', './index.html', './css/base.css'];",
  ];
  for (const sample of MUST_NOT_BE_DETECTED) {
    assert.deepEqual(externalFindings(sample), [], `正当な記述を誤検出している: ${sample}`);
  }
});

// ---------------------------------------------------------------- 構文チェック

test('sw.js / tools/make-icons.js: node --check が成功する', () => {
  for (const relPath of ['sw.js', 'tools/make-icons.js']) {
    execFileSync(process.execPath, ['--check', relPath], { cwd: ROOT, stdio: 'pipe' });
  }
});

// ---------------------------------------------------------------- 公開手順書

test('docs/RELEASE.md: 規定の7見出しがこの順で含まれる', () => {
  const HEADINGS = [
    '## 1. 事前にやること（PO）',
    '## 2. リポジトリを作る（PO）',
    '## 3. ファイルを置く（PO）',
    '## 4. GitHub Pages を有効にする（PO）',
    '## 5. iPhoneでホーム画面に追加する（PO）',
    '## 6. 更新するとき（PO）',
    '## 7. やってはいけないこと',
  ];
  const doc = read('docs/RELEASE.md');
  let previous = -1;
  for (const heading of HEADINGS) {
    const at = doc.indexOf(heading);
    assert.ok(at >= 0, `docs/RELEASE.md に見出しが無い: ${heading}`);
    assert.ok(at > previous, `見出しの順序が規定と違う: ${heading}`);
    previous = at;
  }
});

// ---------------------------------------------------------------- アイコンの再現性

test('tools/make-icons.js: 再実行してもコミット済みPNGと同じバイト列になる', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subscan-icons-'));
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'tools', 'make-icons.js'), outDir], {
      cwd: ROOT,
      stdio: 'pipe',
    });
    for (const [relPath] of ICON_SIZES) {
      const regenerated = fs.readFileSync(path.join(outDir, path.basename(relPath)));
      assert.deepEqual(
        regenerated,
        readBytes(relPath),
        `${relPath} が再生成結果と一致しない（実行するとリポジトリに差分が出る）`,
      );
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// ================================================================
// 2026-11-29 レビュー対応で追加した検査（条件3-b / 6-b / 7の強化）
// ================================================================

// --- 受け入れ条件3-b: manifest の宣言サイズと実ファイルの寸法を突き合わせる ---
// 条件3（icons に 192/512 が各1つ）と条件4（3ファイルの実寸）は個別には正しいのに、
// 「宣言した sizes」と「その src の実物」の対応が未検査だった（レビュー Minor 1）。
// <title> と manifest がずれた事故と同じ型なので、ここで対応関係そのものを縛る。
test('manifest.webmanifest: 各 icons エントリの src の実寸が、その sizes と一致する', () => {
  const m = manifest();
  assert.ok(Array.isArray(m.icons) && m.icons.length > 0, 'icons が空（検査が空振りしている）');

  for (const icon of m.icons) {
    assert.equal(typeof icon.src, 'string', `src が文字列でない: ${JSON.stringify(icon)}`);
    assert.ok(icon.src.startsWith('./'), `./ 始まりでない src がある: ${icon.src}`);

    const relPath = icon.src.slice(2);
    assert.ok(exists(relPath), `src の実ファイルが無い: ${icon.src}`);
    const bytes = readBytes(relPath);
    assert.ok(bytes.length > 8 + 25, `${icon.src} が短すぎる（IHDRまで読めない）`);
    assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, `${icon.src} がPNGではない`);
    assert.equal(
      bytes.subarray(12, 16).toString('latin1'),
      'IHDR',
      `${icon.src} の最初のチャンクがIHDRでない`,
    );

    const actual = `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
    // sizes は空白区切りのリストで、大文字小文字を区別しない仕様
    const tokens = String(icon.sizes ?? '').trim().toLowerCase().split(/\s+/);
    assert.ok(
      tokens.includes(actual),
      `${icon.src} の実寸（${actual}）が宣言された sizes（${icon.sizes}）に無い`,
    );
  }
});

// --- 受け入れ条件6-b: CACHE の形式 ---
// バージョンを上げたかどうかは前回値という外部参照が要るので機械判定しない。
// 形式（subscan-v<整数>）と、activate が使う接頭辞との整合だけを縛る。
test('sw.js: CACHE が subscan-v<整数> の形式で、CACHE_PREFIX と整合している', () => {
  const source = read('sw.js');

  // 引用符3種を許容して値を取り出す。CACHE_PREFIX は別名なので誤って拾わない
  const cacheMatch = /(?:^|[^A-Za-z0-9_$])CACHE\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(source);
  assert.ok(cacheMatch, 'sw.js から CACHE の値を取り出せない');
  const cache = cacheMatch[1] ?? cacheMatch[2] ?? cacheMatch[3];

  const prefixMatch = /\bCACHE_PREFIX\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(source);
  assert.ok(prefixMatch, 'sw.js から CACHE_PREFIX の値を取り出せない');
  const prefix = prefixMatch[1] ?? prefixMatch[2] ?? prefixMatch[3];

  // 値なので大文字小文字は区別する（SUBSCAN-V1 は別物として落とす）
  assert.match(cache, /^subscan-v\d+$/, `CACHE の形式が subscan-v<整数> ではない: ${cache}`);
  assert.equal(prefix, 'subscan-', `CACHE_PREFIX が subscan- ではない: ${prefix}`);
  assert.ok(
    cache.startsWith(prefix),
    `CACHE（${cache}）が CACHE_PREFIX（${prefix}）で始まっていない（activate が自分のキャッシュを見分けられない）`,
  );
});

// --- 受け入れ条件7の強化: 各章の必須キーワードと、戻してはいけない記述 ---
const RELEASE_HEADINGS = [
  '## 1. 事前にやること（PO）',
  '## 2. リポジトリを作る（PO）',
  '## 3. ファイルを置く（PO）',
  '## 4. GitHub Pages を有効にする（PO）',
  '## 5. iPhoneでホーム画面に追加する（PO）',
  '## 6. 更新するとき（PO）',
  '## 7. やってはいけないこと',
];

// 見出しから次の `## ` 見出し（または文末）までを1章として切り出す
function releaseChapter(doc, heading) {
  const at = doc.indexOf(heading);
  assert.ok(at >= 0, `docs/RELEASE.md に見出しが無い: ${heading}`);
  const starts = [...doc.matchAll(/^## .+$/gm)].map((m) => m.index);
  const next = starts.find((i) => i > at);
  return doc.slice(at, next ?? doc.length);
}

test('docs/RELEASE.md: 各章に必須キーワードが入っている', () => {
  const doc = read('docs/RELEASE.md');
  const REQUIRED = [
    [RELEASE_HEADINGS[0], ['2要素認証', 'https://github.com/']],
    [RELEASE_HEADINGS[1], ['公開']],
    [RELEASE_HEADINGS[2], ['Personal Access Token', '_backup/', '7ファイル', '10ファイル', '3ファイル']],
    [RELEASE_HEADINGS[3], ['main', '/ (root)', 'github.io', 'Deploy from a branch']],
    [RELEASE_HEADINGS[4], ['ホーム画面に追加', 'ストレージ']],
    [RELEASE_HEADINGS[5], ['アップロード', 'sw.js']],
    [
      RELEASE_HEADINGS[6],
      ['契約情報', 'subscan-backup-*.json', '.ics', '_backup/', 'push --force', '履歴', 'Private', '有料プラン', 'Personal Access Token', '2要素認証'],
    ],
  ];

  for (const [heading, keywords] of REQUIRED) {
    const chapter = releaseChapter(doc, heading);
    for (const keyword of keywords) {
      assert.ok(chapter.includes(keyword), `${heading} に「${keyword}」が無い`);
    }
  }

  // 7章は禁止事項の表。行数が減って骨抜きにならないようにする
  const chapter7 = releaseChapter(doc, RELEASE_HEADINGS[6]);
  const rows = chapter7
    .split('\n')
    .filter((line) => line.trim().startsWith('|') && !/^\s*\|[\s|:-]+\|\s*$/.test(line));
  // 先頭1行は表のヘッダ
  assert.ok(rows.length - 1 >= 7, `7章の禁止事項が7件に満たない: ${rows.length - 1}件`);
});

test('docs/RELEASE.md: 一度直した誤りが書き戻されていない（逆方向の検査）', () => {
  const doc = read('docs/RELEASE.md');

  // 5章: ADR 0002 は「ホーム画面に追加したWebアプリは7日ルールの対象外」と一次情報付きで書いている。
  // 「ホーム画面アプリでも7日で消える」は誤りで、過剰な警告は文書全体の信頼を損ねる（レビュー Major 3）
  const chapter5 = releaseChapter(doc, RELEASE_HEADINGS[4]);
  assert.equal(
    chapter5.includes('7日'),
    false,
    '5章に「7日」がある（ADR 0002 と矛盾する説明が戻っている）',
  );

  // 6章: キャッシュ名のバージョン上げは実装者の義務で、POの手順ではない。
  // POが手編集しても、次の上書きアップロードで元に戻る（手順が自分を打ち消す / レビュー Major 2）
  const chapter6 = releaseChapter(doc, RELEASE_HEADINGS[5]);
  assert.equal(
    chapter6.includes('CACHE'),
    false,
    '6章に「CACHE」がある（バージョン上げがPO手順に戻っている）',
  );
});

test('docs/RELEASE.md: オフラインで開けないときの切り分けに、確認すべき件数が書かれている', () => {
  const doc = read('docs/RELEASE.md');
  const heading = /^#{2,3} .*オフライン.*$/m.exec(doc);
  assert.ok(heading, 'docs/RELEASE.md に「オフライン」の切り分けの節が無い');

  // 見出しから次の見出し（同じか上の階層）までを節として切り出す
  const rest = doc.slice(heading.index + heading[0].length);
  const next = /^#{1,3} /m.exec(rest);
  const section = heading[0] + (next ? rest.slice(0, next.index) : rest);

  // addAll は全件一括なので、1件の取りこぼしでオフライン機能が全滅する。
  // POが自力で原因に到達できるよう、期待件数を書いておく（レビュー Major 4）
  for (const keyword of ['7ファイル', '10ファイル', '3ファイル']) {
    assert.ok(section.includes(keyword), `オフラインの切り分けに「${keyword}」が無い`);
  }
});

// ================================================================
// 2026-11-29 第2回レビュー対応で追加した検査（条件7）
// ================================================================

test('docs/RELEASE.md: 3章に .gitignore が出てこない（アップロード対象外）', () => {
  const doc = read('docs/RELEASE.md');
  const chapter3 = releaseChapter(doc, RELEASE_HEADINGS[2]);

  // .gitignore は配信に一切不要で、Windows / macOS のどちらでも既定で非表示。
  // アップロードの表に無いものをルート直下の期待値に書くと、POは探しても見つけられず、
  // 自分の操作ミスを疑って3章で止まる（第2回レビュー Minor 2）
  assert.equal(
    chapter3.includes('.gitignore'),
    false,
    '3章に .gitignore がある（アップロードの表にも、ルート直下の期待値にも書かない）',
  );
});

test('docs/RELEASE.md: 世代番号が上がっていないときのPOの出口が切り分けにある', () => {
  const doc = read('docs/RELEASE.md');
  const at = doc.indexOf('## 困ったときの切り分け');
  assert.ok(at >= 0, 'docs/RELEASE.md に「困ったときの切り分け」が無い');
  const rest = doc.slice(at + '## 困ったときの切り分け'.length);
  const next = /^## /m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;

  // 世代番号を上げるのは実装者の義務だが、条件6-b は形式しか見ない（上げたことの機械判定は不採用）。
  // つまり上げ忘れは起こり得る前提であり、手順書にPOの出口が要る（第2回レビュー Minor 3）。
  // 6章に書くと条件7の逆方向検査に掛かるので、この節に置く
  assert.match(section, /^#{3} .*古い画面.*$/m, '切り分けに「古い画面のまま」のときの節が無い');
  for (const keyword of ['sw.js', 'subscan-v', '実装チーム']) {
    assert.ok(
      section.includes(keyword),
      `世代番号の切り分けに「${keyword}」が無い（POが自分で確認して連絡するための情報）`,
    );
  }
});

// ================================================================
// 2026-12-07 波の締め（裁定#73・#74）で追加した検査（受け入れ条件12 / 13）
// ================================================================
//
// なぜ要るか: 条件6-b は CACHE の「形式」しか見ず、条件5・10 は PRECACHE と「ファイルの存在」しか
// 見ない。どちらも**中身が変わったこと**を見ていないため、波5では配信物（js/ui-list.js / js/backup.js /
// css/list.css / js/model.js / js/dates.js / js/app.js）が全面的に書き換わったのに sw.js が無変更で
// 全件が緑を通過した。ブラウザは sw.js のバイト列が同一だと新しい Service Worker を検出せず、
// install も activate も再実行しないので、古い世代のキャッシュが配信され続ける。
//
// 期待値の作り方（裁定#23）: 期待値は**実ファイルのバイト列だけ**から計算し、
// sw.js に記録された値（PAYLOAD_DIGEST）とは独立に作る。sw.js の定数から期待値を取ると、
// その定数を書き換える変異で期待値も一緒に動き、自己整合で常に緑になる（波5の既存テストがそれだった）。

// ダイジェストの対象: sw.js の PRECACHE が指す実ファイル。'./' は index.html に読み替え、重複を除く。
// sw.js 自身は含めない（自分のダイジェストを自分に書けず、計算が循環する）。
function payloadTargets() {
  const rels = precachePaths().map((entry) => {
    assert.ok(entry.startsWith('./'), `./ 始まりでないパスがある: ${entry}`);
    return entry === './' ? 'index.html' : entry.slice(2);
  });
  // リポジトリ相対パスの昇順（'/' を含む文字列としての昇順）
  return [...new Set(rels)].sort();
}

// [相対パス, バイト列] の配列からダイジェストを作る。
// 連結の形: <相対パス> + U+0000 + <そのファイルの sha256 16進小文字> + U+000A
// 全体の sha256 の先頭12文字を 'sha256-' に続けて返す。
function payloadDigestOf(entries) {
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let joined = '';
  for (const [rel, bytes] of sorted) {
    joined += rel + '\u0000' + crypto.createHash('sha256').update(bytes).digest('hex') + '\u000A';
  }
  const whole = crypto.createHash('sha256').update(Buffer.from(joined, 'utf8')).digest('hex');
  return 'sha256-' + whole.slice(0, 12);
}

// --- 受け入れ条件12: 配信物ダイジェストの一致検査 ---
// テスト名は各チケットの「共通の制約」から参照されるため固定する（変更しない）
test('sw.js: 配信物のダイジェストが sw.js に記録された値と一致する（波の締めの未実施を検出する）', () => {
  const source = read('sw.js');

  // 識別子なので大文字小文字はそのまま照合する。`=` の前後の空白と引用符3種は許容する
  const recordedMatch =
    /(?:^|[^A-Za-z0-9_$])PAYLOAD_DIGEST\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(source);
  assert.ok(
    recordedMatch,
    'sw.js から PAYLOAD_DIGEST の値を取り出せない（実行時に参照しない値だが、削除してはいけない）',
  );
  const recorded = recordedMatch[1] ?? recordedMatch[2] ?? recordedMatch[3];
  // 値なので大文字小文字を区別する（16進は小文字と規定。SHA256- や大文字16進は落とす）
  assert.match(
    recorded,
    /^sha256-[0-9a-f]{12}$/,
    `PAYLOAD_DIGEST の形式が sha256-<16進小文字12文字> ではない: ${recorded}`,
  );

  const targets = payloadTargets();
  // 抽出が空振りして常に緑になる状態を落とす（裁定#22）
  assert.ok(targets.length >= 2, `ダイジェストの対象が2件未満（検査が空振りしている）: ${targets.length}件`);
  // 自己言及で必ず落ちる検査にしない
  assert.equal(
    targets.includes('sw.js'),
    false,
    'sw.js 自身がダイジェストの対象に入っている（自分のダイジェストは自分に書けない）',
  );
  for (const rel of targets) {
    assert.ok(exists(rel), `ダイジェストの対象ファイルが無い: ${rel}`);
  }

  const computed = payloadDigestOf(targets.map((rel) => [rel, readBytes(rel)]));
  assert.equal(
    computed,
    recorded,
    `配信物の中身と sw.js に記録されたダイジェストが食い違っている。` +
      `実ファイルから計算した値=${computed} / sw.js の PAYLOAD_DIGEST=${recorded}。` +
      `波の締め（CACHE を1つ上げ、PAYLOAD_DIGEST を計算値に書き換える）が済んでいない可能性がある`,
  );
});

// ダイジェストの計算そのものが生きていること。
// 計算が定数を返す形に退化すると、条件12は「記録値を書き換えない限り緑」になってしまう
test('sw.js: ダイジェストの計算が生きている（中身・パス・件数の違いを落とす / 並び順には依存しない）', () => {
  const base = [
    ['a.txt', Buffer.from('x')],
    ['b.txt', Buffer.from('y')],
  ];
  const digest = payloadDigestOf(base);
  assert.match(digest, /^sha256-[0-9a-f]{12}$/, `形式が規定どおりでない: ${digest}`);

  // 中身が1バイト変わったら値が変わる（条件12が検出すべき本体）
  assert.notEqual(
    payloadDigestOf([
      ['a.txt', Buffer.from('X')],
      ['b.txt', Buffer.from('y')],
    ]),
    digest,
    '中身の1バイトの違いを無視している',
  );
  // パスが変わったら、中身が同じでも値が変わる
  assert.notEqual(
    payloadDigestOf([
      ['a2.txt', Buffer.from('x')],
      ['b.txt', Buffer.from('y')],
    ]),
    digest,
    'パスの違いを無視している',
  );
  // 件数が変わったら値が変わる（対象を1件減らす変異を落とす）
  assert.notEqual(payloadDigestOf([base[0]]), digest, '対象の件数の違いを無視している');
  // 入力の並び順には依存しない（昇順に並べ直してから連結するため）
  assert.equal(payloadDigestOf([...base].reverse()), digest, '入力の並び順で値が変わっている');
});

// --- 受け入れ条件13: docs/RELEASE.md 6-1 に世代番号を書き写す欄があること ---
// 切り分けの「古い画面のまま」の節はPOに「前回届いたときと同じなら上げ忘れ」と判断させるが、
// 前回値を記録する場所が手順書に無いとその判断ができない。裁定#80（「前回より上がった」は
// 機械判定しない）を維持する以上、POの出口は手順書側に必要。
function releaseSection61(doc) {
  // 見出しの `###` の後の空白は1つに限らない
  const heading = /^###\s+6-1\..*$/m.exec(doc);
  assert.ok(heading, 'docs/RELEASE.md に「### 6-1.」の節が無い');
  const rest = doc.slice(heading.index + heading[0].length);
  // 次の `### ` または `## ` 見出しまで。`#### ` の小見出しは節の中に含める
  // （記録の表は `#### 世代番号の記録` の下にあるため、`#### ` で切ると検査が空振りする）
  const next = /^#{1,3} /m.exec(rest);
  return heading[0] + (next ? rest.slice(0, next.index) : rest);
}

test('docs/RELEASE.md: 6-1 に届いた世代番号を書き写す欄がある', () => {
  const doc = read('docs/RELEASE.md');
  const section = releaseSection61(doc);

  // 節が `#### ` の手前で切れていないこと（切れると記録の表を見ないまま緑になる）
  assert.ok(
    /^#### /m.test(section),
    '6-1 の節が `#### ` の小見出しの手前で切れている（記録の表が節の外に出ている）',
  );
  // 逆に、次の章まで飲み込んでいないこと
  assert.equal(
    section.includes(RELEASE_HEADINGS[6]),
    false,
    '6-1 の節が7章まで飲み込んでいる（節の切り出しが広すぎる）',
  );

  for (const keyword of ['subscan-v', '記録']) {
    assert.ok(
      section.includes(keyword),
      `6-1 に「${keyword}」が無い（POが届いた世代番号を書き写す欄が無い）`,
    );
  }
});
