// T-004: 期日の繰り越しと警告判定の検証
//
// 検査の方針:
//   - 期待値はすべてテスト側に直書きする。実装の定数（DEFAULT_WARN_DAYS など）から取らない。
//     定数を変える変異で期待値も一緒に動いて見逃すため（裁定#23）
//   - 今日の日付は必ず引数で固定する。現在時刻に依存するテストを書かない
//   - 「逐次加算していないこと」は、月末クリップが元の日に戻るかどうかで判定する。
//     直前の結果に1期足す実装では 2026-01-31 → 2026-02-28 → 2026-03-28 となり必ず落ちる
//   - 列挙値（monthly / yearly / stopped）はJSが区別するので、大文字小文字を変えた値は
//     不正値として扱われることを確認する。日付文字列は前後の空白も不正として扱う
//   - js/dates.js の export 集合はこのチケットが固定した契約なので個数も完全一致で縛る（裁定#54）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dates from '../js/dates.js';

const {
  DEFAULT_WARN_DAYS,
  diffDays,
  daysInMonth,
  addMonthsClip,
  anchorFor,
  isTrial,
  nextRenewalDate,
  warnDaysFor,
  daysUntilDue,
  alertState,
  isDueInMonth,
  sortByDueAsc,
} = dates;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// テスト用のダミー項目。POの実際の契約情報は使わない
const item = (overrides = {}) => ({
  renewalAnchor: '2026-11-23',
  cycle: 'monthly',
  trialEndDate: null,
  status: 'active',
  warnDaysOverride: null,
  ...overrides,
});

// --- export の契約 ---

test('export: 規定の13個がそろっている（個数も完全一致）', () => {
  const expected = [
    'DEFAULT_WARN_DAYS',
    'addMonthsClip',
    'alertState',
    'anchorFor',
    'daysInMonth',
    'daysUntilDue',
    'diffDays',
    'init',
    'isDueInMonth',
    'isTrial',
    'nextRenewalDate',
    'sortByDueAsc',
    'warnDaysFor',
  ];
  assert.deepEqual([...Object.keys(dates)].sort(), expected);
  for (const name of expected) {
    if (name === 'DEFAULT_WARN_DAYS') continue;
    assert.equal(typeof dates[name], 'function', `${name} が関数ではない`);
  }
  // T-001 の契約（js/ の各モジュールは init を export する）を満たしているか
  assert.equal(typeof dates.init, 'function');
});

test('DEFAULT_WARN_DAYS: 月額7日・年額30日（期待値はテスト側に直書き）', () => {
  assert.equal(DEFAULT_WARN_DAYS.monthly, 7);
  assert.equal(DEFAULT_WARN_DAYS.yearly, 30);
  assert.deepEqual(Object.keys(DEFAULT_WARN_DAYS).sort(), ['monthly', 'yearly']);
});

// --- 受け入れ条件2: 日数計算 ---

test('diffDays: 同日は0、翌日は1、前日は-1', () => {
  assert.equal(diffDays('2026-11-23', '2026-11-23'), 0);
  assert.equal(diffDays('2026-11-23', '2026-11-24'), 1);
  assert.equal(diffDays('2026-11-24', '2026-11-23'), -1);
});

test('diffDays: 月またぎ・年またぎ', () => {
  assert.equal(diffDays('2026-11-30', '2026-12-01'), 1);
  assert.equal(diffDays('2026-12-31', '2027-01-01'), 1);
  assert.equal(diffDays('2026-01-31', '2026-02-01'), 1);
});

test('diffDays: 閏日をまたぐと1日増える', () => {
  assert.equal(diffDays('2028-02-28', '2028-03-01'), 2);
  assert.equal(diffDays('2027-02-28', '2027-03-01'), 1);
  assert.equal(diffDays('2028-01-01', '2029-01-01'), 366);
  assert.equal(diffDays('2027-01-01', '2028-01-01'), 365);
});

test('diffDays: 不正な日付文字列は null', () => {
  assert.equal(diffDays('2026-13-01', '2026-12-01'), null);
  assert.equal(diffDays('2026-12-01', '2026-13-01'), null);
  assert.equal(diffDays('2026-00-01', '2026-12-01'), null);
  assert.equal(diffDays('2026-02-30', '2026-12-01'), null);
  assert.equal(diffDays('2027-02-29', '2027-03-01'), null);
  assert.equal(diffDays('2026-11-00', '2026-12-01'), null);
  assert.equal(diffDays('2026-11-32', '2026-12-01'), null);
});

test('daysInMonth: 各月の日数', () => {
  assert.equal(daysInMonth(2026, 1), 31);
  assert.equal(daysInMonth(2026, 2), 28);
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(daysInMonth(2026, 3), 31);
  assert.equal(daysInMonth(2026, 4), 30);
  assert.equal(daysInMonth(2026, 6), 30);
  assert.equal(daysInMonth(2026, 9), 30);
  assert.equal(daysInMonth(2026, 11), 30);
  assert.equal(daysInMonth(2026, 12), 31);
});

test('daysInMonth: 2月は4年・100年・400年の規則すべてに従う', () => {
  assert.equal(daysInMonth(1900, 2), 28, '100の倍数は閏年ではない');
  assert.equal(daysInMonth(2000, 2), 29, '400の倍数は閏年');
  assert.equal(daysInMonth(2100, 2), 28);
  assert.equal(daysInMonth(2400, 2), 29);
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2025, 2), 28);
});

test('daysInMonth: 月が範囲外・整数でない入力は null', () => {
  assert.equal(daysInMonth(2026, 0), null);
  assert.equal(daysInMonth(2026, 13), null);
  assert.equal(daysInMonth(2026, -1), null);
  assert.equal(daysInMonth(2026, 1.5), null);
  assert.equal(daysInMonth(2026.5, 1), null);
  assert.equal(daysInMonth(2026, '2'), null, '型違いは既定値へ寄せず null');
  assert.equal(daysInMonth('2026', 2), null);
  assert.equal(daysInMonth(2026, null), null);
  assert.equal(daysInMonth(2026, undefined), null);
  assert.equal(daysInMonth(2026, NaN), null);
});

// --- 受け入れ条件3: 月末クリップ ---

