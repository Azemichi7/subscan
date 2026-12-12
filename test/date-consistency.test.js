// T-004 受け入れ条件10: js/model.js と js/dates.js の日付判定が一致することの検査（裁定#57）
//
// なぜ必要か:
//   日付の妥当性判定と閏年規則は、相互 import 禁止（js/ 配下の依存を作らない）という構造上の都合で
//   model.js と dates.js の2箇所に別実装として存在する。重複は消せないので、
//   「片方だけ直したら落ちる」検査で守る。注記だけでは人の注意力に依存するため機械検査にする。
//
// 一致させる範囲（この検査の対象）:
//   - 暦として存在する日付かどうか
//   - 各月の日数と閏年規則（4年・100年・400年）
// 一致させない範囲（対象外 / 裁定#58）:
//   - 入力の寛容さ。trim は model.js の責務で、dates.js が空白を弾くのは上流のバグを隠さないため。
//     したがってこの検査の入力は「空白を含まない YYYY-MM-DD 丁度の文字列」に限る
//
// 判定の取り方（新しい export を増やさず、外から振る舞いだけで比較する。T-002 は承認済みのため実装を触らない）:
//   - model.js 側: validate({ ..., renewalAnchor: iso }).errors に 'renewalAnchor.invalid' が出るか
//   - dates.js 側: diffDays(iso, iso) が null かどうか
//
// 期待値はどちらの実装からも取らず、テスト側に直書きした表で確認する（裁定#23）。
// 両方が同じように壊れた場合を検出するため。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../js/model.js';
import { daysInMonth, diffDays } from '../js/dates.js';

// 検査対象の年（範囲内）。2100 は閏年でない（100年規則）/ 2000・2400 は閏年（400年規則）。
// 宣言した年の範囲の両端（1000 / 9999）を必ず入れる（裁定#65。片側だけだと逆側の穴を見逃す）。
// 範囲外の年は混ぜない（裁定#72。下の別テストで見る）
const YEARS = [1000, 1999, 2000, 2024, 2025, 2027, 2028, 2100, 2400, 9999];
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const DAYS = [28, 29, 30, 31];

// テスト側に直書きした期待値。実装の定数・関数からは取らない
const LAST_DAY_BY_MONTH = {
  1: 31, 3: 31, 4: 30, 5: 31, 6: 30, 7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31,
};
const FEB_DAYS_BY_YEAR = {
  1000: 28, // 4の倍数だが100の倍数で400の倍数ではない（1000 % 400 === 200）
  1999: 28,
  2000: 29, // 400の倍数は閏年
  2024: 29,
  2025: 28,
  2027: 28,
  2028: 29,
  2100: 28, // 4の倍数だが100の倍数なので閏年ではない
  2400: 29, // 400の倍数は閏年
  9999: 28, // 4の倍数でない（9999 % 4 === 3）
};

const pad2 = (value) => String(value).padStart(2, '0');
// 年も4桁ゼロ埋めにする。`${year}` の直埋めだと年1000未満が '1-01-28' の形になり、
// 「4桁年として範囲外か」ではなく「桁数が足りないか」を検査してしまう
const pad4 = (value) => String(value).padStart(4, '0');
const iso = (year, month, day) => `${pad4(year)}-${pad2(month)}-${pad2(day)}`;

// ダミーの項目。POの実際の契約情報は使わない。
// renewalAnchor 以外は妥当な値にしておき、判定は 'renewalAnchor.invalid' の有無だけで見る
const withAnchor = (anchorISO) => ({
  name: 'ダミー配信',
  amount: 1000,
  cycle: 'monthly',
  renewalAnchor: anchorISO,
});

const modelRejects = (anchorISO) =>
  validate(withAnchor(anchorISO)).errors.some((error) => error.code === 'renewalAnchor.invalid');

const datesRejects = (anchorISO) => diffDays(anchorISO, anchorISO) === null;

// テスト側の期待値（この表だけが真）
const expectedLastDay = (year, month) =>
  month === 2 ? FEB_DAYS_BY_YEAR[year] : LAST_DAY_BY_MONTH[month];

