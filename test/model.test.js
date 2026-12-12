// T-002: js/model.js の契約テスト（純粋ロジックなのでブラウザ不要）
//
// 検査を書くときの共通方針（毎ラウンド同じ種類の穴が出たため、4変形を最初から洗う）:
//   1) 大文字小文字 … 列挙値・kind・キー名はJSが区別するので、区別したまま照合する（Monthly は不正）
//   2) 空白 … 前後の半角空白・全角空白(U+3000)・タブ・改行はすべて trim で落ちることを確認する。
//      金額だけは前後の trim のみ許し、途中の空白は amount.invalid であることを確認する（2026-11-29 裁定）
//   3) 引用符・記号 … 金額の , ， ¥ ￥ 円 は許容、日付の区切りは - のみ。引用符混入は不正
//   4) 値の形 … 空文字 / null / undefined / 0 / 負値 / 極端に大きい値 / 型違い / 境界値を1件ずつ置く
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION,
  ERROR_CODES,
  FIELDS,
  newSubscription,
  validate,
  normalize,
  buildBackup,
  readBackup,
} from '../js/model.js';
// 受け入れ条件7のキー集合の一致検査にだけ使う。js/store.js は変更しない（裁定#83・#86）
import { createStore } from '../js/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'model.js'), 'utf8');

// テストデータはダミーのみ（実在する個人情報・契約情報・認証情報を置かない）
const base = () => ({
  name: 'テストサービスA',
  amount: 1000,
  cycle: 'monthly',
  renewalAnchor: '2026-12-01',
  paymentMethod: 'ダミー決済',
  memo: 'ダミーメモ',
  startDate: null,
  trialEndDate: null,
  status: 'active',
  warnDaysOverride: null,
  createdAt: '2026-11-24T00:00:00.000Z',
  updatedAt: '2026-11-24T00:00:00.000Z',
});

const withField = (field, value) => ({ ...base(), [field]: value });

const omitting = (field) => {
  const item = base();
  delete item[field];
  return item;
};

const codesOf = (input) => validate(input).errors.map((error) => error.code);
const codesFor = (field, value) => codesOf(withField(field, value));

// 日付3項目に「暦として有効な値」を置くための土台。
// trialEndDate だけは renewalAnchor と同値でなければならない（2026-12-07 裁定#77）ので、
// 暦としての有効性だけを見たいときは renewalAnchor も同じ値にそろえる。
// startDate / renewalAnchor では withField と同じ（相互関係の検査が無い）
const validDateItem = (field, value) =>
  field === 'trialEndDate'
    ? { ...base(), trialEndDate: value, renewalAnchor: value }
    : withField(field, value);

// 裁定#77 が弾く組み合わせ（テックリード実測 2026-12-07）。
// 古いトライアル終了日だけが残り、renewalAnchor と一致しない形
const MISMATCH = Object.freeze({ trialEndDate: '2025-01-01', renewalAnchor: '2026-12-15' });

// 期待するスキーマのキー（派生値を含まない13キー）
const SCHEMA_KEYS = [
  'id',
  'name',
  'amount',
  'cycle',
  'renewalAnchor',
  'paymentMethod',
  'memo',
  'startDate',
  'trialEndDate',
  'status',
  'warnDaysOverride',
  'createdAt',
  'updatedAt',
];