test('addMonthsClip: 1月31日は2月で28日にクリップされ、3月は31日に戻る', () => {
  assert.equal(addMonthsClip('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonthsClip('2026-01-31', 2), '2026-03-31', '元の日に戻る（28日に留まらない）');
  assert.equal(addMonthsClip('2026-01-31', 3), '2026-04-30');
  assert.equal(addMonthsClip('2026-01-31', 4), '2026-05-31');
  assert.equal(addMonthsClip('2026-01-31', 12), '2027-01-31');
});

test('addMonthsClip: 閏年の2月は29日まで伸びる', () => {
  assert.equal(addMonthsClip('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonthsClip('2028-01-31', 2), '2028-03-31');
});

test('addMonthsClip: アンカーが2月29日のとき平年は28日・閏年は29日', () => {
  assert.equal(addMonthsClip('2028-02-29', 12), '2029-02-28');
  assert.equal(addMonthsClip('2028-02-29', 24), '2030-02-28');
  assert.equal(addMonthsClip('2028-02-29', 36), '2031-02-28');
  assert.equal(addMonthsClip('2028-02-29', 48), '2032-02-29', '4年後は閏年');
  assert.equal(addMonthsClip('2028-02-29', 96), '2036-02-29', '8年後も閏年');
});

test('addMonthsClip: 2月29日アンカーで100年規則・400年規則が効く', () => {
  // 2100年は4の倍数だが100の倍数なので閏年ではない（4の倍数だけで判定する実装はここで落ちる）
  assert.equal(addMonthsClip('2096-02-29', 48), '2100-02-28');
  assert.equal(addMonthsClip('2096-02-29', 96), '2104-02-29');
  // 2400年は400の倍数なので閏年
  assert.equal(addMonthsClip('2000-02-29', 4800), '2400-02-29');
  assert.equal(addMonthsClip('2000-02-29', 1200), '2100-02-28');
});

test('addMonthsClip: 月末以外の日はそのまま。年またぎも正しい', () => {
  assert.equal(addMonthsClip('2026-11-23', 1), '2026-12-23');
  assert.equal(addMonthsClip('2026-12-23', 1), '2027-01-23');
  assert.equal(addMonthsClip('2026-11-23', 0), '2026-11-23', 'n=0 はアンカーそのもの');
  assert.equal(addMonthsClip('2026-12-31', 1), '2027-01-31');
  assert.equal(addMonthsClip('2026-11-30', 3), '2027-02-28');
});

test('addMonthsClip: 負のnは過去へ戻り、同じクリップ規則が効く', () => {
  assert.equal(addMonthsClip('2026-01-31', -1), '2025-12-31');
  assert.equal(addMonthsClip('2026-03-31', -1), '2026-02-28');
  assert.equal(addMonthsClip('2026-03-31', -2), '2026-01-31');
  assert.equal(addMonthsClip('2026-01-15', -1), '2025-12-15');
  assert.equal(addMonthsClip('2026-01-15', -12), '2025-01-15');
});

test('addMonthsClip: 不正な日付文字列は null', () => {
  assert.equal(addMonthsClip('2026-02-30', 1), null);
  assert.equal(addMonthsClip('2026-13-01', 1), null);
  assert.equal(addMonthsClip('2027-02-29', 1), null, '平年の2月29日は存在しない');
  assert.equal(addMonthsClip('2026-1-31', 1), null, '0埋めされていない月は受けない');
  assert.equal(addMonthsClip('2026-01-3', 1), null);
  assert.equal(addMonthsClip('26-01-31', 1), null);
  assert.equal(addMonthsClip('2026/01/31', 1), null);
  assert.equal(addMonthsClip('', 1), null);
});

test('addMonthsClip: nが整数でない入力は null', () => {
  assert.equal(addMonthsClip('2026-01-31', 1.5), null);
  assert.equal(addMonthsClip('2026-01-31', '1'), null, '型違いは null');
  assert.equal(addMonthsClip('2026-01-31', null), null);
  assert.equal(addMonthsClip('2026-01-31', undefined), null);
  assert.equal(addMonthsClip('2026-01-31', NaN), null);
  assert.equal(addMonthsClip('2026-01-31', Infinity), null);
});

test('addMonthsClip: 4桁年の範囲を外れる結果は null', () => {
  assert.equal(addMonthsClip('9999-12-31', 1), null);
  assert.equal(addMonthsClip('9999-12-01', 12), null);
  assert.equal(addMonthsClip('1000-01-01', -1), null);
  assert.equal(addMonthsClip('1000-01-01', -12), null);
  assert.equal(addMonthsClip('9999-12-31', 0), '9999-12-31', '範囲内の端はそのまま返る');
  assert.equal(addMonthsClip('1000-01-01', 0), '1000-01-01');
});

// --- 受け入れ条件4: 繰り越し ---

test('nextRenewalDate: 月末アンカーは毎回アンカーから計算され、元の日に戻る', () => {
  const monthEnd = item({ renewalAnchor: '2026-01-31', cycle: 'monthly' });
  assert.equal(nextRenewalDate(monthEnd, '2026-02-10'), '2026-02-28');
  // 逐次加算の実装（直前の結果に1か月足す）だと '2026-03-28' になり、ここで落ちる
  assert.equal(nextRenewalDate(monthEnd, '2026-03-01'), '2026-03-31');
  assert.equal(nextRenewalDate(monthEnd, '2026-03-31'), '2026-03-31');
  assert.equal(nextRenewalDate(monthEnd, '2026-04-01'), '2026-04-30');
  assert.equal(nextRenewalDate(monthEnd, '2026-05-01'), '2026-05-31');
  assert.equal(nextRenewalDate(monthEnd, '2027-01-05'), '2027-01-31');
});

test('nextRenewalDate: 閏年の2月29日アンカーの年額', () => {
  const yearly = item({ renewalAnchor: '2028-02-29', cycle: 'yearly' });
  assert.equal(nextRenewalDate(yearly, '2029-01-01'), '2029-02-28');
  assert.equal(nextRenewalDate(yearly, '2030-01-01'), '2030-02-28');
  assert.equal(nextRenewalDate(yearly, '2032-01-01'), '2032-02-29');
  assert.equal(nextRenewalDate(yearly, '2028-02-29'), '2028-02-29', '当日はそのまま');
  assert.equal(nextRenewalDate(yearly, '2028-03-01'), '2029-02-28');
});

test('nextRenewalDate: 複数期ぶん溜まっていても1回で未来の最も近い日になる', () => {
  // 10か月前のアンカー
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2026-01-15', cycle: 'monthly' }), '2026-11-23'),
    '2026-12-15',
  );
  // 5年以上前のアンカー（年額）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2020-03-10', cycle: 'yearly' }), '2026-11-23'),
    '2027-03-10',
  );
  // 月末アンカーが6年以上溜まっているケース。逐次加算なら28日に落ち込んだまま戻らない
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2020-01-31', cycle: 'monthly' }), '2026-11-23'),
    '2026-11-30',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2020-01-31', cycle: 'monthly' }), '2026-12-01'),
    '2026-12-31',
  );
  // 年額で2月29日アンカーが8年溜まっているケース
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2020-02-29', cycle: 'yearly' }), '2028-02-01'),
    '2028-02-29',
  );
});

test('nextRenewalDate: 今日ちょうどは進めない（前日・翌日との境界）', () => {
  const monthly = item({ renewalAnchor: '2026-11-23', cycle: 'monthly' });
  assert.equal(nextRenewalDate(monthly, '2026-11-22'), '2026-11-23', '前日は当日を指す');
  assert.equal(nextRenewalDate(monthly, '2026-11-23'), '2026-11-23', '当日は進めない');
  assert.equal(nextRenewalDate(monthly, '2026-11-24'), '2026-12-23', '翌日は1期進む');
  const yearly = item({ renewalAnchor: '2026-11-23', cycle: 'yearly' });
  assert.equal(nextRenewalDate(yearly, '2026-11-23'), '2026-11-23');
  assert.equal(nextRenewalDate(yearly, '2026-11-24'), '2027-11-23');
});

test('nextRenewalDate: 未来のアンカーはそのまま返る', () => {
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2027-05-01', cycle: 'monthly' }), '2026-11-23'),
    '2027-05-01',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2027-05-01', cycle: 'yearly' }), '2026-11-23'),
    '2027-05-01',
  );
});

test('nextRenewalDate: 停止したものは繰り越さない', () => {
  const stopped = item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'stopped' });
  assert.equal(nextRenewalDate(stopped, '2026-11-23'), '2025-04-01');
  // 年額でも、月末アンカーでも、未来のアンカーでも同じ
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2025-01-31', cycle: 'yearly', status: 'stopped' }), '2026-11-23'),
    '2025-01-31',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2027-05-01', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    '2027-05-01',
  );
  // 'active' は繰り越す（停止の判定が広すぎないことの確認）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'active' }), '2026-11-23'),
    '2026-12-01',
  );
});

// --- 受け入れ条件13: 繰り越しの上限は宣言した年の範囲からの導出（裁定#70・#71）---
// 旧テスト（上限は固定の期数で、超えたら null）は削除した。旧上限は廃止されており、
// 新旧が同時に成り立たないため（裁定#70）。期待値はテスト側に直書きする（裁定#23）

