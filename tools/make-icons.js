// T-003: 単色のプレースホルダPNGアイコンを3枚生成する。
//
// 使い方:
//   node tools/make-icons.js            -> リポジトリの icons/ に書き出す（既定）
//   node tools/make-icons.js <出力先>   -> 指定ディレクトリに書き出す（テストが再現性確認に使う）
//
// 制約（test/pwa.test.js が機械的に検査する）:
//   - Node.js の標準モジュールのみ。新規依存ゼロ
//   - 画像を外部から取得しない。外部URLも、別スクリプトを読み込むAPIも書かない
//   - 同じ入力なら常に同じバイト列を出す（再実行してもリポジトリに差分が出ない）
//
// 生成物は差し替え前提のプレースホルダ。デザインは問わない。
// PNG仕様（IHDR/IDAT/CRC）の出典URLはチケット T-003 の参考欄にある（このファイルにURLは書かない）。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

// #1f2937 = rgb(31, 41, 55)
const COLOR = [0x1f, 0x29, 0x37];
const SIZES = [180, 192, 512];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function ihdr(size) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(size, 0); // 幅
  data.writeUInt32BE(size, 4); // 高さ
  data[8] = 8; // ビット深度
  data[9] = 2; // カラータイプ 2 = truecolor (RGB)
  data[10] = 0; // 圧縮方式 deflate
  data[11] = 0; // フィルタ方式
  data[12] = 0; // インターレースなし
  return chunk('IHDR', data);
}

function idat(size) {
  // 1行 = フィルタバイト(0) + size個のRGB画素
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = COLOR[0];
      raw[p + 1] = COLOR[1];
      raw[p + 2] = COLOR[2];
    }
  }
  // level を明示して出力を固定する（再実行で同じバイト列になるようにする）
  const deflated = zlib.deflateSync(raw, { level: 9 });
  return chunk('IDAT', deflated);
}

function makePng(size) {
  return Buffer.concat([PNG_SIGNATURE, ihdr(size), idat(size), chunk('IEND', Buffer.alloc(0))]);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(scriptDir, '..', 'icons');

fs.mkdirSync(outDir, { recursive: true });
for (const size of SIZES) {
  const file = path.join(outDir, 'icon-' + size + '.png');
  fs.writeFileSync(file, makePng(size));
  console.log('wrote ' + file + ' (' + size + 'x' + size + ')');
}