// チケットが固定した16種。テスト側に独立した定数として持ち、model.js の export と突き合わせる
const EXPECTED_CODES = [
  'name.required',
  'name.tooLong',
  'amount.required',
  'amount.invalid',
  'cycle.invalid',
  'renewalAnchor.required',
  'renewalAnchor.invalid',
  'paymentMethod.tooLong',
  'memo.tooLong',
  'startDate.invalid',
  'trialEndDate.invalid',
  'status.invalid',
  'warnDaysOverride.invalid',
  'schema.version',
  'schema.kind',
  'schema.items',
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------- 基本の形

test('SCHEMA_VERSION は 1', () => {
  assert.equal(SCHEMA_VERSION, 1);
});

test('base() は有効な1件（以降の単項目テストの土台が壊れていないことの確認）', () => {
  assert.deepEqual(validate(base()), { ok: true, errors: [] });
});

test('normalize の戻り値のキーはスキーマの13キーと順序まで一致する', () => {
  assert.deepEqual(Object.keys(normalize(base())), SCHEMA_KEYS);
  assert.deepEqual(Object.keys(newSubscription()), SCHEMA_KEYS);
});

// ---------------------------------------------------------------- name

test('name: 未指定で name.required / 61文字で name.tooLong / 60文字は有効', () => {
  assert.deepEqual(codesOf(omitting('name')), ['name.required']);
  assert.deepEqual(codesFor('name', '値'.repeat(61)), ['name.tooLong']);
  assert.deepEqual(codesFor('name', '値'.repeat(60)), []);
});

test('name 4変形: 空白のみは required / 前後の空白はtrim / 型違いは required', () => {
  // 2) 空白
  for (const blank of ['', ' ', '\u3000', '\t', '\n', '  \u3000\t\n ']) {
    assert.deepEqual(codesFor('name', blank), ['name.required'], `空白のみ: ${JSON.stringify(blank)}`);
  }
  assert.equal(normalize(withField('name', '  テストサービスA  ')).name, 'テストサービスA');
  assert.equal(normalize(withField('name', '\u3000テストサービスA\u3000')).name, 'テストサービスA');
  assert.equal(normalize(withField('name', '\tテストサービスA\r\n')).name, 'テストサービスA');
  // trim は長さ判定より先に効く（前後に空白があっても60文字ちょうどは有効）
  assert.deepEqual(codesFor('name', `  ${'値'.repeat(60)}  `), []);
  // 4) 値の形（型違い・null / undefined）
  for (const wrong of [null, undefined, 0, 123, true, {}, [], ['x']]) {
    assert.deepEqual(codesFor('name', wrong), ['name.required'], `型違い: ${JSON.stringify(wrong)}`);
  }
  // 1) 大文字小文字: name は自由入力なので区別せず保持する（検査対象外の変形）
  assert.equal(normalize(withField('name', 'TestService')).name, 'TestService');
  // 文字数はコードポイントで数える（サロゲートペアを1文字と数える）
  assert.deepEqual(codesFor('name', '\u{1F600}'.repeat(60)), []);
  assert.deepEqual(codesFor('name', '\u{1F600}'.repeat(61)), ['name.tooLong']);
});

// ---------------------------------------------------------------- amount

test('amount: 全角数字・カンマ・¥ を整数へ変換する', () => {
  assert.equal(normalize(withField('amount', '１２３４')).amount, 1234);
  assert.equal(normalize(withField('amount', '1,000')).amount, 1000);
  assert.equal(normalize(withField('amount', '¥1,000')).amount, 1000);
  assert.deepEqual(codesFor('amount', '１２３４'), []);
  assert.deepEqual(codesFor('amount', '1,000'), []);
  assert.deepEqual(codesFor('amount', '¥1,000'), []);
});

test('amount: 小数 / 負値 / 上限超えは amount.invalid', () => {
  assert.deepEqual(codesFor('amount', '1000.5'), ['amount.invalid']);
  assert.deepEqual(codesFor('amount', -1), ['amount.invalid']);
  assert.deepEqual(codesFor('amount', 10000000), ['amount.invalid']);
});

test('amount: 未指定・空文字は amount.required', () => {
  assert.deepEqual(codesOf(omitting('amount')), ['amount.required']);
  for (const blank of [null, undefined, '', ' ', '\u3000', '¥', '円', ' , ']) {
    assert.deepEqual(codesFor('amount', blank), ['amount.required'], `未入力: ${JSON.stringify(blank)}`);
  }
});

test('amount 4変形: 空白・記号・境界値・型違い', () => {
  // 2) 空白（前後の trim は許容。途中の空白は amount.invalid / 2026-11-29 裁定）
  assert.equal(normalize(withField('amount', ' 1000 ')).amount, 1000);
  assert.equal(normalize(withField('amount', ' 1,000 \n')).amount, 1000);
  assert.equal(normalize(withField('amount', '\u3000\t1000\n\u3000')).amount, 1000);
  // 記号を外したあとに trim するので、記号と数字の間の空白も前後の空白として落ちる
  assert.equal(normalize(withField('amount', '¥ 1,000 ')).amount, 1000);
  for (const bad of ['10 00', '  1  2  3  ', '1 000', '1\u3000000', '1\t000', '1 0,0 0']) {
    assert.deepEqual(codesFor('amount', bad), ['amount.invalid'], `途中の空白: ${JSON.stringify(bad)}`);
    assert.equal(normalize(withField('amount', bad)).amount, bad, '原値を保持する');
  }
  // 3) 記号（半角/全角の ¥ と ，、円、複数混在）
  assert.equal(normalize(withField('amount', '￥1,000')).amount, 1000);
  assert.equal(normalize(withField('amount', '1,000円')).amount, 1000);
  assert.equal(normalize(withField('amount', '１，０００')).amount, 1000);
  assert.equal(normalize(withField('amount', '¥ １，０００ 円')).amount, 1000);
  // 3) 記号（許容しないもの）
  for (const bad of ['1000.0', '-1', '+1000', '1-000', '"1000"', "'1000'", '1e3', '0x10', '千円', '1/2']) {
    assert.deepEqual(codesFor('amount', bad), ['amount.invalid'], `不正な記号: ${bad}`);
  }
  // 4) 値の形（境界値）
  assert.deepEqual(codesFor('amount', 0), []);
  assert.equal(normalize(withField('amount', 0)).amount, 0);
  assert.deepEqual(codesFor('amount', '0'), []);
  assert.deepEqual(codesFor('amount', 9999999), []);
  assert.deepEqual(codesFor('amount', '9999999'), []);
  assert.deepEqual(codesFor('amount', '10000000'), ['amount.invalid']);
  assert.deepEqual(codesFor('amount', -0), []);
  assert.equal(Object.is(normalize(withField('amount', -0)).amount, 0), true);
  // 4) 値の形（極端な値・型違い）
  for (const wrong of [
    0.5,
    -1000,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER,
    1e21,
    '99999999999999999999',
    true,
    false,
    {},
    [],
    [1000],
  ]) {
    assert.deepEqual(codesFor('amount', wrong), ['amount.invalid'], `型違い: ${String(wrong)}`);
  }
});

// ---------------------------------------------------------------- cycle

test('cycle: quarterly は cycle.invalid / monthly と yearly は有効', () => {
  assert.deepEqual(codesFor('cycle', 'quarterly'), ['cycle.invalid']);
  assert.deepEqual(codesFor('cycle', 'monthly'), []);
  assert.deepEqual(codesFor('cycle', 'yearly'), []);
});

test('cycle 4変形: 大文字小文字は区別する / 空白はtrim / 未指定も cycle.invalid', () => {
  // 1) 大文字小文字（内部の列挙値。JSの文字列比較は区別する）
  for (const bad of ['Monthly', 'MONTHLY', 'mONTHLY', 'Yearly', 'YEARLY']) {
    assert.deepEqual(codesFor('cycle', bad), ['cycle.invalid'], `大文字小文字: ${bad}`);
  }
  // 2) 空白
  assert.deepEqual(codesFor('cycle', ' monthly '), []);
  assert.deepEqual(codesFor('cycle', '\u3000yearly\n'), []);
  assert.deepEqual(codesFor('cycle', 'month ly'), ['cycle.invalid']);
  // 3) 引用符・記号
  for (const bad of ["'monthly'", '"monthly"', 'monthly;', '月額']) {
    assert.deepEqual(codesFor('cycle', bad), ['cycle.invalid'], `記号: ${bad}`);
  }
  // 4) 値の形（未指定・空・型違い。cycle には既定値がないので required ではなく invalid）
  assert.deepEqual(codesOf(omitting('cycle')), ['cycle.invalid']);
  for (const wrong of ['', ' ', null, undefined, 0, 1, true, {}, ['monthly']]) {
    assert.deepEqual(codesFor('cycle', wrong), ['cycle.invalid'], `型違い: ${JSON.stringify(wrong)}`);
  }
  // 非文字列は既定値 monthly へ潰さず原値を保持する（cycle.invalid が16種にあるため）
  for (const wrong of [['monthly'], 0, 1, true, false, {}, 123.4]) {
    assert.deepEqual(codesFor('cycle', wrong), ['cycle.invalid'], `非文字列: ${JSON.stringify(wrong)}`);
    assert.notEqual(normalize(withField('cycle', wrong)).cycle, 'monthly');
    assert.deepEqual(normalize(withField('cycle', wrong)).cycle, wrong, '原値を保持する');
  }
});

// ---------------------------------------------------------------- renewalAnchor

test('renewalAnchor: 未指定で renewalAnchor.required', () => {
  assert.deepEqual(codesOf(omitting('renewalAnchor')), ['renewalAnchor.required']);
});

test('renewalAnchor: 2026-02-30 と 2026/12/01 は invalid / 2028-02-29 は有効', () => {
  assert.deepEqual(codesFor('renewalAnchor', '2026-02-30'), ['renewalAnchor.invalid']);
  assert.deepEqual(codesFor('renewalAnchor', '2026/12/01'), ['renewalAnchor.invalid']);
  assert.deepEqual(codesFor('renewalAnchor', '2028-02-29'), []);
});

test('renewalAnchor 4変形: 空白trim / 区切り記号 / 存在しない日付と境界値 / 型違い', () => {
  // 2) 空白（前後はtrimして受ける。途中の空白は不正）
  assert.deepEqual(codesFor('renewalAnchor', ' 2026-12-01 '), []);
  assert.deepEqual(codesFor('renewalAnchor', '\u30002026-12-01\n'), []);
  assert.equal(normalize(withField('renewalAnchor', ' 2026-12-01 ')).renewalAnchor, '2026-12-01');
  assert.deepEqual(codesFor('renewalAnchor', '2026- 12-01'), ['renewalAnchor.invalid']);
  // 3) 引用符・記号（区切りは - のみ）
  for (const bad of [
    '2026.12.01',
    '2026/12/01',
    '2026_12_01',
    '20261201',
    '2026-12-01T00:00:00Z',
    "'2026-12-01'",
    '"2026-12-01"',
    '+2026-12-01',
  ]) {
    assert.deepEqual(codesFor('renewalAnchor', bad), ['renewalAnchor.invalid'], `記号: ${bad}`);
  }
  // 1) 大文字小文字: 数字と - のみの書式なので、この検査に大文字小文字の変形は該当しない
  // 4) 値の形（桁数・存在しない日付・うるう年の境界）
  for (const bad of [
    '26-12-01',
    '2026-1-01',
    '2026-12-1',
    '2026-00-01',
    '2026-13-01',
    '2026-12-00',
    '2026-12-32',
    '2026-11-31',
    '2026-02-29',
    '2100-02-29',
    '2026-04-31',
  ]) {
    assert.deepEqual(codesFor('renewalAnchor', bad), ['renewalAnchor.invalid'], `存在しない日付: ${bad}`);
  }
  for (const good of ['2000-02-29', '2028-02-29', '2026-02-28', '2026-01-31', '2026-12-31', '9999-12-31']) {
    assert.deepEqual(codesFor('renewalAnchor', good), [], `有効な日付: ${good}`);
  }
  // 未入力は required、型違いは invalid
  for (const blank of [null, undefined, '', ' ', '\u3000']) {
    assert.deepEqual(
      codesFor('renewalAnchor', blank),
      ['renewalAnchor.required'],
      `未入力: ${JSON.stringify(blank)}`,
    );
  }
  for (const wrong of [20261201, true, {}, ['2026-12-01'], new Date(0)]) {
    assert.deepEqual(codesFor('renewalAnchor', wrong), ['renewalAnchor.invalid'], `型違い: ${String(wrong)}`);
  }
});

// ---------------------------------------------------------------- trialEndDate / startDate

test('trialEndDate: 2026-13-01 は invalid / null と 2026-12-01 は有効', () => {
  assert.deepEqual(codesFor('trialEndDate', '2026-13-01'), ['trialEndDate.invalid']);
  assert.deepEqual(codesFor('trialEndDate', null), []);
  assert.deepEqual(codesFor('trialEndDate', '2026-12-01'), []);
});

test('trialEndDate: 未指定でもエラーにならない（required というコードが存在しない）', () => {
  assert.deepEqual(codesOf(omitting('trialEndDate')), []);
  assert.deepEqual(codesFor('trialEndDate', undefined), []);
  assert.deepEqual(codesFor('trialEndDate', ''), []);
  assert.equal(normalize(omitting('trialEndDate')).trialEndDate, null);
  assert.equal(normalize(withField('trialEndDate', '')).trialEndDate, null);
  // このモジュールは trialEndDate.required を一切返さない（存在しないコード）
  assert.equal(ERROR_CODES.includes('trialEndDate.required'), false);
  assert.equal(MODEL_SOURCE.includes('trialEndDate.required'), false);
});

test('trialEndDate / startDate 4変形: 空白trim / 記号 / 未入力はnull / 型違い', () => {
  for (const field of ['startDate', 'trialEndDate']) {
    const code = `${field}.invalid`;
    // 2) 空白（trialEndDate は renewalAnchor と同値にそろえてから暦の判定だけを見る / 裁定#77）
    assert.deepEqual(codesOf(validDateItem(field, ' 2026-12-01 ')), [], `${field} 前後の空白`);
    assert.equal(normalize(validDateItem(field, '\u30002026-12-01\t'))[field], '2026-12-01');
    // 3) 記号
    for (const bad of ['2026/12/01', '2026.12.01', "'2026-12-01'"]) {
      assert.deepEqual(codesFor(field, bad), [code], `${field} 記号: ${bad}`);
    }
    // 4) 値の形（未入力は既定の null、存在しない日付と型違いは invalid）
    for (const blank of [null, undefined, '', ' ', '\u3000']) {
      assert.deepEqual(codesFor(field, blank), [], `${field} 未入力: ${JSON.stringify(blank)}`);
      assert.equal(normalize(withField(field, blank))[field], null);
    }
    for (const bad of ['2026-02-30', '2026-13-01', '2026-12-32', '2100-02-29', 20261201, true, {}, []]) {
      assert.deepEqual(codesFor(field, bad), [code], `${field} 不正: ${String(bad)}`);
    }
    assert.deepEqual(codesOf(validDateItem(field, '2028-02-29')), [], `${field} 閏日`);
  }
});

// ------------------------------------------------- 日付3項目で共通の「年の範囲」（1000〜9999）

// js/dates.js の MIN_YEAR / MAX_YEAR と同じ範囲であることを縛る（2026-12-01 裁定 / 波4レビュー Major 1）。
// 1000未満の4桁年を model が通すと「保存できるのに次回更新日を表示できない項目」ができるため、
// renewalAnchor / startDate / trialEndDate の3項目すべてで同じ境界が成立することを確認する。
const DATE_FIELDS = ['renewalAnchor', 'startDate', 'trialEndDate'];

test('日付の年の範囲: 1000未満の4桁年は *.invalid（日付3項目すべて / dates.js と同じ暦の判定）', () => {
  assert.deepEqual(DATE_FIELDS, ['renewalAnchor', 'startDate', 'trialEndDate']);
  for (const field of DATE_FIELDS) {
    const code = `${field}.invalid`;
    // 下限の外側
    for (const bad of ['0999-12-31', '0001-01-01', '0500-06-15', '0000-01-01', '0099-12-31', '0400-02-29']) {
      assert.deepEqual(codesFor(field, bad), [code], `${field} 年が1000未満: ${bad}`);
      assert.equal(normalize(withField(field, bad))[field], bad, `${field} ${bad} は原値を保持する`);
    }
  }
});

test('日付の年の範囲: 境界のちょうど内側（1000-01-01 / 9999-12-31）は有効', () => {
  for (const field of DATE_FIELDS) {
    for (const good of ['1000-01-01', '1000-12-31', '1000-02-28', '9999-01-01', '9999-12-31']) {
      assert.deepEqual(codesOf(validDateItem(field, good)), [], `${field} 年が範囲内: ${good}`);
      assert.equal(normalize(validDateItem(field, good))[field], good, `${field} ${good} はそのまま保持する`);
    }
    // 前後に空白があっても trim 後に境界が成立する
    assert.deepEqual(codesOf(validDateItem(field, ' 1000-01-01 ')), [], `${field} 前後の空白`);
    assert.deepEqual(codesOf(validDateItem(field, '\u30009999-12-31\t')), [], `${field} 全角空白とタブ`);
  }
});

test('日付の年の範囲: 上限の外側（5桁年）は *.invalid', () => {
  for (const field of DATE_FIELDS) {
    const code = `${field}.invalid`;
    for (const bad of ['10000-01-01', '99999-12-31', '12026-12-01']) {
      assert.deepEqual(codesFor(field, bad), [code], `${field} 年が5桁: ${bad}`);
    }
  }
});

test('日付の年の範囲: readBackup も年の範囲外を取り込まない（保存経路からの流入を止める）', () => {
  for (const field of DATE_FIELDS) {
    const backup = buildBackup([base(), withField(field, '0999-12-31')]);
    const result = readBackup(JSON.parse(JSON.stringify(backup)));
    assert.equal(result.ok, false, `${field} が年の範囲外の項目を含むバックアップ`);
    assert.deepEqual(result.items, []);
    assert.ok(
      result.errors.some((error) => error.code === `${field}.invalid` && error.index === 1),
      `${field}.invalid が何件目かつきで返る`,
    );
  }
  // 境界の内側（1000-01-01）は取り込める
  const ok = readBackup(JSON.parse(JSON.stringify(buildBackup([withField('renewalAnchor', '1000-01-01')]))));
  assert.equal(ok.ok, true);
  assert.equal(ok.items.length, 1);
  assert.equal(ok.items[0].renewalAnchor, '1000-01-01');
});

// ---------------------------------------------------------------- paymentMethod / memo

test('paymentMethod / memo: 文字数の境界で tooLong', () => {
  assert.deepEqual(codesFor('paymentMethod', 'ダ'.repeat(30)), []);
  assert.deepEqual(codesFor('paymentMethod', 'ダ'.repeat(31)), ['paymentMethod.tooLong']);
  assert.deepEqual(codesFor('memo', 'メ'.repeat(200)), []);
  assert.deepEqual(codesFor('memo', 'メ'.repeat(201)), ['memo.tooLong']);
});

test('paymentMethod / memo 4変形: 空白trim / 既定は空文字 / 型違いは既定へ倒す', () => {
  const limits = { paymentMethod: 30, memo: 200 };
  for (const [field, max] of Object.entries(limits)) {
    // 2) 空白（trim が長さ判定より先に効く）
    assert.deepEqual(codesFor(field, `  ${'ダ'.repeat(max)}  `), []);
    assert.deepEqual(codesFor(field, `\u3000${'ダ'.repeat(max + 1)}\n`), [`${field}.tooLong`]);
    assert.equal(normalize(withField(field, '  ダミー決済  '))[field], 'ダミー決済');
    // 4) 値の形（未指定・空は既定の空文字。型違いも既定へ倒す = 専用のエラーコードを持たない）
    for (const blank of [undefined, null, '', ' ', '\u3000']) {
      assert.deepEqual(codesFor(field, blank), []);
      assert.equal(normalize(withField(field, blank))[field], '');
    }
    for (const wrong of [0, 123, true, false, { a: 1 }, ['x'], []]) {
      assert.deepEqual(codesFor(field, wrong), [], `${field} 型違いは専用コードを持たない: ${String(wrong)}`);
      assert.equal(normalize(withField(field, wrong))[field], '');
    }
    // 1) 大文字小文字: 自由入力なので区別せず保持する（検査対象外の変形）
    assert.equal(normalize(withField(field, 'Dummy Pay'))[field], 'Dummy Pay');
    // 3) 引用符: 自由入力なのでそのまま保持する
    assert.equal(normalize(withField(field, "'ダミー決済'"))[field], "'ダミー決済'");
  }
});

// ---------------------------------------------------------------- status

test('status: deleted は status.invalid / active と stopped は有効', () => {
  assert.deepEqual(codesFor('status', 'deleted'), ['status.invalid']);
  assert.deepEqual(codesFor('status', 'active'), []);
  assert.deepEqual(codesFor('status', 'stopped'), []);
});

test('status 4変形: 大文字小文字は区別する / 空白はtrim / 未指定は既定 active', () => {
  // 1) 大文字小文字（内部の列挙値）
  for (const bad of ['Active', 'ACTIVE', 'Stopped', 'STOPPED']) {
    assert.deepEqual(codesFor('status', bad), ['status.invalid'], `大文字小文字: ${bad}`);
  }
  // 2) 空白
  assert.deepEqual(codesFor('status', ' active '), []);
  assert.deepEqual(codesFor('status', '\u3000stopped\n'), []);
  assert.equal(normalize(withField('status', ' stopped ')).status, 'stopped');
  // 3) 引用符・記号
  for (const bad of ["'active'", '"active"', '有効']) {
    assert.deepEqual(codesFor('status', bad), ['status.invalid'], `記号: ${bad}`);
  }
  // 4) 値の形（未指定・空白のみは既定 active。非文字列は status.invalid で原値を保持する）
  assert.deepEqual(codesOf(omitting('status')), []);
  for (const blank of [undefined, null, '', ' ', '\u3000']) {
    assert.deepEqual(codesFor('status', blank), []);
    assert.equal(normalize(withField('status', blank)).status, 'active');
  }
  // 非文字列は既定値へ潰さず status.invalid（status.invalid が16種にあるため / 2026-11-29 裁定）
  for (const wrong of [['stopped'], ['active'], 0, 1, true, false, {}, 123.4]) {
    assert.deepEqual(codesFor('status', wrong), ['status.invalid'], `非文字列: ${JSON.stringify(wrong)}`);
    assert.notEqual(normalize(withField('status', wrong)).status, 'active');
    assert.deepEqual(normalize(withField('status', wrong)).status, wrong, '原値を保持する');
  }
});

// ---------------------------------------------------------------- warnDaysOverride

test('warnDaysOverride: 400 は invalid / null と 0 は有効', () => {
  assert.deepEqual(codesFor('warnDaysOverride', 400), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', null), []);
  assert.deepEqual(codesFor('warnDaysOverride', 0), []);
  assert.equal(normalize(withField('warnDaysOverride', 0)).warnDaysOverride, 0);
});

test('warnDaysOverride 4変形: 境界値 / 空白trim / 数値文字列 / 型違い', () => {
  // 4) 値の形（境界値 0 と 365、その外側）
  assert.deepEqual(codesFor('warnDaysOverride', 365), []);
  assert.deepEqual(codesFor('warnDaysOverride', 366), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', -1), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', 0.5), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', NaN), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', Infinity), ['warnDaysOverride.invalid']);
  assert.deepEqual(codesFor('warnDaysOverride', 1e21), ['warnDaysOverride.invalid']);
  // 未入力は既定の null
  assert.deepEqual(codesOf(omitting('warnDaysOverride')), []);
  for (const blank of [undefined, null, '', ' ', '\u3000']) {
    assert.deepEqual(codesFor('warnDaysOverride', blank), []);
    assert.equal(normalize(withField('warnDaysOverride', blank)).warnDaysOverride, null);
  }
  // 2) 空白 + 数値文字列（フォームからの入力を数値として受ける）
  assert.equal(normalize(withField('warnDaysOverride', ' 30 ')).warnDaysOverride, 30);
  assert.equal(normalize(withField('warnDaysOverride', '\u3000０\n')).warnDaysOverride, 0);
  assert.equal(normalize(withField('warnDaysOverride', '３６５')).warnDaysOverride, 365);
  // 3) 引用符・記号（金額と違い , ¥ 円 は許容しない）
  for (const bad of ['-1', '400', '3,0', '30日', '¥30', "'30'", '0x1', '3.0']) {
    assert.deepEqual(codesFor('warnDaysOverride', bad), ['warnDaysOverride.invalid'], `記号: ${bad}`);
  }
  // 1) 大文字小文字: 数値なのでこの検査に大文字小文字の変形は該当しない
  for (const wrong of [true, false, {}, [30]]) {
    assert.deepEqual(codesFor('warnDaysOverride', wrong), ['warnDaysOverride.invalid'], `型違い: ${String(wrong)}`);
  }
});