test('nextRenewalDate: 宣言範囲の全幅を繰り越せる（月額・年額）', () => {
  // 月額で 1000年1月 → 9999年12月まで届く（宣言範囲の全幅）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'monthly' }), '9999-12-01'),
    '9999-12-01',
  );
  // 全幅でも月末クリップが効く（28日に留まらない＝毎回アンカーから計算している）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-31', cycle: 'monthly' }), '9999-12-01'),
    '9999-12-31',
  );
  // 年額も全幅
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'yearly' }), '9999-01-01'),
    '9999-01-01',
  );
  // 閏年規則も全幅の先で効く（2月29日アンカー / 9996年は閏年・9999年は平年）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1004-02-29', cycle: 'yearly' }), '9996-01-01'),
    '9996-02-29',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1004-02-29', cycle: 'yearly' }), '9999-01-01'),
    '9999-02-28',
  );
});

test('nextRenewalDate: 旧上限（固定の期数）で null になっていた値が出る', () => {
  // 月額で100年より前のアンカー。旧実装ではここが null だった（保存はできるのに表示できない項目）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1926-10-23', cycle: 'monthly' }), '2026-11-23'),
    '2026-11-23',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'monthly' }), '2026-12-01'),
    '2026-12-01',
  );
  // 旧上限でも値が出ていたケースは変わらない（境界のすぐ内側と、年額の同じアンカー）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1926-11-23', cycle: 'monthly' }), '2026-11-23'),
    '2026-11-23',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1926-10-23', cycle: 'yearly' }), '2026-11-23'),
    '2027-10-23',
  );
});

test('nextRenewalDate: 表現の外側（次の期が年10000へ越える）は null のまま（裁定#71）', () => {
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '9999-12-15', cycle: 'monthly' }), '9999-12-20'),
    null,
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'yearly' }), '9999-06-01'),
    null,
  );
  // 同じアンカーでも今日がその期の内側なら値が出る。
  // つまり上の null は「繰り越しを早く打ち切った」結果ではなく、返すべき値が存在しないため
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '9999-12-15', cycle: 'monthly' }), '9999-12-15'),
    '9999-12-15',
  );
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'yearly' }), '9999-01-01'),
    '9999-01-01',
  );
});

test('nextRenewalDate: 全幅の繰り越しでも不正な入力は null（算術の経路でも寛容にならない）', () => {
  // 算術スキップのために anchor / todayISO を再度読むので、不正入力がそこへ届かないことを見る
  for (const anchor of [' 1000-01-01', '1000-01-01 ', '"1000-01-01"', '0999-12-31', '10000-01-01']) {
    assert.equal(
      nextRenewalDate(item({ renewalAnchor: anchor, cycle: 'monthly' }), '9999-12-01'),
      null,
      `アンカーとして受けてしまった: ${anchor}`,
    );
  }
  for (const today of [' 9999-12-01', '9999-12-01 ', '0999-12-31', '10000-01-01']) {
    assert.equal(
      nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'monthly' }), today),
      null,
      `todayISO として受けてしまった: ${today}`,
    );
  }
  // サイクルは列挙値丁度のみ（大文字小文字・空白を区別する）
  for (const cycle of ['Monthly', 'MONTHLY', ' monthly', 'monthly ', 'Yearly']) {
    assert.equal(
      nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle }), '9999-12-01'),
      null,
      `サイクルとして受けてしまった: ${cycle}`,
    );
  }
  // 正しい形は通る（検査が空振りしていないことの確認）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '1000-01-01', cycle: 'monthly' }), '9999-12-01'),
    '9999-12-01',
  );
});

// 行コメント / ブロックコメントを除去する。文字列リテラル（' " `）の中は消さない。
// 注意: この除去器は正規表現リテラルを解釈しない。js/dates.js の正規表現リテラルには
// '//' も '/*' も含まれないので足りる（含むものを書き始めたらこの検査を見直す）。
// 禁止トークンの検査はコメント込みで行い、それ以外はコメント除去後に行う（裁定#63）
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

test('stripComments: 除去器自身が正しく動く（コメントに書くだけで通らないため）', () => {
  assert.equal(stripComments('a; // MIN_YEAR\nb;'), 'a; \nb;');
  assert.equal(stripComments('a; /* MIN_YEAR */ b;'), 'a;  b;');
  assert.equal(stripComments('a; /* 複数\n行 */ b;'), 'a;  b;');
  // 文字列リテラルの中は消さない
  assert.ok(stripComments('const s = "x // MIN_YEAR";').includes('MIN_YEAR'));
  assert.ok(stripComments("const s = 'x /* keep */';").includes('keep'));
  assert.ok(stripComments('const s = `x // keep`;').includes('keep'));
  // js/dates.js の正規表現リテラルを壊さない
  assert.ok(stripComments('const ISO = /^(\\d{4})-(\\d{2})$/;').includes('(\\d{4})'));
});

// 繰り越し上限の定義を探す検出器。大文字定数の宣言のうち、名前に CARRY を含むものを1件だけ期待する
// （名前そのものは縛らない。上限が「導出である」ことだけを見る）
const CONST_DECLARATION = /const\s+([A-Z][A-Z0-9_]*)\s*=\s*([^;]+);/g;
const carryDeclarations = (code) =>
  [...code.matchAll(CONST_DECLARATION)].filter(([, name]) => name.includes('CARRY'));

test('js/dates.js: 繰り越し上限は MIN_YEAR / MAX_YEAR からの導出で、固定の期数を持たない', () => {
  const source = fs.readFileSync(path.join(ROOT, 'js', 'dates.js'), 'utf8');
  assert.ok(source.length > 0, 'js/dates.js が空（検査が空振りしている）');

  // 旧上限の数字は禁止トークンなので、コメントも含めた本文全体で見る（裁定#63）。
  // コメントに残っていると、どちらの上限が生きているのか読めなくなる
  const forbidden = /\b1200\b/;
  assert.ok(forbidden.test('const MAX_CARRY_PERIODS = 1200;'), '検出器が見逃している');
  assert.ok(forbidden.test('// 最大1200期'), '検出器がコメントを見ていない');
  assert.ok(!forbidden.test(source), 'js/dates.js に繰り越し上限としての 1200 が残っている');

  // 導出であることはコメントを除いたコードで見る（コメントに書くだけで通らないように / 裁定#63）
  const code = stripComments(source);
  assert.ok(code.includes('export function nextRenewalDate'), 'コメント除去でコードが壊れている');
  assert.ok(code.length < source.length, 'コメントが除去されていない');

  const declarations = carryDeclarations(code);
  assert.equal(declarations.length, 1, `繰り越し上限の定義が1件ではない: ${declarations.length}件`);
  const [whole, name, expression] = declarations[0];
  assert.ok(/\bMIN_YEAR\b/.test(expression), `${name} の式が MIN_YEAR を参照していない: ${expression}`);
  assert.ok(/\bMAX_YEAR\b/.test(expression), `${name} の式が MAX_YEAR を参照していない: ${expression}`);
  // 宣言だけして使っていない形を弾く（宣言を除いた残りで名前が使われていること）
  assert.ok(
    new RegExp(`\\b${name}\\b`).test(code.replace(whole, '')),
    `${name} が繰り越しの計算で使われていない`,
  );
  // MIN_YEAR / MAX_YEAR 自身が数値リテラルで宣言されていること（導出の起点が別の導出でないこと）
  assert.ok(/const\s+MIN_YEAR\s*=\s*\d+;/.test(code), 'MIN_YEAR の宣言が見つからない');
  assert.ok(/const\s+MAX_YEAR\s*=\s*\d+;/.test(code), 'MAX_YEAR の宣言が見つからない');

  // 検出器が生きていること: 固定値の宣言はこの検査を通らない
  const fixed = carryDeclarations('const MAX_CARRY_PERIODS = 1200;');
  assert.equal(fixed.length, 1, '検出器が定義を見つけられていない');
  assert.ok(!/\bMIN_YEAR\b/.test(fixed[0][2]), '検出器が固定値を導出と誤認している');
  // 名前は縛らない: 別名でも導出なら通る（書き方を縛らないための確認）
  const renamed = carryDeclarations('const CARRY_LIMIT_MONTHS = (MAX_YEAR - MIN_YEAR + 1) * 12;');
  assert.equal(renamed.length, 1, '名前を変えただけの導出を見つけられていない');
  assert.ok(/\bMIN_YEAR\b/.test(renamed[0][2]) && /\bMAX_YEAR\b/.test(renamed[0][2]));
});