test('model.js と dates.js が「暦として存在する日付か」で同じ答えを返す', () => {
  let checked = 0;
  let acceptedCount = 0;
  let rejectedCount = 0;

  for (const year of YEARS) {
    for (const month of MONTHS) {
      for (const day of DAYS) {
        const value = iso(year, month, day);
        assert.ok(!/\s/.test(value), `検査の入力に空白が混ざっている: ${value}`);

        const fromModel = modelRejects(value);
        const fromDates = datesRejects(value);
        assert.equal(
          fromDates,
          fromModel,
          `${value} の判定が食い違っている（model.js: ${fromModel ? '不正' : '妥当'} /`
            + ` dates.js: ${fromDates ? '不正' : '妥当'}）`,
        );

        // 期待値はテスト側の表から取る。両方が同じように壊れた場合もここで落ちる
        const expectedRejected = day > expectedLastDay(year, month);
        assert.equal(fromDates, expectedRejected, `${value} の期待値と違う（dates.js）`);
        assert.equal(fromModel, expectedRejected, `${value} の期待値と違う（model.js）`);

        checked += 1;
        if (expectedRejected) rejectedCount += 1;
        else acceptedCount += 1;
      }
    }
  }

  assert.equal(checked, 10 * 12 * 4, '総当たりの件数が想定と違う（検査が空振りしている）');
  assert.ok(acceptedCount > 0, '妥当と判定されたケースが1件もない（検査が空振りしている）');
  assert.ok(rejectedCount > 0, '不正と判定されたケースが1件もない（検査が空振りしている）');
});

test('2月の日数が両実装で一致し、4年・100年・400年の規則どおりになる', () => {
  for (const [year, expected] of Object.entries(FEB_DAYS_BY_YEAR)) {
    const y = Number(year);
    // dates.js の月日数そのもの
    assert.equal(daysInMonth(y, 2), expected, `dates.js の ${y}年2月の日数`);
    // 2月末日は両方が妥当と判定し、その翌日は両方が不正と判定する
    const lastDay = iso(y, 2, expected);
    const overflow = iso(y, 2, expected + 1);
    assert.equal(datesRejects(lastDay), false, `dates.js が ${lastDay} を不正にしている`);
    assert.equal(modelRejects(lastDay), false, `model.js が ${lastDay} を不正にしている`);
    assert.equal(datesRejects(overflow), true, `dates.js が ${overflow} を受け入れている`);
    assert.equal(modelRejects(overflow), true, `model.js が ${overflow} を受け入れている`);
  }
  // 2100年2月29日は存在しない（4の倍数だけで閏年を判定する実装はここで落ちる）
  assert.equal(datesRejects('2100-02-29'), true);
  assert.equal(modelRejects('2100-02-29'), true);
  // 2000年・2400年2月29日は存在する
  assert.equal(datesRejects('2000-02-29'), false);
  assert.equal(modelRejects('2000-02-29'), false);
  assert.equal(datesRejects('2400-02-29'), false);
  assert.equal(modelRejects('2400-02-29'), false);
});

test('各月の末日と「末日＋1日」で両実装が一致する', () => {
  for (const year of YEARS) {
    for (const month of MONTHS) {
      const last = expectedLastDay(year, month);
      assert.equal(daysInMonth(year, month), last, `dates.js の ${year}-${pad2(month)} の日数`);

      const lastISO = iso(year, month, last);
      assert.equal(datesRejects(lastISO), false, `dates.js が ${lastISO} を不正にしている`);
      assert.equal(modelRejects(lastISO), false, `model.js が ${lastISO} を不正にしている`);

      if (last < 31) {
        const overflowISO = iso(year, month, last + 1);
        assert.equal(datesRejects(overflowISO), true, `dates.js が ${overflowISO} を受け入れている`);
        assert.equal(modelRejects(overflowISO), true, `model.js が ${overflowISO} を受け入れている`);
      }
    }
  }
});

test('月・日が範囲外の値は両実装で不正になる', () => {
  // 空白を含まない形だけを使う（寛容さの差は一致検査の対象外）
  const values = [
    '2026-00-01', '2026-13-01', '2026-99-01',
    '2026-01-00', '2026-01-32', '2026-01-99',
    '2027-02-29', '2026-02-30', '2026-04-31', '2026-06-31', '2026-09-31', '2026-11-31',
  ];
  for (const value of values) {
    assert.equal(datesRejects(value), true, `dates.js が ${value} を受け入れている`);
    assert.equal(modelRejects(value), true, `model.js が ${value} を受け入れている`);
  }
});