// ---------------------------------------------------------------- 派生値・未知キーを落とす

test('normalize: 派生値のキー（保存しないもの）を落とす', () => {
  const withDerived = normalize({ ...base(), isTrial: true });
  assert.equal('isTrial' in withDerived, false);
  const withNext = normalize({ ...base(), nextRenewalDate: '2026-12-01' });
  assert.equal('nextRenewalDate' in withNext, false);
});

test('normalize: スキーマに無いキーを落とす（未知キー・大文字小文字違いのキー）', () => {
  const result = normalize({ ...base(), evil: 'y' });
  assert.equal('evil' in result, false);
  // 1) 大文字小文字: JSのキーは区別するので、綴り違いのキーは未知キーとして落ちる
  const casing = normalize({ ...base(), Name: 'X', AMOUNT: 1, Status: 'stopped', ID: 'zzz' });
  for (const key of ['Name', 'AMOUNT', 'Status', 'ID']) {
    assert.equal(key in casing, false, `未知キーが残っている: ${key}`);
  }
  assert.equal(casing.name, 'テストサービスA');
  assert.equal(casing.status, 'active');
  // 4) 値の形: 関数・入れ子・数値キー・空文字キーが混ざってもキーは13個のまま
  const weird = normalize({ ...base(), fn: () => 1, nested: { a: 1 }, 0: 'x', '': 'y' });
  assert.deepEqual(Object.keys(weird), SCHEMA_KEYS);
});