// 最悪ケースを50回呼び、経過時間の最小値を返す。
// 最小値を採るのはGC由来のばらつきを除くため（JITのウォームアップも最小値には乗らない）
function minElapsedMs(subject, todayISO, expected) {
  const RUNS = 50;
  let minMs = Infinity;
  let counted = 0;
  for (let i = 0; i < RUNS; i += 1) {
    const startedNs = process.hrtime.bigint();
    const result = nextRenewalDate(subject, todayISO);
    const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
    assert.equal(result, expected, '計測対象の呼び出しが想定の値を返していない');
    if (elapsedMs < minMs) minMs = elapsedMs;
    counted += 1;
  }
  assert.equal(counted, RUNS, '計測した回数が想定と違う（検査が空振りしている）');
  return minMs;
}

test('nextRenewalDate: 最悪ケースの繰り越しが算術で済んでいる（50回の最小が5ms未満）', () => {
  // 値が出るほうの最悪ケース（宣言範囲の全幅）
  const worst = item({ renewalAnchor: '1000-01-01', cycle: 'monthly' });
  // 計測の前に値を確かめる（空回りを計測しないため）
  assert.equal(nextRenewalDate(worst, '9999-12-01'), '9999-12-01');
  const valueMs = minElapsedMs(worst, '9999-12-01', '9999-12-01');

  // null になるほうの最悪ケース（裁定#71 の受容した限界）。
  // 候補が範囲外になった時点で打ち切らないと、ここが上限まで反復して「画面が固まる」側の欠陥になる
  const nullWorst = item({ renewalAnchor: '9999-12-15', cycle: 'monthly' });
  assert.equal(nextRenewalDate(nullWorst, '9999-12-20'), null);
  const nullMs = minElapsedMs(nullWorst, '9999-12-20', null);

  // k を0から総当たりする実装（実測 約40ms）とは2桁以上の差がつく
  assert.ok(valueMs < 5, `値が出る最悪ケースの最小経過時間が 5ms 以上だった: ${valueMs}ms`);
  assert.ok(nullMs < 5, `null になる最悪ケースの最小経過時間が 5ms 以上だった: ${nullMs}ms`);
});

test('nextRenewalDate: サイクルが不正なら null（大文字小文字・空白を区別する）', () => {
  const withCycle = (cycle) => nextRenewalDate(item({ renewalAnchor: '2026-01-15', cycle }), '2026-11-23');
  assert.equal(withCycle('monthly'), '2026-12-15', '正しい値は通る');
  assert.equal(withCycle('yearly'), '2027-01-15');
  assert.equal(withCycle('Monthly'), null);
  assert.equal(withCycle('MONTHLY'), null);
  assert.equal(withCycle('Yearly'), null);
  assert.equal(withCycle(' monthly'), null);
  assert.equal(withCycle('monthly '), null);
  assert.equal(withCycle('"monthly"'), null, '引用符付きの値は別物');
  assert.equal(withCycle("'monthly'"), null);
  assert.equal(withCycle('month'), null);
  assert.equal(withCycle('quarterly'), null);
  assert.equal(withCycle(''), null);
  assert.equal(withCycle(null), null);
  assert.equal(withCycle(undefined), null);
  assert.equal(withCycle(1), null);
  assert.equal(withCycle(0), null);
  // プロトタイプ由来の名前で値を拾わない
  assert.equal(withCycle('toString'), null);
  assert.equal(withCycle('constructor'), null);
  assert.equal(withCycle('__proto__'), null);
  assert.equal(withCycle('hasOwnProperty'), null);
});

test('nextRenewalDate: アンカー・todayISO が不正なら null', () => {
  assert.equal(nextRenewalDate(item({ renewalAnchor: '2026-02-30' }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: '2026-11-23' }), '2026-02-30'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: '' }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: null }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: undefined }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: 20261123 }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: ' 2026-11-23' }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item({ renewalAnchor: '2026-11-23 ' }), '2026-11-23'), null);
  assert.equal(nextRenewalDate(item(), ' 2026-11-23'), null);
  assert.equal(nextRenewalDate(item(), ''), null);
  assert.equal(nextRenewalDate(item(), null), null);
  assert.equal(nextRenewalDate(item(), undefined), null);
  // 停止済みでも todayISO が不正なら null（不正入力は一律 null）
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2025-04-01', status: 'stopped' }), 'yesterday'),
    null,
  );
});

test('nextRenewalDate: item が object でなければ null', () => {
  assert.equal(nextRenewalDate(null, '2026-11-23'), null);
  assert.equal(nextRenewalDate(undefined, '2026-11-23'), null);
  assert.equal(nextRenewalDate({}, '2026-11-23'), null);
  assert.equal(nextRenewalDate('2026-11-23', '2026-11-23'), null);
  assert.equal(nextRenewalDate(42, '2026-11-23'), null);
  assert.equal(nextRenewalDate([], '2026-11-23'), null);
  // 配列は項目として受けない（js/model.js の asPlainObject と同じ線引き）
  const arrayLike = Object.assign([], { renewalAnchor: '2026-12-01', cycle: 'monthly' });
  assert.equal(nextRenewalDate(arrayLike, '2026-11-23'), null);
  assert.equal(anchorFor(arrayLike), null);
  assert.equal(warnDaysFor(arrayLike), null);
  assert.equal(daysUntilDue(arrayLike, '2026-11-23'), null);
  assert.equal(alertState(arrayLike, '2026-11-23'), 'none');
  assert.equal(isTrial(Object.assign([], { trialEndDate: '2026-12-01' }), '2026-11-23'), false);
});

// --- 受け入れ条件5: トライアル ---

test('isTrial: 終了日の前日は true、当日と翌日は false', () => {
  assert.equal(isTrial(item({ trialEndDate: '2026-12-01' }), '2026-11-23'), true);
  assert.equal(isTrial(item({ trialEndDate: '2026-11-24' }), '2026-11-23'), true, '前日');
  assert.equal(isTrial(item({ trialEndDate: '2026-11-23' }), '2026-11-23'), false, '当日は通常課金扱い');
  assert.equal(isTrial(item({ trialEndDate: '2026-11-22' }), '2026-11-23'), false, '翌日');
});

test('isTrial: 終了日が無ければ false', () => {
  assert.equal(isTrial(item({ trialEndDate: null }), '2026-11-23'), false);
  assert.equal(isTrial(item({ trialEndDate: undefined }), '2026-11-23'), false);
  assert.equal(isTrial(item({}), '2026-11-23'), false);
});

test('isTrial: 不正な値は false（例外を投げない）', () => {
  assert.equal(isTrial(item({ trialEndDate: '' }), '2026-11-23'), false);
  assert.equal(isTrial(item({ trialEndDate: '2026-13-01' }), '2026-11-23'), false);
  assert.equal(isTrial(item({ trialEndDate: '2027-02-29' }), '2026-11-23'), false);
  assert.equal(isTrial(item({ trialEndDate: ' 2026-12-01' }), '2026-11-23'), false);
  assert.equal(isTrial(item({ trialEndDate: '9999-12-31' }), ''), false, 'todayISO が不正');
  assert.equal(isTrial(item({ trialEndDate: '9999-12-31' }), null), false);
  assert.equal(isTrial(item({ trialEndDate: 0 }), '2026-11-23'), false);
  assert.equal(isTrial(null, '2026-11-23'), false);
  assert.equal(isTrial(undefined, '2026-11-23'), false);
});