test('一致検査の対象外: 入力の寛容さ（空白の扱い）は意図的に違う（裁定#58）', () => {
  // dates.js は 'YYYY-MM-DD' 丁度しか受けない。trim は model.js の責務であり、
  // 空白付きが dates.js に届くのは呼び出し側の誤りなので、ここで寛容にせず上流のバグを見えるままにする。
  // この差は一致検査の対象にしないため、上の総当たりの入力からは空白付きを除いてある
  for (const value of [' 2026-11-23', '2026-11-23 ', ' 2026-11-23 ']) {
    assert.equal(diffDays(value, value), null, `dates.js が空白付きを受け入れている: ${value}`);
  }
  // 空白を除いた同じ日付は両方が妥当と判定する（上の差が「日付の解釈」の違いでないことの確認）
  assert.equal(datesRejects('2026-11-23'), false);
  assert.equal(modelRejects('2026-11-23'), false);
});

// --- 範囲外の年（裁定#72）---
// 既存の総当たり2本は期待値を「日が月末を超えるかどうか」だけで作っているため、
// 年の範囲で不正になる年を YEARS に混ぜると、両実装が一致していてもテスト側の期待値の式が
// 成り立たず落ちる。そのため範囲外の年は「両実装がそろって不正と判定する」ことだけを別に見る。
// なお空白付きの形はここでも使わない（寛容さの差は一致検査の対象外 / 裁定#58）。
const OUT_OF_RANGE_YEARS = [1, 999];
// どちらも閏年ではない（1 % 4 === 1 / 999 % 4 === 3）。期待値はテスト側の表から取る（裁定#23）
const FEB_DAYS_BY_OUT_OF_RANGE_YEAR = { 1: 28, 999: 28 };

test('年の範囲（1000〜9999）の外側は両実装がそろって不正と判定する（裁定#72）', () => {
  let checked = 0;

  for (const year of OUT_OF_RANGE_YEARS) {
    for (const month of MONTHS) {
      const last = month === 2 ? FEB_DAYS_BY_OUT_OF_RANGE_YEAR[year] : LAST_DAY_BY_MONTH[month];
      // 暦としては存在する日だけを使う。こうすると「不正と判定された理由が年の範囲であること」が残る
      for (const day of [1, last]) {
        const value = iso(year, month, day);
        assert.ok(!/\s/.test(value), `検査の入力に空白が混ざっている: ${value}`);
        assert.equal(value.length, 10, `4桁ゼロ埋めになっていない: ${value}`);

        assert.equal(datesRejects(value), true, `dates.js が範囲外の年を受け入れている: ${value}`);
        assert.equal(modelRejects(value), true, `model.js が範囲外の年を受け入れている: ${value}`);

        // 同じ月日を範囲内の下端（1000年）にすると両方が妥当と判定する。
        // 不正の理由が月日ではなく年であることの裏取りであり、検査が空振りしていないことも示す
        const inRange = iso(1000, month, day);
        assert.equal(datesRejects(inRange), false, `dates.js が ${inRange} を不正にしている`);
        assert.equal(modelRejects(inRange), false, `model.js が ${inRange} を不正にしている`);

        checked += 1;
      }
    }
  }

  assert.equal(checked, 2 * 12 * 2, '範囲外の年の検査の件数が想定と違う（検査が空振りしている）');
});

test('年の桁数・符号・記号が違う形も両実装がそろって不正と判定する', () => {
  // 4桁ちょうどでない形、符号つき、引用符や記号で囲んだ形、全角数字。
  // いずれも 'YYYY-MM-DD' ではないので、両実装が同じく不正と判定する
  const values = [
    '10000-01-01', '00999-12-31', '100-01-01', '99-01-01', '0-01-01',
    '+0999-12-31', '-0999-12-31', '+1000-01-01', '-1000-01-01',
    '"0999-12-31"', "'0999-12-31'", '(0999-12-31)', '0999-12-31;',
    '０999-12-31',
  ];
  let checked = 0;
  for (const value of values) {
    assert.equal(datesRejects(value), true, `dates.js が ${value} を受け入れている`);
    assert.equal(modelRejects(value), true, `model.js が ${value} を受け入れている`);
    checked += 1;
  }
  assert.equal(checked, 14, '検査した値の件数が想定と違う（検査が空振りしている）');
  // 4桁ちょうどの範囲内の年なら両方が妥当と判定する（検査が空振りしていないことの確認）
  assert.equal(datesRejects('1000-01-01'), false);
  assert.equal(modelRejects('1000-01-01'), false);
  assert.equal(datesRejects('9999-12-31'), false);
  assert.equal(modelRejects('9999-12-31'), false);
});