test('newSubscription: 既定値と id', () => {
  const created = newSubscription();
  assert.equal(created.status, 'active');
  assert.equal(created.trialEndDate, null);
  assert.equal(created.warnDaysOverride, null);
  assert.equal(created.memo, '');
  assert.equal(created.startDate, null);
  assert.equal(created.paymentMethod, '');
  assert.equal('isTrial' in created, false);
  assert.equal('nextRenewalDate' in created, false);
  assert.equal(typeof created.id, 'string');
  assert.match(created.id, UUID_PATTERN);
  assert.notEqual(newSubscription().id, newSubscription().id);
  // 既にあれば保持する（前後の空白は落とす）
  assert.equal(newSubscription({ id: 'fixed-id-0001' }).id, 'fixed-id-0001');
  assert.equal(newSubscription({ id: '  fixed-id-0001  ' }).id, 'fixed-id-0001');
  // 4) 値の形: 空・型違いの id は生成で埋める
  for (const blank of ['', ' ', '\u3000', null, undefined, 0, {}]) {
    assert.match(newSubscription({ id: blank }).id, UUID_PATTERN, `id が生成されない: ${JSON.stringify(blank)}`);
  }
  // 引数の型違いでも形を保つ
  for (const wrong of [undefined, null, 'x', 0, [], true]) {
    assert.deepEqual(Object.keys(newSubscription(wrong)), SCHEMA_KEYS, `引数: ${String(wrong)}`);
  }
  assert.equal('isTrial' in newSubscription({ isTrial: true }), false);
  assert.equal('nextRenewalDate' in newSubscription({ nextRenewalDate: '2026-12-01' }), false);
});

test('normalize / validate は引数の型違いでも例外を投げない', () => {
  for (const wrong of [undefined, null, 'x', 0, true, [], [base()]]) {
    assert.deepEqual(Object.keys(normalize(wrong)), SCHEMA_KEYS, `normalize 引数: ${String(wrong)}`);
    const result = validate(wrong);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  }
});

test('normalize は不正な値を有効化しない（validate(normalize(x)) が validate(x) と同じ指摘を返す）', () => {
  const samples = [
    base(),
    omitting('name'),
    withField('amount', '1000.5'),
    withField('amount', 10000000),
    withField('amount', true),
    withField('cycle', 'quarterly'),
    withField('renewalAnchor', '2026-02-30'),
    withField('renewalAnchor', 20261201),
    withField('trialEndDate', '2026-13-01'),
    { ...base(), ...MISMATCH },
    { ...base(), ...MISMATCH, status: 'stopped' },
    withField('startDate', '2026/12/01'),
    withField('status', 'deleted'),
    withField('status', ['stopped']),
    withField('status', 0),
    withField('cycle', ['monthly']),
    withField('cycle', 0),
    withField('amount', '10 00'),
    withField('warnDaysOverride', 400),
    withField('warnDaysOverride', 'abc'),
    withField('memo', 'メ'.repeat(201)),
    withField('name', '値'.repeat(61)),
    {},
  ];
  for (const sample of samples) {
    assert.deepEqual(
      codesOf(normalize(sample)),
      codesOf(sample),
      `normalize が指摘を消している: ${JSON.stringify(sample)}`,
    );
  }
});

// ---------------------------------------------------------------- バックアップ

test('buildBackup: 規定の形で組み立てる', () => {
  const backup = buildBackup([base()], { note: 'ダミー' });
  assert.deepEqual(Object.keys(backup), ['kind', 'version', 'exportedAt', 'meta', 'items']);
  assert.equal(backup.kind, 'subscan-backup');
  assert.equal(backup.version, SCHEMA_VERSION);
  assert.match(backup.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(backup.meta, { note: 'ダミー' });
  assert.equal(backup.items.length, 1);
  assert.deepEqual(Object.keys(backup.items[0]), SCHEMA_KEYS);
  // 4) 値の形: items が配列でない / meta が未指定・型違いでも形を保つ
  for (const wrong of [undefined, null, 'x', 0, {}]) {
    assert.deepEqual(buildBackup(wrong).items, [], `items: ${String(wrong)}`);
  }
  for (const wrong of [undefined, null, 'x', 0, []]) {
    assert.deepEqual(buildBackup([], wrong).meta, {}, `meta: ${String(wrong)}`);
  }
  // 派生値が混ざっていても書き出さない
  assert.equal('isTrial' in buildBackup([{ ...base(), isTrial: true }]).items[0], false);
});

test('readBackup: version 99 は ok:false で schema.version を含む', () => {
  const result = readBackup({ ...buildBackup([base()]), version: 99 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === 'schema.version'));
});

test('readBackup: kind 違いは ok:false で schema.kind を含む', () => {
  const result = readBackup({ ...buildBackup([base()]), kind: 'other-backup' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.code === 'schema.kind'));
});

test('readBackup: 2件中1件が不正なら取り込まない（部分取り込みをしない）', () => {
  const result = readBackup(buildBackup([base(), withField('cycle', 'quarterly')]));
  assert.equal(result.ok, false);
  assert.equal(result.items === undefined || result.items.length === 0, true);
  assert.ok(result.errors.some((error) => error.code === 'cycle.invalid'));
  // 何件目が不正かを呼び出し側へ伝える
  assert.equal(result.errors.find((error) => error.code === 'cycle.invalid').index, 1);
});

test('readBackup 4変形: kind の大文字小文字・空白 / version の型 / items の形', () => {
  const valid = buildBackup([base()]);
  // 1) 大文字小文字（内部の識別子なので区別する）
  for (const bad of ['SUBSCAN-BACKUP', 'Subscan-Backup', 'subscan_backup', 'subscanbackup', '']) {
    const result = readBackup({ ...valid, kind: bad });
    assert.equal(result.ok, false, `kind: ${bad}`);
    assert.ok(
      result.errors.some((error) => error.code === 'schema.kind'),
      `kind: ${bad}`,
    );
  }
  // 2) 空白（前後の空白はtrimして受ける）
  assert.equal(readBackup({ ...valid, kind: ' subscan-backup \n' }).ok, true);
  assert.equal(readBackup({ ...valid, kind: '\u3000subscan-backup\u3000' }).ok, true);
  // 3) 引用符
  for (const bad of ["'subscan-backup'", '"subscan-backup"']) {
    assert.ok(readBackup({ ...valid, kind: bad }).errors.some((error) => error.code === 'schema.kind'));
  }
  // 4) 値の形（version は厳密に 1。文字列の '1' は不一致）
  for (const bad of ['1', 1.5, 0, 2, 99, null, undefined, true, [1], '1.0']) {
    const result = readBackup({ ...valid, version: bad });
    assert.equal(result.ok, false, `version: ${String(bad)}`);
    assert.ok(
      result.errors.some((error) => error.code === 'schema.version'),
      `version: ${String(bad)}`,
    );
  }
  assert.equal(readBackup({ ...valid, version: 1 }).ok, true);
  // items が配列でない
  for (const bad of [undefined, null, '', 'x', 0, {}, { 0: base() }]) {
    const result = readBackup({ ...valid, items: bad });
    assert.equal(result.ok, false, `items: ${String(bad)}`);
    assert.ok(
      result.errors.some((error) => error.code === 'schema.items'),
      `items: ${String(bad)}`,
    );
  }
  // 空配列は有効（0件のバックアップ）
  const empty = readBackup({ ...valid, items: [] });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.items, []);
  // 引数そのものの型違い
  for (const bad of [undefined, null, 'x', 0, true, [], [valid]]) {
    const result = readBackup(bad);
    assert.equal(result.ok, false, `引数: ${String(bad)}`);
    assert.deepEqual(result.items, []);
    assert.ok(result.errors.length > 0);
  }
  // items の要素が不正（null・文字列）でも取り込まない
  for (const bad of [[null], ['x'], [base(), null]]) {
    assert.equal(readBackup({ ...valid, items: bad }).ok, false, `items要素: ${JSON.stringify(bad)}`);
  }
});

test('readBackup: 不正なときは meta も items も取り込まない', () => {
  const result = readBackup({ ...buildBackup([base()], { note: 'ダミー' }), version: 99 });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.meta, {});
});