test('anchorFor: トライアル終了日があればそれを優先する', () => {
  assert.equal(
    anchorFor(item({ renewalAnchor: '2027-06-01', trialEndDate: '2026-12-10' })),
    '2026-12-10',
  );
  assert.equal(anchorFor(item({ renewalAnchor: '2027-06-01', trialEndDate: null })), '2027-06-01');
  assert.equal(
    anchorFor(item({ renewalAnchor: '2027-06-01', trialEndDate: undefined })),
    '2027-06-01',
  );
  assert.equal(anchorFor({}), null);
  assert.equal(anchorFor(null), null);
  assert.equal(anchorFor(undefined), null);
  assert.equal(anchorFor('2026-11-23'), null);
});

test('nextRenewalDate: トライアル中は繰り越さず終了日を返す', () => {
  const trial = item({
    renewalAnchor: '2027-06-01',
    cycle: 'monthly',
    trialEndDate: '2026-12-10',
  });
  assert.equal(nextRenewalDate(trial, '2026-11-23'), '2026-12-10');
  assert.equal(nextRenewalDate(trial, '2026-12-09'), '2026-12-10', '前日');
});

test('nextRenewalDate: 終了日当日は通常課金の当日として扱う', () => {
  const trial = item({
    renewalAnchor: '2027-06-01',
    cycle: 'monthly',
    trialEndDate: '2026-12-10',
  });
  assert.equal(nextRenewalDate(trial, '2026-12-10'), '2026-12-10');
  assert.equal(alertState(trial, '2026-12-10'), 'today');
  assert.equal(daysUntilDue(trial, '2026-12-10'), 0);
});

test('nextRenewalDate: 終了日の翌日は終了日をアンカーとして1期進む', () => {
  const monthly = item({
    renewalAnchor: '2027-06-01',
    cycle: 'monthly',
    trialEndDate: '2026-12-10',
  });
  assert.equal(nextRenewalDate(monthly, '2026-12-11'), '2027-01-10');
  assert.equal(nextRenewalDate(monthly, '2027-01-10'), '2027-01-10');
  assert.equal(nextRenewalDate(monthly, '2027-01-11'), '2027-02-10');
  // 年額なら1年後。renewalAnchor（2027-06-01）は基準に使われない
  const yearly = item({
    renewalAnchor: '2027-06-01',
    cycle: 'yearly',
    trialEndDate: '2026-12-10',
  });
  assert.equal(nextRenewalDate(yearly, '2026-12-11'), '2027-12-10');
  // 終了日が月末なら、通常課金に移った後もクリップ規則が効く
  const monthEnd = item({ renewalAnchor: '2027-06-01', cycle: 'monthly', trialEndDate: '2026-12-31' });
  assert.equal(nextRenewalDate(monthEnd, '2027-02-01'), '2027-02-28');
  assert.equal(nextRenewalDate(monthEnd, '2027-03-01'), '2027-03-31');
});

test('nextRenewalDate: トライアル終了日があり停止もしているときは繰り越さない', () => {
  const stopped = item({
    renewalAnchor: '2027-06-01',
    cycle: 'monthly',
    trialEndDate: '2026-12-10',
    status: 'stopped',
  });
  assert.equal(nextRenewalDate(stopped, '2027-05-01'), '2026-12-10', 'アンカーは終了日のまま');
});

// --- 受け入れ条件6: 警告判定 ---

test('warnDaysFor: 既定値はサイクル別、上書きがあれば上書きを使う', () => {
  assert.equal(warnDaysFor(item({ cycle: 'monthly' })), 7);
  assert.equal(warnDaysFor(item({ cycle: 'yearly' })), 30);
  assert.equal(warnDaysFor(item({ cycle: 'monthly', warnDaysOverride: 3 })), 3);
  assert.equal(warnDaysFor(item({ cycle: 'yearly', warnDaysOverride: 3 })), 3);
  assert.equal(warnDaysFor(item({ cycle: 'monthly', warnDaysOverride: 0 })), 0, '0は上書きとして有効');
  assert.equal(warnDaysFor(item({ cycle: 'monthly', warnDaysOverride: null })), 7, 'null は未設定');
  assert.equal(warnDaysFor(item({ cycle: 'monthly', warnDaysOverride: undefined })), 7);
});

test('warnDaysFor: サイクルが不正で上書きも無ければ null', () => {
  assert.equal(warnDaysFor(item({ cycle: 'Monthly' })), null);
  assert.equal(warnDaysFor(item({ cycle: ' monthly' })), null);
  assert.equal(warnDaysFor(item({ cycle: '' })), null);
  assert.equal(warnDaysFor(item({ cycle: null })), null);
  assert.equal(warnDaysFor(item({ cycle: 'quarterly' })), null);
  // プロトタイプ由来の値（関数など）を返さない
  assert.equal(warnDaysFor(item({ cycle: 'toString' })), null);
  assert.equal(warnDaysFor(item({ cycle: 'constructor' })), null);
  assert.equal(warnDaysFor(item({ cycle: 'valueOf' })), null);
  assert.equal(warnDaysFor(null), null);
  assert.equal(warnDaysFor(undefined), null);
  // サイクルが不正でも上書きがあればそれを返す
  assert.equal(warnDaysFor(item({ cycle: 'quarterly', warnDaysOverride: 5 })), 5);
});

// --- 受け入れ条件11（追加分 2026-12-01）: warnDaysOverride の検査（裁定#66）---

test('warnDaysFor: 上書き値は0〜365の整数のみ有効。それ以外は null（既定値へ戻さない / 裁定#66）', () => {
  const withOverride = (warnDaysOverride) =>
    warnDaysFor(item({ cycle: 'monthly', warnDaysOverride }));

  // 有効な値（境界を含む）。期待値はテスト側に直書きする
  assert.equal(withOverride(0), 0, '0 は上書きとして有効');
  assert.equal(withOverride(1), 1);
  assert.equal(withOverride(7), 7);
  assert.equal(withOverride(30), 30);
  assert.equal(withOverride(365), 365, '365 は上書きとして有効');

  // 「上書きが無い」と「上書きが不正」を分ける。無い場合だけ既定値へ戻る
  assert.equal(withOverride(null), 7, 'null は未設定なので既定値');
  assert.equal(withOverride(undefined), 7, 'undefined は未設定なので既定値');

  // チケットが挙げた不正値。既定値（7）へ黙って戻さず null にする
  assert.equal(withOverride({}), null);
  assert.equal(withOverride('3'), null, '数値に見える文字列も上書きとして採用しない');
  assert.equal(withOverride(-5), null);
  assert.equal(withOverride(366), null);
  assert.equal(withOverride(1.5), null);

  // 範囲の境界のすぐ外側
  assert.equal(withOverride(-1), null, '0 の1つ外');
  assert.equal(withOverride(366), null, '365 の1つ外');
  assert.equal(withOverride(0.5), null);
  assert.equal(withOverride(364.5), null);
  assert.equal(withOverride(365.5), null);
  assert.equal(withOverride(10000), null);

  // 年額でも同じ（既定値30へ戻さない）
  assert.equal(warnDaysFor(item({ cycle: 'yearly', warnDaysOverride: 366 })), null);
  assert.equal(warnDaysFor(item({ cycle: 'yearly', warnDaysOverride: '30' })), null);
  assert.equal(warnDaysFor(item({ cycle: 'yearly', warnDaysOverride: null })), 30);

  // サイクルが不正でも上書きが妥当ならその値（上書きの検査がサイクルの判定を巻き込まない）
  assert.equal(warnDaysFor(item({ cycle: 'quarterly', warnDaysOverride: 5 })), 5);
  assert.equal(warnDaysFor(item({ cycle: 'quarterly', warnDaysOverride: 366 })), null);

  // -0 は整数かつ範囲内なので有効（0 と同じ「警告しない」設定になる）
  assert.equal(Object.is(withOverride(-0), -0), true);
});

test('変形: warnDaysOverride の値の形（大文字小文字 / 空白 / 引用符・記号 / 値の形）', () => {
  const withOverride = (warnDaysOverride) =>
    warnDaysFor(item({ cycle: 'monthly', warnDaysOverride }));
  const invalid = [
    // 値の形
    [], [7], [7, 7], {}, { valueOf: () => 7 }, { toString: () => '7' }, { warnDays: 7 },
    true, false, NaN, Infinity, -Infinity, 7n, () => 7, Number,
    // 数値に見える文字列（空白・引用符・記号・大文字小文字の変形）
    '7', '0', '365', '7.0', '07', '0x7', '7e0',
    ' 7', '7 ', ' 7 ', '', ' ', '\t7', '7\n',
    '+7', '-7', '7;', '"7"', "'7'", '(7)', '7日',
    '７', '０',
    'seven', 'Seven', 'SEVEN', 'Infinity', 'NaN', 'null', 'TRUE',
  ];
  for (const value of invalid) {
    assert.equal(withOverride(value), null, `上書きとして採用してしまった: ${String(value)}`);
  }
  // 数値そのものだけが有効（検査が空振りしていないことの確認）
  assert.equal(withOverride(7), 7);
  assert.equal(withOverride(0), 0);
  assert.equal(withOverride(365), 365);
});

test('alertState: 不正な上書き値でも「本日更新」は出続ける（失われるのは事前警告だけ）', () => {
  // 影響範囲の確認。alertState の today 判定は daysUntilDue === 0 だけを見る
  for (const warnDaysOverride of [{}, '3', -5, 366, 1.5]) {
    const subject = item({ renewalAnchor: '2026-11-23', cycle: 'monthly', warnDaysOverride });
    assert.equal(alertState(subject, '2026-11-23'), 'today', String(warnDaysOverride));
    // 事前警告は出ない（既定の7日へ戻っていればここが warn になる）
    const soon = item({ renewalAnchor: '2026-11-25', cycle: 'monthly', warnDaysOverride });
    assert.equal(alertState(soon, '2026-11-23'), 'none', String(warnDaysOverride));
  }
  // 上書きが無ければ既定の7日で warn になる（上の none が「既定値へ戻っていない」ことの裏取り）
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-25', cycle: 'monthly', warnDaysOverride: null }), '2026-11-23'),
    'warn',
  );
});

test('alertState: 月額は7日前が境界（8日前は none / 7日前は warn）', () => {
  const monthly = (todayISO) =>
    alertState(item({ renewalAnchor: '2026-12-01', cycle: 'monthly' }), todayISO);
  assert.equal(monthly('2026-11-22'), 'none', '9日前');
  assert.equal(monthly('2026-11-23'), 'none', '8日前');
  assert.equal(monthly('2026-11-24'), 'warn', '7日前（境界）');
  assert.equal(monthly('2026-11-25'), 'warn', '6日前');
  assert.equal(monthly('2026-11-30'), 'warn', '1日前');
  assert.equal(monthly('2026-12-01'), 'today', '当日');
  assert.equal(monthly('2026-12-02'), 'none', '翌日は1期進んで30日先になるので警告の外');
});

test('alertState: 年額は30日前が境界（31日前は none / 30日前は warn）', () => {
  const yearly = (todayISO) =>
    alertState(item({ renewalAnchor: '2027-01-01', cycle: 'yearly' }), todayISO);
  assert.equal(yearly('2026-11-30'), 'none', '32日前');
  assert.equal(yearly('2026-12-01'), 'none', '31日前');
  assert.equal(yearly('2026-12-02'), 'warn', '30日前（境界）');
  assert.equal(yearly('2026-12-03'), 'warn', '29日前');
  assert.equal(yearly('2026-12-31'), 'warn', '1日前');
  assert.equal(yearly('2027-01-01'), 'today', '当日');
  assert.equal(yearly('2027-01-02'), 'none', '翌日（次回は1年後）');
});

test('alertState: 個別上書きがあるときの境界', () => {
  const override3 = (todayISO) =>
    alertState(
      item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 3 }),
      todayISO,
    );
  assert.equal(override3('2026-11-27'), 'none', '4日前');
  assert.equal(override3('2026-11-28'), 'warn', '3日前（境界）');
  assert.equal(override3('2026-11-30'), 'warn', '1日前');
  assert.equal(override3('2026-12-01'), 'today');

  const override0 = (todayISO) =>
    alertState(
      item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 0 }),
      todayISO,
    );
  assert.equal(override0('2026-11-30'), 'none', '1日前でも警告しない');
  assert.equal(override0('2026-11-24'), 'none', '既定の7日前でも警告しない');
  assert.equal(override0('2026-12-01'), 'today', '当日は常に today');
});

test('alertState: 停止済みで凍結日が過去なら none', () => {
  const stopped = item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'stopped' });
  assert.equal(daysUntilDue(stopped, '2026-11-23') < 0, true, '日数は負');
  assert.equal(alertState(stopped, '2026-11-23'), 'none');
  // 停止済みでも凍結日が当日なら today、警告日数の内側なら warn（繰り越しとは別の話）
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-23', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    'today',
  );
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-25', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    'warn',
  );
});

test('alertState: 不正入力は none（例外を投げない）', () => {
  assert.equal(alertState(item({ renewalAnchor: '2026-02-30' }), '2026-11-23'), 'none');
  assert.equal(alertState(item({ cycle: 'quarterly' }), '2026-11-23'), 'none');
  assert.equal(alertState(item(), ''), 'none');
  assert.equal(alertState(null, '2026-11-23'), 'none');
  assert.equal(alertState(undefined, undefined), 'none');
  assert.equal(alertState({}, '2026-11-23'), 'none');
  // 上書きが数値でなければ警告の判定に使わない（当日判定は生きる）
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-30', cycle: 'monthly', warnDaysOverride: '7' }), '2026-11-23'),
    'none',
  );
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-23', cycle: 'monthly', warnDaysOverride: '7' }), '2026-11-23'),
    'today',
  );
  assert.equal(
    alertState(item({ renewalAnchor: '2026-11-30', cycle: 'monthly', warnDaysOverride: -1 }), '2026-11-23'),
    'none',
  );
});