test('buildBackup → readBackup の往復で件数と各 id が一致する', () => {
  const items = [
    newSubscription({ name: 'テストサービスA', amount: 500, cycle: 'monthly', renewalAnchor: '2026-12-01' }),
    newSubscription({ name: 'テストサービスB', amount: 12000, cycle: 'yearly', renewalAnchor: '2027-03-15' }),
    newSubscription({
      name: 'テストサービスC',
      amount: '¥1,000',
      cycle: 'monthly',
      // トライアル項目はフォームが保存する形（trialEndDate === renewalAnchor / 裁定#77）にそろえる
      renewalAnchor: '2026-12-20',
      paymentMethod: 'ダミー決済',
      trialEndDate: '2026-12-20',
      status: 'stopped',
      warnDaysOverride: 0,
    }),
  ];
  // JSONを経由しても（文字列化・復元しても）同じ結果になることを確認する
  const restored = readBackup(JSON.parse(JSON.stringify(buildBackup(items, { note: 'ダミー' }))));
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.errors, []);
  assert.equal(restored.items.length, items.length);
  assert.deepEqual(
    restored.items.map((item) => item.id),
    items.map((item) => item.id),
  );
  assert.deepEqual(restored.items, items);
  // meta は境界で検証されるので、未知キー（note）は落ち、既知キーだけが残る（2026-12-07 裁定#83）。
  // 旧期待値 { note: 'ダミー' } はこの裁定で置き換えたもの
  assert.deepEqual(restored.meta, { lastBackupAt: null });
});

// ---------------------------------------------------------------- エラーコードの集合

test('validate / readBackup が返し得るコードの集合が16種と一致する', () => {
  // export された一覧とテスト側の独立した定数が一致する
  assert.deepEqual([...ERROR_CODES].sort(), [...EXPECTED_CODES].sort());
  assert.equal(new Set(ERROR_CODES).size, 16);

  // 到達性: 実際に全16種を出させ、かつ一覧外のコードが出ないことを確認する
  const collected = new Set();
  const inputs = [
    {},
    base(),
    omitting('name'),
    withField('name', '値'.repeat(61)),
    withField('amount', '1000.5'),
    withField('cycle', 'quarterly'),
    omitting('renewalAnchor'),
    withField('renewalAnchor', '2026-02-30'),
    withField('paymentMethod', 'ダ'.repeat(31)),
    withField('memo', 'メ'.repeat(201)),
    withField('startDate', '2026-02-30'),
    withField('trialEndDate', '2026-13-01'),
    withField('status', 'deleted'),
    withField('warnDaysOverride', 400),
    null,
    'x',
    [],
  ];
  for (const input of inputs) {
    for (const error of validate(input).errors) collected.add(error.code);
  }
  const backups = [
    null,
    {},
    'x',
    [],
    { kind: 'other', version: 99, items: 'x' },
    { ...buildBackup([base()]), version: 99 },
    { ...buildBackup([base()]), kind: 'other' },
    buildBackup([omitting('name')]),
  ];
  for (const backup of backups) {
    for (const error of readBackup(backup).errors) collected.add(error.code);
  }
  assert.deepEqual([...collected].sort(), [...EXPECTED_CODES].sort());

  // errors の各要素は field と code を持ち、両者が対応している
  for (const error of validate({}).errors) {
    assert.deepEqual(Object.keys(error), ['field', 'code']);
    assert.ok(ERROR_CODES.includes(error.code));
    assert.ok(error.code.startsWith(`${error.field}.`), `field と code が対応していない: ${error.code}`);
  }
});

test('js/model.js の本文に一覧外のエラーコードらしい文字列リテラルが無い', () => {
  const literals = [...MODEL_SOURCE.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)].map((m) => m[1] ?? m[2]);
  const codeLike = literals.filter((value) => /^[A-Za-z]+\.[A-Za-z]+$/.test(value));
  assert.ok(codeLike.length > 0, 'コードらしい文字列が1つも取れない（検査が空振りしている）');
  for (const value of codeLike) {
    assert.ok(ERROR_CODES.includes(value), `一覧外のエラーコードが本文にある: ${value}`);
  }
});

// ---------------------------------------------------------------- モジュールの境界

test('js/model.js に派生値の計算（更新日の繰り越し・トライアル判定）が含まれない', () => {
  assert.ok(MODEL_SOURCE.length > 0, 'js/model.js が空（検査が空振りしている）');
  // JSの識別子は大文字小文字を区別するが、設計上の線引きの検査なので綴り違いも許さない
  const lowered = MODEL_SOURCE.toLowerCase();
  for (const forbidden of ['nextrenewaldate', 'istrial', 'addmonths']) {
    assert.equal(
      lowered.includes(forbidden),
      false,
      `派生値の計算が model に入っている: ${forbidden}（T-004 の js/dates.js の担当）`,
    );
  }
});

test('js/model.js が DOM・保存層に触れていない（純粋ロジックを保つ）', () => {
  for (const forbidden of ['document', 'localStorage', 'sessionStorage', 'indexedDB', 'window.']) {
    assert.equal(MODEL_SOURCE.includes(forbidden), false, `純粋ロジックでない参照がある: ${forbidden}`);
  }
});

// ---------------------------------------------------------------- FIELDS（スキーマ定義の正）

test('FIELDS: export された一覧と normalize の戻り値のキー集合が完全一致する（13キー）', () => {
  assert.equal(FIELDS.length, 13);
  assert.deepEqual([...FIELDS], SCHEMA_KEYS);
  // 有効な入力に対して、キーの集合・順序・件数が FIELDS と完全一致する
  const keys = Object.keys(normalize(base()));
  assert.deepEqual(keys, [...FIELDS]);
  assert.deepEqual([...keys].sort(), [...FIELDS].sort());
  assert.equal(new Set(keys).size, FIELDS.length);
  assert.deepEqual(Object.keys(newSubscription()), [...FIELDS]);
  // 未知キー・派生値を混ぜても FIELDS と一致する（スキーマとコードのズレの機械検出）
  const polluted = normalize({ ...base(), isTrial: true, nextRenewalDate: '2026-12-01', evil: 'y' });
  assert.deepEqual(Object.keys(polluted), [...FIELDS]);
  // 空の入力でもキーは欠けない
  assert.deepEqual(Object.keys(normalize({})), [...FIELDS]);
  // FIELDS が戻り値の組み立てに実際に使われている（デッドコードに戻っていない）ことを本文で確認する
  assert.match(
    MODEL_SOURCE,
    /for \(const key of FIELDS\)/,
    'normalize が FIELDS で戻り値を組み立てていない（FIELDS がデッドコードに戻っている）',
  );
});

// ---------------------------------------------------- 受け入れ条件2-b: 値のレベルの不変条件

// 値が変わることを許すのは、チケットの原則表で仕様として明記した3項目のみ。
// これ以外の項目で値が潰れたら失敗する
const VALUE_CHANGE_ALLOWED = ['id', 'paymentMethod', 'memo'];

// 未入力（null / undefined / 空白のみの文字列）のときに normalize が入れる既定値
const MISSING_DEFAULTS = {
  name: '',
  amount: null,
  cycle: '',
  renewalAnchor: '',
  startDate: null,
  trialEndDate: null,
  status: 'active',
  warnDaysOverride: null,
  createdAt: '',
  updatedAt: '',
};

// 金額・警告日数で「数値化」を許す範囲（全角数字を半角へ寄せ、カンマと通貨記号を外し、前後を trim した桁の並び）
const digitsOf = (text) =>
  Array.from(text)
    .map((ch) =>
      ch >= '\uFF10' && ch <= '\uFF19' ? String.fromCharCode(ch.charCodeAt(0) - 0xfee0) : ch,
    )
    .join('')
    .replace(/[,\uFF0C\u00A5\uFFE5\u5186]/g, '')
    .trim();

// 許される変化は「文字列の trim」「未入力→既定値」「桁の並びが変わらない数値化」だけ
function assertValuePreserved(field, value, output) {
  const label = `${field}: ${JSON.stringify(value)} -> ${JSON.stringify(output)}`;
  if (value === null || value === undefined) {
    assert.deepEqual(output, MISSING_DEFAULTS[field], `${label}（未入力なら既定値）`);
    return;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') {
      assert.deepEqual(output, MISSING_DEFAULTS[field], `${label}（空白のみなら既定値）`);
      return;
    }
    if (field === 'amount' && digitsOf(value) === '') {
      assert.deepEqual(output, MISSING_DEFAULTS[field], `${label}（数字が1桁も無ければ既定値）`);
      return;
    }
    if (field === 'amount' || field === 'warnDaysOverride') {
      // 不正な金額は原値のまま残る（trim もしない）ので、原値・trim 済み・桁一致の数値のいずれかを許す
      assert.ok(
        output === value ||
          output === value.trim() ||
          (typeof output === 'number' && String(output) === digitsOf(value)),
        `${label}（桁の並びが変わらない数値化か、原値のままであること）`,
      );
      return;
    }
    assert.equal(output, value.trim(), `${label}（trim 以外の書き換えは許さない）`);
    return;
  }
  if (typeof value === 'number') {
    assert.ok(Object.is(output, value) || (value === 0 && output === 0), `${label}（数値は原値のまま）`);
    return;
  }
  assert.deepEqual(output, value, `${label}（原値を保持する）`);
}