test('daysUntilDue: 繰り越し後の更新日までの日数', () => {
  assert.equal(daysUntilDue(item({ renewalAnchor: '2026-12-01', cycle: 'monthly' }), '2026-11-23'), 8);
  assert.equal(daysUntilDue(item({ renewalAnchor: '2026-11-23', cycle: 'monthly' }), '2026-11-23'), 0);
  assert.equal(
    daysUntilDue(item({ renewalAnchor: '2026-01-31', cycle: 'monthly' }), '2026-03-01'),
    30,
    '2026-03-31 までの日数',
  );
  assert.equal(
    daysUntilDue(item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    -601,
  );
  assert.equal(daysUntilDue(item({ cycle: 'quarterly' }), '2026-11-23'), null);
  assert.equal(daysUntilDue(null, '2026-11-23'), null);
});

// --- 受け入れ条件7: その他 ---

test('isDueInMonth: 繰り越し後の更新日が当月かどうかで判定する', () => {
  const monthly = item({ renewalAnchor: '2026-11-05', cycle: 'monthly' });
  assert.equal(isDueInMonth(monthly, '2026-11-23'), false, '次回は2026-12-05なので当月ではない');
  assert.equal(isDueInMonth(monthly, '2026-11-01'), true, '次回は2026-11-05で当月');
  assert.equal(isDueInMonth(monthly, '2026-11-05'), true, '当日');
  assert.equal(isDueInMonth(monthly, '2026-12-01'), true, '次回は2026-12-05');
});

test('isDueInMonth: 月末の当日も true', () => {
  assert.equal(isDueInMonth(item({ renewalAnchor: '2026-11-30', cycle: 'monthly' }), '2026-11-30'), true);
  // 月末クリップで当月に収まるケース
  assert.equal(isDueInMonth(item({ renewalAnchor: '2026-01-31', cycle: 'monthly' }), '2026-02-01'), true);
  assert.equal(isDueInMonth(item({ renewalAnchor: '2026-01-31', cycle: 'monthly' }), '2026-03-01'), true);
});

test('isDueInMonth: 年額・停止済み・不正入力', () => {
  assert.equal(isDueInMonth(item({ renewalAnchor: '2027-01-01', cycle: 'yearly' }), '2026-12-02'), false);
  // 月だけでなく年も一致していること（月だけ比べる実装はここで落ちる）
  assert.equal(isDueInMonth(item({ renewalAnchor: '2027-01-15', cycle: 'yearly' }), '2026-01-10'), false);
  assert.equal(isDueInMonth(item({ renewalAnchor: '2027-11-23', cycle: 'yearly' }), '2026-11-23'), false);
  assert.equal(isDueInMonth(item({ renewalAnchor: '2027-01-15', cycle: 'yearly' }), '2027-01-01'), true);
  // 停止済みは繰り越さないので、凍結日が過去なら当月ではない
  assert.equal(
    isDueInMonth(item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    false,
  );
  assert.equal(
    isDueInMonth(item({ renewalAnchor: '2026-11-01', cycle: 'monthly', status: 'stopped' }), '2026-11-23'),
    true,
    '停止済みでも凍結日が当月なら true',
  );
  assert.equal(isDueInMonth(item({ cycle: 'quarterly' }), '2026-11-23'), false);
  assert.equal(isDueInMonth(null, '2026-11-23'), false);
  assert.equal(isDueInMonth(item(), ''), false);
});

test('sortByDueAsc: 昇順に並べ、元の配列を破壊しない', () => {
  const far = item({ renewalAnchor: '2027-03-01', cycle: 'yearly' });
  const near = item({ renewalAnchor: '2026-11-25', cycle: 'monthly' });
  const today = item({ renewalAnchor: '2026-11-23', cycle: 'monthly' });
  const input = [far, near, today];
  const snapshot = [...input];

  const sorted = sortByDueAsc(input, '2026-11-23');
  assert.deepEqual(sorted, [today, near, far]);
  assert.notEqual(sorted, input, '新しい配列を返す');
  assert.deepEqual(input, snapshot, '元の配列が変化していない');
  assert.equal(input[0], far, '元の配列の順序が保たれている');
});

test('sortByDueAsc: 同じ日のものは入力順を保つ（安定ソート）', () => {
  const first = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 1 });
  const second = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 2 });
  const third = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 3 });
  const earlier = item({ renewalAnchor: '2026-11-24', cycle: 'monthly' });

  const sorted = sortByDueAsc([first, second, third, earlier], '2026-11-23');
  assert.deepEqual(sorted, [earlier, first, second, third]);
  // 入力順を入れ替えると出力順も入れ替わる（並びが固定されていないことの確認）
  const reversed = sortByDueAsc([third, second, first, earlier], '2026-11-23');
  assert.deepEqual(reversed, [earlier, third, second, first]);
});

test('sortByDueAsc: エンジンの安定ソートを奪っても入力順が保たれる（裁定#67）', () => {
  // 同値4件（3件以上）＋日数が異なる1件＋daysUntilDue が null の3件
  const a = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 1 });
  const b = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 2 });
  const c = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 3 });
  const d = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', warnDaysOverride: 4 });
  const earlier = item({ renewalAnchor: '2026-11-24', cycle: 'monthly' });
  const brokenA = item({ renewalAnchor: '2026-02-30', cycle: 'monthly' });
  const brokenB = item({ cycle: 'quarterly' });
  const brokenC = item({ renewalAnchor: '2026-13-01', cycle: 'monthly' });

  const nativeSort = Array.prototype.sort;
  // 「正しい順序には並べるが、比較結果が0の要素の相対順序を反転させる」ソート。
  // エンジンの安定性に頼った実装はここで落ちる（index のタイブレークがあれば比較結果は0にならない）
  const unstableSort = function unstableSort(compare) {
    const compareFn = typeof compare === 'function'
      ? compare
      : (x, y) => {
        const xs = String(x);
        const ys = String(y);
        if (xs < ys) return -1;
        return xs > ys ? 1 : 0;
      };
    const decorated = Array.prototype.map.call(this, (value, index) => ({ value, index }));
    nativeSort.call(decorated, (x, y) => {
      const result = compareFn(x.value, y.value);
      if (result < 0) return -1;
      if (result > 0) return 1;
      return y.index - x.index;
    });
    for (let i = 0; i < decorated.length; i += 1) this[i] = decorated[i].value;
    return this;
  };

  let selfCheck;
  let sorted;
  let reversed;
  Array.prototype.sort = unstableSort;
  try {
    // 差し替えたソートが本当に不安定であることを同じ状態で確認する（検出器が生きていること）
    selfCheck = ['x1', 'x2', 'x3'].sort(() => 0);
    sorted = sortByDueAsc([a, b, c, d, earlier, brokenA, brokenB, brokenC], '2026-11-23');
    reversed = sortByDueAsc([d, c, b, a, earlier, brokenC, brokenB, brokenA], '2026-11-23');
  } finally {
    Array.prototype.sort = nativeSort;
  }

  assert.equal(Array.prototype.sort, nativeSort, 'Array.prototype.sort を復元できていない');
  assert.deepEqual(
    selfCheck,
    ['x3', 'x2', 'x1'],
    '差し替えたソートが安定になっている（この検査は空振りしている）',
  );
  assert.deepEqual(
    sorted,
    [earlier, a, b, c, d, brokenA, brokenB, brokenC],
    '同値の入力順が保たれていない（エンジンの安定ソートに依存している）',
  );
  assert.deepEqual(
    reversed,
    [earlier, d, c, b, a, brokenC, brokenB, brokenA],
    '入力順を変えたときに出力順が追随していない',
  );
});

test('sortByDueAsc: 不正日付の要素は末尾にまとめ、その中では入力順を保つ', () => {
  const brokenA = item({ renewalAnchor: '2026-02-30', cycle: 'monthly' });
  const brokenB = item({ cycle: 'quarterly' });
  const ok = item({ renewalAnchor: '2026-12-01', cycle: 'monthly' });
  const stopped = item({ renewalAnchor: '2025-04-01', cycle: 'monthly', status: 'stopped' });

  const sorted = sortByDueAsc([brokenA, ok, brokenB, stopped], '2026-11-23');
  assert.deepEqual(sorted, [stopped, ok, brokenA, brokenB], '過去日（負の日数）は先頭側、nullは末尾');
});

test('sortByDueAsc: 配列でない入力は空配列', () => {
  assert.deepEqual(sortByDueAsc(null, '2026-11-23'), []);
  assert.deepEqual(sortByDueAsc(undefined, '2026-11-23'), []);
  assert.deepEqual(sortByDueAsc('x', '2026-11-23'), []);
  assert.deepEqual(sortByDueAsc({ 0: item(), length: 1 }, '2026-11-23'), []);
  assert.deepEqual(sortByDueAsc([], '2026-11-23'), []);
  // todayISO が不正なら全件 null 扱いで入力順のまま
  const a = item({ renewalAnchor: '2026-12-01' });
  const b = item({ renewalAnchor: '2026-11-25' });
  assert.deepEqual(sortByDueAsc([a, b], 'bad-date'), [a, b]);
});

// --- 受け入れ条件8: 現在時刻への依存と overdue が無いことの静的検査 ---

test('js/dates.js: Date.now / 引数なしの new Date() / overdue を含まない', () => {
  const source = fs.readFileSync(path.join(ROOT, 'js', 'dates.js'), 'utf8');
  assert.ok(source.length > 0, 'js/dates.js が空（検査が空振りしている）');

  // 検出器が生きていることを先に確認する（空白・改行の挟み込みで逃げられないこと）
  const detectors = [
    [/\bDate\s*\.\s*now\b/, ['Date.now()', 'Date . now()', 'Date.now ()']],
    [/\bnew\s+Date\s*\(\s*\)/, ['new Date()', 'new  Date ( )']],
    // alertState の戻り値なので識別子ではなく「値」。大文字小文字を変えただけの値も
    // 同じく誤りなので、ここは大文字小文字を無視して照合する
    [/overdue/i, ['overdue', 'OVERDUE', 'Overdue']],
  ];
  for (const [pattern, samples] of detectors) {
    for (const sample of samples) {
      assert.ok(pattern.test(sample), `検出器が見逃している: ${sample}`);
    }
    assert.ok(!pattern.test(source), `js/dates.js に ${pattern} に一致する箇所がある`);
  }
  // 現在時刻を読む他の経路も置かない
  assert.ok(!/\bperformance\s*\.\s*now\b/.test(source));
  assert.ok(!/\bnew\s+Date\b/.test(source), '日付の生成は Date.UTC の算術だけで行う');
});

test('alertState: 戻り値は today / warn / none の3値しか現れない', () => {
  const allowed = ['today', 'warn', 'none'];
  const anchors = [
    '2025-04-01', '2026-01-31', '2026-02-28', '2026-11-01', '2026-11-23', '2026-11-30',
    '2026-12-01', '2027-01-01', '2028-02-29', '2026-02-30', '', null, undefined, 20261123,
  ];
  const todays = [
    '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-30', '2026-12-01', '2026-12-02',
    '2027-01-01', '2029-03-01', 'bad', '', null,
  ];
  const cycles = ['monthly', 'yearly', 'Monthly', 'quarterly', '', null, 'toString'];
  const statuses = ['active', 'stopped', 'Stopped', '', null, undefined];
  const overrides = [null, undefined, 0, 1, 7, 30, 365, -1, '7', 1.5, NaN];

  const seen = new Set();
  let count = 0;
  for (const renewalAnchor of anchors) {
    for (const todayISO of todays) {
      for (const cycle of cycles) {
        for (const status of statuses) {
          for (const warnDaysOverride of overrides) {
            const state = alertState({ renewalAnchor, cycle, status, warnDaysOverride }, todayISO);
            assert.ok(allowed.includes(state), `3値以外が返った: ${String(state)}`);
            seen.add(state);
            count += 1;
          }
        }
      }
    }
  }
  assert.equal(count, 14 * 11 * 7 * 6 * 11, '組み合わせの総数が想定と違う（検査が空振りしている）');
  assert.deepEqual([...seen].sort(), ['none', 'today', 'warn'], '3値すべてが実際に現れている');
});

test('純粋関数: 同じ引数なら常に同じ結果を返し、引数を書き換えない', () => {
  const source = item({ renewalAnchor: '2026-01-31', cycle: 'monthly' });
  const frozen = Object.freeze({ ...source });
  assert.equal(nextRenewalDate(frozen, '2026-03-01'), '2026-03-31');
  assert.equal(nextRenewalDate(frozen, '2026-03-01'), '2026-03-31', '2回目も同じ');
  assert.equal(alertState(frozen, '2026-03-25'), 'warn');
  assert.deepEqual(frozen, source, '引数のオブジェクトを書き換えない');
});

// --- 入力の変形（大文字小文字 / 空白 / 引用符・記号 / 値の形）---

test('変形: 日付文字列は YYYY-MM-DD 丁度のみを受ける', () => {
  const variants = [
    '2026-11-23 ', ' 2026-11-23', ' 2026-11-23 ', '2026-11-23\n', '\t2026-11-23',
    '2026 - 11 - 23', '2026-11-23T00:00:00Z', '2026-11-23T00:00:00+09:00',
    '2026/11/23', '2026.11.23', '20261123', '2026-11', '2026',
    '"2026-11-23"', "'2026-11-23'", '`2026-11-23`', '(2026-11-23)',
    '+2026-11-23', '-2026-11-23', '2026-11-23;', '2026年11月23日',
    '２０２６-１１-２３', '0226-11-23', '226-11-23', '02026-11-23',
    '2026-011-23', '2026-11-023', 'Nov 23, 2026', 'today',
  ];
  for (const value of variants) {
    assert.equal(diffDays(value, '2026-11-23'), null, `from として受けてしまった: ${value}`);
    assert.equal(diffDays('2026-11-23', value), null, `to として受けてしまった: ${value}`);
    assert.equal(addMonthsClip(value, 1), null, `アンカーとして受けてしまった: ${value}`);
    assert.equal(nextRenewalDate(item({ renewalAnchor: value }), '2026-11-23'), null, value);
    assert.equal(nextRenewalDate(item(), value), null, `todayISO として受けてしまった: ${value}`);
  }
  // 受けるのはこの形だけ
  assert.equal(diffDays('2026-11-23', '2026-11-23'), 0);
  assert.equal(addMonthsClip('2026-11-23', 1), '2026-12-23');
});

test('変形: 日付の値の形（空 / null / undefined / 数値 / 配列 / オブジェクト）', () => {
  const values = [
    '', null, undefined, 0, -1, 20261123, NaN, Infinity, true, false,
    [], ['2026-11-23'], {}, { toString: () => '2026-11-23' },
  ];
  for (const value of values) {
    assert.equal(diffDays(value, '2026-11-23'), null, `from: ${String(value)}`);
    assert.equal(addMonthsClip(value, 1), null, `anchor: ${String(value)}`);
    assert.equal(nextRenewalDate(item(), value), null, `today: ${String(value)}`);
    assert.equal(isTrial(item({ trialEndDate: value }), '2026-11-23'), false, `trial: ${String(value)}`);
  }
});

test('変形: status は大文字小文字と空白を区別する（stopped 丁度のみ停止扱い）', () => {
  const anchor = '2025-04-01';
  const withStatus = (status) =>
    nextRenewalDate(item({ renewalAnchor: anchor, cycle: 'monthly', status }), '2026-11-23');
  assert.equal(withStatus('stopped'), '2025-04-01', '停止は繰り越さない');
  for (const status of ['Stopped', 'STOPPED', ' stopped', 'stopped ', '"stopped"', 'stop', '', null, undefined, 0, true]) {
    assert.equal(withStatus(status), '2026-12-01', `停止扱いになってしまった: ${String(status)}`);
  }
});

test('変形: trialEndDate が空文字・空白のみなら通常課金として扱う', () => {
  for (const trialEndDate of ['', ' ', '\t', null, undefined]) {
    const subject = item({ renewalAnchor: '2026-12-01', cycle: 'monthly', trialEndDate });
    assert.equal(isTrial(subject, '2026-11-23'), false, String(trialEndDate));
  }
  // trialEndDate が空文字だと anchorFor は renewalAnchor を使わない（?? は空文字を通す）ため
  // 次回更新日は求められない。入力の検証は js/model.js の責務なのでここでは null に倒す
  assert.equal(
    nextRenewalDate(item({ renewalAnchor: '2026-12-01', cycle: 'monthly', trialEndDate: '' }), '2026-11-23'),
    null,
  );
});