test('2-b) normalize は値のレベルでも不正値を有効値に化けさせない', () => {
  // 例外一覧を定数として固定する（id / paymentMethod / memo 以外で値が潰れたら失敗する）
  assert.deepEqual(VALUE_CHANGE_ALLOWED, ['id', 'paymentMethod', 'memo']);
  const checked = FIELDS.filter((field) => !VALUE_CHANGE_ALLOWED.includes(field));
  assert.equal(checked.length, 10);
  assert.deepEqual(Object.keys(MISSING_DEFAULTS).sort(), [...checked].sort());

  const variants = [
    ['name', ['', '  ', '\u3000', null, undefined, 0, 123, true, false, {}, [], '値'.repeat(61), '  テストサービスA  ']],
    [
      'amount',
      ['1000.5', '-1', '10 00', '  1  2  3  ', '1 000', 'abc', '¥', ' , ', '', ' ', null, undefined, 0, -1, 10000000, 0.5, NaN, Infinity, true, {}, [], ' 1,000 ', '¥ 1,000 ', '１２３４', 1000],
    ],
    ['cycle', ['quarterly', 'Monthly', '', ' ', null, undefined, 0, 1, true, false, {}, ['monthly'], 123.4, ' monthly ']],
    ['renewalAnchor', ['2026-02-30', '2026/12/01', '2026-13-01', '', ' ', null, undefined, 20261201, true, {}, [], ' 2026-12-01 ']],
    ['startDate', ['2026-02-30', '2026/12/01', '', ' ', null, undefined, 20261201, 0, true, {}, [], '2026-12-01']],
    ['trialEndDate', ['2026-13-01', '2026.12.01', '', ' ', null, undefined, 20261201, 0, true, {}, [], '2026-12-01']],
    ['status', ['deleted', 'Active', '', ' ', '\u3000', null, undefined, ['stopped'], ['active'], 0, 1, true, false, {}, 123.4, ' stopped ']],
    [
      'warnDaysOverride',
      ['400', '-1', 'abc', '¥30', '3.0', '', ' ', null, undefined, -1, 400, 366, 0.5, NaN, Infinity, true, {}, [], ' 30 ', '３６５', 0, 365],
    ],
    ['createdAt', ['', ' ', null, undefined, 0, true, {}, [], ' 2026-11-24T00:00:00.000Z ']],
    ['updatedAt', ['', ' ', null, undefined, 0, true, {}, [], ' 2026-11-24T00:00:00.000Z ']],
  ];
  const samples = [
    base(),
    {},
    ...variants.flatMap(([field, values]) => values.map((value) => withField(field, value))),
  ];

  for (const sample of samples) {
    const result = normalize(sample);
    for (const field of checked) assertValuePreserved(field, sample[field], result[field]);
  }

  // 条件2-bの文言そのままの具体例
  assert.notEqual(normalize(withField('status', ['stopped'])).status, 'active');
  assert.notEqual(normalize(withField('status', 0)).status, 'active');
  assert.notEqual(normalize(withField('cycle', 0)).cycle, 'monthly');
  assert.notEqual(normalize(withField('cycle', ['monthly'])).cycle, 'monthly');
  assert.equal(typeof normalize(withField('amount', '1000.5')).amount, 'string');
  assert.equal(typeof normalize(withField('amount', 'abc')).amount, 'string');
  assert.equal(typeof normalize(withField('warnDaysOverride', '400')).warnDaysOverride, 'string');

  // 例外の3項目は値が変わることを仕様として認めている（仕様どおりであることの固定）
  assert.equal(normalize(withField('paymentMethod', 123)).paymentMethod, '');
  assert.equal(normalize(withField('memo', ['x'])).memo, '');
  assert.match(normalize({ ...base(), id: 0 }).id, UUID_PATTERN);
});

// ------------------- 受け入れ条件6: trialEndDate と renewalAnchor の相互関係（2026-12-07 裁定#77）

// 不変条件は「trialEndDate が null、または trialEndDate と renewalAnchor が同値」。
// これは js/ui-form.js の保存規則そのもの（トライアルONなら両者を同値、OFFなら終了日を null）なので
// フォーム経由では必ず満たされ、破れるのは JSON 読み込み経路だけ。
// 放置すると js/dates.js の基準日選択が「終了日があればそれを優先」の順で効くため古い終了日が基準に残り、
// 実測（終了日 2025-01-01 / アンカー 2026-12-15 / 月額 / 今日 2026-12-07）では一覧の日付が
// 正しい 2026-12-15 ではなく 2027-01-01 になり、今月の更新が一覧から消え警告も出ない。
// コードは既存の trialEndDate.invalid を使い16種を増やさない（裁定#40・#64 と同じ扱い）。

test('6) 通るべきケース: trialEndDate が null の通常項目は有効（ここを壊すと通常の項目が保存できない）', () => {
  assert.deepEqual(validate({ ...base(), trialEndDate: null, renewalAnchor: '2026-12-15' }), {
    ok: true,
    errors: [],
  });
  assert.deepEqual(codesOf(omitting('trialEndDate')), []);
  for (const blank of [null, undefined, '', ' ', '\u3000']) {
    assert.deepEqual(
      codesOf({ ...base(), trialEndDate: blank, renewalAnchor: '2026-12-15' }),
      [],
      `終了日なし: ${JSON.stringify(blank)}`,
    );
  }
  // 既定値から作った項目（終了日なし）がそのまま保存できる
  const plain = newSubscription({
    name: 'テストサービスA',
    amount: 1000,
    cycle: 'monthly',
    renewalAnchor: '2026-12-15',
  });
  assert.equal(plain.trialEndDate, null);
  assert.deepEqual(validate(plain), { ok: true, errors: [] });
});

test('6) 通るべきケース: trialEndDate === renewalAnchor の正常なトライアル項目は有効', () => {
  assert.deepEqual(validate({ ...base(), trialEndDate: '2026-12-15', renewalAnchor: '2026-12-15' }), {
    ok: true,
    errors: [],
  });
  // 年の範囲の両端・閏日でも同値なら通る
  for (const same of ['2026-12-15', '1000-01-01', '9999-12-31', '2028-02-29', '2026-12-01']) {
    assert.deepEqual(
      codesOf({ ...base(), trialEndDate: same, renewalAnchor: same }),
      [],
      `同値: ${same}`,
    );
  }
  // フォームが保存する形（js/ui-form.js はトライアルONで renewalAnchor = trialEndDate にする）
  const trial = newSubscription({
    name: 'テストサービスA',
    amount: 1000,
    cycle: 'monthly',
    renewalAnchor: '2026-12-15',
    trialEndDate: '2026-12-15',
  });
  assert.deepEqual(validate(trial), { ok: true, errors: [] });
  // status を問わず通る
  for (const status of ['active', 'stopped']) {
    assert.deepEqual(
      codesOf({ ...base(), trialEndDate: '2026-12-15', renewalAnchor: '2026-12-15', status }),
      [],
      `status: ${status}`,
    );
  }
});

test('6) 落ちるべきケース: 不一致は status が active でも stopped でも ok:false', () => {
  for (const status of ['active', 'stopped']) {
    const result = validate({ ...base(), ...MISMATCH, status });
    assert.equal(result.ok, false, `status: ${status} が通ってしまった`);
    assert.deepEqual(
      result.errors,
      [{ field: 'trialEndDate', code: 'trialEndDate.invalid' }],
      `status: ${status}`,
    );
  }
  // normalize は原値を保持する（裁定#9。既定値へ潰さない）
  const normalized = normalize({ ...base(), ...MISMATCH });
  assert.equal(normalized.trialEndDate, '2025-01-01');
  assert.equal(normalized.renewalAnchor, '2026-12-15');
  // normalize を通しても指摘が消えない
  assert.deepEqual(codesOf(normalized), ['trialEndDate.invalid']);
});

test('6) 4変形: 空白は trim 後に比較 / 暦の判定が先 / 不一致の向きを問わない / 型違い', () => {
  // 2) 空白: 前後の半角空白・全角空白・タブ・改行は trim 後に比較するので同値として通る
  for (const [trial, anchor] of [
    [' 2026-12-15 ', '2026-12-15'],
    ['2026-12-15', ' 2026-12-15 '],
    ['\u30002026-12-15\u3000', '2026-12-15'],
    ['\t2026-12-15\n', '\n2026-12-15\t'],
    [' 2026-12-15 ', '\u30002026-12-15\t'],
  ]) {
    assert.deepEqual(
      codesOf({ ...base(), trialEndDate: trial, renewalAnchor: anchor }),
      [],
      `空白違いの同値: ${JSON.stringify(trial)} / ${JSON.stringify(anchor)}`,
    );
  }
  // 空白を落としても別の日付になるものは通らない
  assert.deepEqual(
    codesOf({ ...base(), trialEndDate: ' 2025-01-01 ', renewalAnchor: '\u30002026-12-15\t' }),
    ['trialEndDate.invalid'],
  );

  // 1) 大文字小文字: JSのキーは区別するので、綴り違いのキーでは一致にならない
  assert.deepEqual(
    codesOf({
      ...base(),
      trialEndDate: '2026-12-15',
      renewalAnchor: '2026-12-01',
      RenewalAnchor: '2026-12-15',
      TrialEndDate: '2026-12-01',
    }),
    ['trialEndDate.invalid'],
  );

  // 3) 引用符・記号 と 暦として不正な形: 同じコードを2回積まない（1項目1件）
  for (const bad of [
    "'2026-12-15'",
    '"2026-12-15"',
    '2026/12/15',
    '2026.12.15',
    '2026-13-01',
    '2026-02-30',
    '0999-12-31',
    '10000-01-01',
    20261215,
    true,
    {},
    [],
    ['2026-12-15'],
  ]) {
    assert.deepEqual(
      validate({ ...base(), trialEndDate: bad, renewalAnchor: '2026-12-15' }).errors,
      [{ field: 'trialEndDate', code: 'trialEndDate.invalid' }],
      `暦として不正: ${JSON.stringify(bad)}`,
    );
  }

  // 4) 値の形: 不一致の向き（終了日が後 / 前 / 1日違い）を問わない
  for (const trial of ['2027-01-01', '2026-12-16', '2026-12-14', '2025-01-01', '9999-12-31', '1000-01-01']) {
    assert.deepEqual(
      codesOf({ ...base(), trialEndDate: trial, renewalAnchor: '2026-12-15' }),
      ['trialEndDate.invalid'],
      `不一致: ${trial}`,
    );
  }
  // renewalAnchor 側が未入力・不正・型違いでも弾く（コードは項目ごとに並ぶ）
  assert.deepEqual(codesOf({ ...base(), trialEndDate: '2026-12-15', renewalAnchor: '' }), [
    'renewalAnchor.required',
    'trialEndDate.invalid',
  ]);
  // キーそのものが無い場合（JSON から来るとあり得る）
  assert.deepEqual(codesOf({ ...omitting('renewalAnchor'), trialEndDate: '2026-12-15' }), [
    'renewalAnchor.required',
    'trialEndDate.invalid',
  ]);
  assert.deepEqual(codesOf({ ...base(), trialEndDate: '2026-12-15', renewalAnchor: '2026-02-30' }), [
    'renewalAnchor.invalid',
    'trialEndDate.invalid',
  ]);
  assert.deepEqual(codesOf({ ...base(), trialEndDate: '2026-12-15', renewalAnchor: 20261215 }), [
    'renewalAnchor.invalid',
    'trialEndDate.invalid',
  ]);
  // 終了日が未入力なら renewalAnchor が未入力でも相互関係では指摘しない
  assert.deepEqual(codesOf({ ...base(), trialEndDate: null, renewalAnchor: '' }), [
    'renewalAnchor.required',
  ]);
});

test('6) 読み込み経路も塞がれている: 不一致を含むバックアップは readBackup が ok:false', () => {
  const one = readBackup(JSON.parse(JSON.stringify(buildBackup([{ ...base(), ...MISMATCH }]))));
  assert.equal(one.ok, false);
  assert.deepEqual(one.items, []);
  assert.deepEqual(one.meta, {});
  assert.deepEqual(one.errors, [{ field: 'trialEndDate', code: 'trialEndDate.invalid', index: 0 }]);

  // 2件中2件目にあっても index つきで返り、1件も取り込まない（部分取り込みをしない）
  const two = readBackup(
    JSON.parse(JSON.stringify(buildBackup([base(), { ...base(), ...MISMATCH, status: 'stopped' }]))),
  );
  assert.equal(two.ok, false);
  assert.deepEqual(two.items, []);
  assert.ok(
    two.errors.some((error) => error.code === 'trialEndDate.invalid' && error.index === 1),
    'trialEndDate.invalid が何件目かつきで返っていない',
  );

  // 通るべきケース: 終了日なしの通常項目と、同値のトライアル項目は取り込める
  const good = readBackup(
    JSON.parse(
      JSON.stringify(
        buildBackup([
          { ...base(), trialEndDate: null },
          { ...base(), trialEndDate: '2026-12-01', renewalAnchor: '2026-12-01' },
        ]),
      ),
    ),
  );
  assert.equal(good.ok, true);
  assert.deepEqual(good.errors, []);
  assert.equal(good.items.length, 2);
  assert.equal(good.items[0].trialEndDate, null);
  assert.equal(good.items[1].trialEndDate, '2026-12-01');
  assert.equal(good.items[1].renewalAnchor, '2026-12-01');
});

test('6) 相互関係の検査でもエラーコードは16種から増えない', () => {
  const collected = new Set();
  const inputs = [
    { ...base(), ...MISMATCH },
    { ...base(), ...MISMATCH, status: 'stopped' },
    { ...base(), trialEndDate: '2026-12-15', renewalAnchor: '' },
    { ...base(), trialEndDate: '2026-12-15', renewalAnchor: '2026-02-30' },
  ];
  for (const input of inputs) {
    for (const error of validate(input).errors) collected.add(error.code);
  }
  assert.ok(collected.has('trialEndDate.invalid'), '不一致で trialEndDate.invalid が出ていない');
  for (const code of collected) {
    assert.ok(EXPECTED_CODES.includes(code), `16種の外のコードが出た: ${code}`);
  }
  // 不一致専用のコードを新設していない（16種の集合一致は別テストが見ている）
  assert.equal(new Set(ERROR_CODES).size, 16);
  for (const invented of [
    'trialEndDate.mismatch',
    'trialEndDate.conflict',
    'trialEndDate.required',
    'renewalAnchor.mismatch',
    'schema.invariant',
  ]) {
    assert.equal(ERROR_CODES.includes(invented), false, `新コードが一覧に入った: ${invented}`);
    assert.equal(MODEL_SOURCE.includes(invented), false, `新コードが本文にある: ${invented}`);
  }
});

test('6) js/model.js は相互関係の検査を validate の中だけで行う（normalize と dates.js へ逃がさない）', () => {
  // normalize は値を書き換えない（trialEndDate を renewalAnchor へそろえる、などの親切をしない）
  const normalized = normalize({ ...base(), ...MISMATCH });
  assert.equal(normalized.trialEndDate, MISMATCH.trialEndDate);
  assert.equal(normalized.renewalAnchor, MISMATCH.renewalAnchor);
  // model.js は何も import しない葉のまま（裁定#57・#78）。基準日の選択を借りてこない
  const importLines = MODEL_SOURCE.split('\n').filter((line) => /^\s*import\b/.test(line));
  assert.deepEqual(importLines, [], 'model.js が何かを import している（葉でなくなっている）');
  assert.equal(MODEL_SOURCE.includes('anchorFor'), false, '基準日の選択が model に入っている');
});

// -------------------------------------- 受け入れ条件7: readBackup の meta の検証（裁定#83）
//
// 背景: readBackup が meta を素通ししていたため、JSON読み込みで任意の値が meta.lastBackupAt に入り、
// js/store.js がそのまま端末に永続化していた（store は内部呼び出しを信頼する設計 / 裁定#86）。
// 特に未来の瞬間は js/backup.js の日数計算で「直前に書き出した」側へ倒れるため、
// バックアップの催促が永久に止まる。形（瞬間として読めるか）はここで止め、
// 時間軸（今日より後か）は時計を持つ js/backup.js 側で止める（裁定#83・#84 の分担）。
//
// この節が固定する仕様:
//   - meta が原因で ok:false にしない / エラーコードも返さない（16種を増やさない）
//   - 既知キーだけを残し、瞬間として読めない値は null に倒す / 未知キーは落とす

// Map を包んだ最小の偽ストレージ。store の既定の meta を読むためだけに使う。
// test/ のファイルは自己完結させる規約なので、store.test.js の偽ストレージを共有しない
function createFakeStorage() {
  const map = new Map();
  const api = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    key: (index) => [...map.keys()][index] ?? null,
  };
  Object.defineProperty(api, 'length', { get: () => map.size });
  return api;
}

// toISOString() が作る形のダミーの瞬間
const VALID_INSTANT = '2026-11-01T00:00:00.000Z';

// meta だけを差し替えたバックアップ（buildBackup は非オブジェクトの meta を {} に倒すので、
// 配列・文字列・null のような型違いを渡すには組み立て後に差し替える）
const backupWithMeta = (meta, items = [base()]) => ({ ...buildBackup(items), meta });

const metaOf = (value) => readBackup(backupWithMeta({ lastBackupAt: value })).meta.lastBackupAt;

test('7) 瞬間として読めない meta.lastBackupAt は null に倒れ、項目の取り込みは止まらない', () => {
  const broken = [
    42,
    true,
    ['x'],
    {},
    '',
    '   ',
    '2026-02-30T00:00:00.000Z',
    '2026-12-06T17:30',
    '2026/12/06',
    '2026-11-23',
  ];
  for (const bad of broken) {
    const label = JSON.stringify(bad) ?? String(bad);
    const result = readBackup(
      backupWithMeta({ lastBackupAt: bad }, [base(), withField('name', 'テストサービスB')]),
    );
    assert.equal(result.ok, true, `meta が原因で取り込みを失敗させている: ${label}`);
    assert.equal(result.meta.lastBackupAt, null, `null に倒れていない: ${label}`);
    // 通るべきケース: meta が壊れていても項目の取り込み自体は成功する（裁定#49・#60 と同じ向き）
    assert.equal(result.items.length, 2, `項目を取り込んでいない: ${label}`);
    assert.deepEqual(result.errors, [], `meta でエラーを返している: ${label}`);
  }
});

test('7) 正常な meta.lastBackupAt は原値のまま返る（通るべきケース / 裁定#36）', () => {
  const result = readBackup(backupWithMeta({ lastBackupAt: VALID_INSTANT }));
  assert.equal(result.ok, true);
  assert.equal(result.meta.lastBackupAt, VALID_INSTANT, '正常な値を書き換えている');
  assert.deepEqual(result.meta, { lastBackupAt: VALID_INSTANT });
  assert.deepEqual(result.errors, []);
  // 境界のちょうど内側（時刻の上端 / 年の下端・上端 / 閏日）も原値のまま通る
  for (const good of [
    '2026-11-01T23:59:59.999Z',
    '1000-01-01T00:00:00.000Z',
    '9999-12-31T23:59:59.999Z',
    '2028-02-29T12:34:56.789Z',
  ]) {
    const ok = readBackup(backupWithMeta({ lastBackupAt: good }));
    assert.equal(ok.ok, true, good);
    assert.equal(ok.meta.lastBackupAt, good, `境界の内側を落としている: ${good}`);
  }
});

test('7) 受け付けた meta.lastBackupAt は必ず有限の瞬間である（チケットの受け入れ形との一致）', () => {
  // js/model.js は形・暦・時刻の範囲だけで判定し Date の解釈を呼ばない（到達しないガードを置かないため）。
  // チケットが書いている受け入れ形「Date の解釈が有限」と集合がずれていないことを、ここで機械的に確かめる
  const accepted = [
    '2026-11-01T00:00:00.000Z',
    '2026-11-01T23:59:59.999Z',
    '1000-01-01T00:00:00.000Z',
    '9999-12-31T23:59:59.999Z',
    '2028-02-29T12:34:56.789Z',
    '2099-01-01T00:00:00.000Z',
    ' 2026-11-01T00:00:00.000Z\n',
  ];
  let kept = 0;
  for (const value of accepted) {
    const stored = metaOf(value);
    assert.notEqual(stored, null, `受け付けるはずの値を落としている: ${JSON.stringify(value)}`);
    assert.ok(
      Number.isFinite(Date.parse(stored)),
      `受け付けた値が有限の瞬間になっていない: ${JSON.stringify(stored)}`,
    );
    // 解釈した瞬間を書き戻すと同じ文字列になる（繰り上げが起きていない）
    assert.equal(new Date(Date.parse(stored)).toISOString(), stored, stored);
    kept += 1;
  }
  assert.equal(kept, accepted.length, '検査が空振りしている');
});

test('7) meta が無い・空・型違いでも { lastBackupAt: null } で ok:true（通るべきケース / 裁定#36）', () => {
  const withoutMeta = buildBackup([base()]);
  delete withoutMeta.meta;
  const cases = [
    withoutMeta,
    backupWithMeta({}),
    backupWithMeta([]),
    backupWithMeta(['x']),
    backupWithMeta('x'),
    backupWithMeta(''),
    backupWithMeta(null),
    backupWithMeta(undefined),
    backupWithMeta(0),
    backupWithMeta(true),
  ];
  for (const backup of cases) {
    const label = JSON.stringify(backup.meta) ?? String(backup.meta);
    const result = readBackup(backup);
    assert.equal(result.ok, true, `meta が原因で取り込みを失敗させている: ${label}`);
    assert.deepEqual(result.meta, { lastBackupAt: null }, label);
    assert.deepEqual(result.errors, [], label);
    assert.equal(result.items.length, 1, label);
  }
});

test('7) meta の未知キーを落とす（戻り値のキー集合は既知キーだけ）', () => {
  const result = readBackup(backupWithMeta({ lastBackupAt: null, evil: 'y' }));
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.meta), ['lastBackupAt']);
  assert.equal('evil' in result.meta, false, '未知キーが残っている');
  // 正常な既知キーと一緒でも未知キーは落ちる。meta の中のキーは schema の検査に影響しない
  const kept = readBackup(
    backupWithMeta({ lastBackupAt: VALID_INSTANT, evil: 'y', version: 99, kind: 'other', items: 'x' }),
  );
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.meta, { lastBackupAt: VALID_INSTANT });
});

test('7) meta からプロトタイプ汚染の経路を作らない', () => {
  const result = readBackup(
    JSON.parse('{"kind":"subscan-backup","version":1,"items":[],"meta":{"__proto__":{"p":1}}}'),
  );
  assert.equal(result.ok, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(result.meta, '__proto__'),
    false,
    '戻り値の meta に自分のキーとして __proto__ がある',
  );
  assert.deepEqual(Object.keys(result.meta), ['lastBackupAt']);
  assert.equal(({}).p, undefined, 'Object.prototype が汚染された');
  assert.equal(Object.prototype.p, undefined, 'Object.prototype が汚染された');
  // 既知キーをプロトタイプ経由で持ち込めない（meta の値をプロトタイプ込みで引いていない）
  const viaProto = JSON.parse(
    '{"kind":"subscan-backup","version":1,"items":[],"meta":{"__proto__":{"lastBackupAt":"2026-11-01T00:00:00.000Z"}}}',
  );
  assert.equal(readBackup(viaProto).meta.lastBackupAt, null, 'プロトタイプ経由の値を拾っている');
});

test('7) meta の既知キーが js/store.js の defaultMeta() と一致する（裁定#57 の歯止め）', () => {
  const store = createStore(createFakeStorage(), () => '2026-12-07T00:00:00.000Z');
  const storeKeys = Object.keys(store.getMeta()).sort();
  const readKeys = Object.keys(readBackup(buildBackup([base()])).meta).sort();
  assert.ok(storeKeys.length > 0, 'store の meta のキーが取れない（検査が空振りしている）');
  assert.deepEqual(
    readKeys,
    storeKeys,
    'js/store.js の defaultMeta() と readBackup の meta でキー集合がずれている',
  );
  // 期待値を検査対象の定義から取らないため、テスト側に独立した定数を置く（裁定#23）
  assert.deepEqual(storeKeys, ['lastBackupAt']);
});

test('7) buildBackup → readBackup の往復で meta.lastBackupAt が一致する', () => {
  const backup = buildBackup([base()], { lastBackupAt: VALID_INSTANT });
  const restored = readBackup(JSON.parse(JSON.stringify(backup)));
  assert.equal(restored.ok, true);
  assert.equal(restored.meta.lastBackupAt, VALID_INSTANT);
  assert.deepEqual(restored.meta, { lastBackupAt: VALID_INSTANT });
});

test('7) meta.lastBackupAt 4変形: 大文字小文字 / 空白 / 記号 / 値の形', () => {
  // 1) 大文字小文字: T と Z は大文字だけ（toISOString が作る形に限る）
  for (const bad of [
    '2026-11-01t00:00:00.000Z',
    '2026-11-01T00:00:00.000z',
    '2026-11-01t00:00:00.000z',
  ]) {
    assert.equal(metaOf(bad), null, bad);
  }
  // 2) 空白: 前後は trim して受ける（trim は model の責務 / 裁定#58）。途中の空白は受けない
  for (const good of [
    ' 2026-11-01T00:00:00.000Z',
    '2026-11-01T00:00:00.000Z\n',
    '　2026-11-01T00:00:00.000Z\t',
  ]) {
    assert.equal(metaOf(good), VALID_INSTANT, `前後の空白を落としていない: ${JSON.stringify(good)}`);
  }
  for (const bad of [
    '2026-11-01 T00:00:00.000Z',
    '2026-11-01T00:00:00.000 Z',
    '2026-11-01T00: 00:00.000Z',
    '2026-11-0 1T00:00:00.000Z',
    '2026 -11-01T00:00:00.000Z',
  ]) {
    assert.equal(metaOf(bad), null, JSON.stringify(bad));
  }
  // 3) 引用符・記号: 区切りは - と : と . のみ
  for (const bad of [
    "'2026-11-01T00:00:00.000Z'",
    '"2026-11-01T00:00:00.000Z"',
    '2026/11/01T00:00:00.000Z',
    '2026.11.01T00:00:00.000Z',
    '2026-11-01T00.00.00.000Z',
    '2026-11-01T00:00:00,000Z',
    '+2026-11-01T00:00:00.000Z',
    '-2026-11-01T00:00:00.000Z',
    '2026-11-01T00:00:00.000+00:00',
    '2026-11-01T00:00:00.000Z/',
  ]) {
    assert.equal(metaOf(bad), null, JSON.stringify(bad));
  }
  // 4) 値の形: 桁の欠け・余り / 時刻の上限 / 暦に無い日 / 年の範囲 / 型違い
  for (const bad of [
    '2026-11-01T00:00:00Z',
    '2026-11-01T00:00:00.00Z',
    '2026-11-01T00:00:00.0000Z',
    '2026-11-01T0:00:00.000Z',
    '2026-11-01T00:00:00.000',
    '2026-11-01T00:00.000Z',
    '2026-11-01',
    '20261101T000000.000Z',
    '2026-11-01T24:00:00.000Z',
    '2026-11-01T23:60:00.000Z',
    '2026-11-01T23:59:60.000Z',
    '2026-11-01T99:99:99.999Z',
    '2026-02-30T00:00:00.000Z',
    '2027-02-29T00:00:00.000Z',
    '2026-04-31T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    '2026-00-01T00:00:00.000Z',
    '2026-11-00T00:00:00.000Z',
    '2026-11-32T00:00:00.000Z',
    '0999-12-31T23:59:59.999Z',
    '0001-01-01T00:00:00.000Z',
    '0500-06-15T00:00:00.000Z',
    'now',
    '',
    '   ',
    42,
    0,
    -1,
    1762000000000,
    true,
    false,
    null,
    undefined,
    [],
    ['x'],
    [VALID_INSTANT],
    {},
    { lastBackupAt: VALID_INSTANT },
  ]) {
    assert.equal(metaOf(bad), null, JSON.stringify(bad) ?? String(bad));
  }
  // 未来の瞬間は「形」としては正しいので、ここでは通る（時間軸の判定は js/backup.js の担当 / 裁定#84）
  assert.equal(metaOf('2099-01-01T00:00:00.000Z'), '2099-01-01T00:00:00.000Z');
});

test('7) meta の検証でエラーコードを増やしていない（16種のまま）', () => {
  const collected = new Set();
  const backups = [
    backupWithMeta({ lastBackupAt: 42 }),
    backupWithMeta({ lastBackupAt: '2026-02-30T00:00:00.000Z' }),
    backupWithMeta({ lastBackupAt: null, evil: 'y' }),
    backupWithMeta('x'),
    backupWithMeta([]),
    // meta が壊れていて、かつ項目も不正なときは項目のコードだけが返る
    backupWithMeta({ lastBackupAt: 42 }, [withField('cycle', 'quarterly')]),
  ];
  for (const backup of backups) {
    for (const error of readBackup(backup).errors) collected.add(error.code);
  }
  assert.deepEqual([...collected], ['cycle.invalid'], 'meta 由来のコードが返っている');
  assert.equal(new Set(ERROR_CODES).size, 16);
  for (const invented of [
    'meta.invalid',
    'meta.required',
    'schema.meta',
    'lastBackupAt.invalid',
    'lastBackupAt.required',
  ]) {
    assert.equal(ERROR_CODES.includes(invented), false, `新コードが一覧に入った: ${invented}`);
    assert.equal(MODEL_SOURCE.includes(invented), false, `新コードが本文にある: ${invented}`);
  }
});
