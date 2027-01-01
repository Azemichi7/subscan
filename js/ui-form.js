// T-006: 登録・編集フォーム。ctx.els.form に描画し、保存は必ず ctx.store.upsert() 経由で行う
//
// 方針（チケット T-006 / requirements 1-2・1-3・1-10）:
//   - 判定・組み立ては純粋関数（FORM_KEYS / fromFormValues / visibleKeys / toFormValues /
//     validateFormOnly / messageFor）に切り出し、DOM に触る範囲を最小にする
//   - 保存前の検証は js/model.js（ctx.store.upsert が通す）が正。フォームが自分で持つ検証は
//     trialEndDate.required の1件だけ（入力欄が出ていない項目のエラーを出さないため）
//   - normalize を自分で呼んで store へ直接書く経路は作らない。normalize は不正値を原値のまま
//     残す仕様（T-002 / 裁定#9・#40）なので、validate を通さない保存は不正値を永続化する
//   - 繰り越しの計算（js/dates.js）はこのモジュールの担当外。計算した更新日を画面に出さない
//   - 要素を隠すときは hidden 属性 ＋ インライン display:none !important の両方（裁定#52）。
//     自分のCSSで [hidden] を定義しない（裁定#47。定義場所は css/gate.css だけ）
//   - 「トライアル中」は保存しないUI専用の状態。ONのときは trialEndDate をそのまま
//     renewalAnchor に入れて保存し、画面に出ていない旧値は使わない（requirements 1-10）
//   - 削除（T-016 / requirements 1-5 改訂 / 裁定#107）は編集モードでだけ出し、ctx.store.remove()
//     だけを通す。ストレージのキーを消すAPIはこのモジュールからも呼ばない。
//     元に戻せない操作なので確認のワンステップを必須にする（js/backup.js と同じ scope.confirm の
//     流儀。init の第4引数で差し替えられる）。確認文には対象の名前を出し、同意が取れなければ消さない
//
// 検査を書くときの4変形:
//   1) 大文字小文字: エラーコード / status / cycle の列挙値は JS が区別するのでそのまま照合する
//      （'Monthly' や 'STORAGE.QUOTA' は別物として扱い、既知の値へ寄せない）
//   2) 空白: 「空かどうか」は trim して判定する（空白だけの入力を入力済みとみなさない）
//   3) 記号・引用符: 金額の , ¥ 円 や日付の区切りは解釈せず原値を js/model.js へ渡す
//   4) 値の形: 空文字 / null / undefined / 0 / 負値 / 型違いを明示的に分岐する（0 を空と見ない）

// フォームの項目キー（requirements 1-2 の確定10項目。増やさない・減らさない）。
// isTrial だけは保存されないUI専用の状態で、fromFormValues の戻り値には現れない
export const FORM_KEYS = Object.freeze([
  'name',
  'amount',
  'cycle',
  'renewalAnchor',
  'paymentMethod',
  'memo',
  'startDate',
  'isTrial',
  'trialEndDate',
  'warnDaysOverride',
]);

// エラーコード1件に対応する日本語。T-002 の16種 + フォーム固有の trialEndDate.required +
// T-005 の storage.quota / id.notFound / id.duplicate の20種。文言は重複させない
// （同じ文から2つの原因を見分けられないため）
const MESSAGES = Object.freeze({
  'name.required': 'サービス名を入力してください',
  'name.tooLong': 'サービス名が長すぎます（60文字まで）',
  'amount.required': '金額を入力してください',
  'amount.invalid': '金額は半角数字で入力してください（0〜9999999）',
  'cycle.invalid': '請求サイクルを選んでください（月額 / 年額）',
  'renewalAnchor.required': '次回更新日を入力してください',
  'renewalAnchor.invalid': '次回更新日は実在する日付を入力してください',
  'paymentMethod.tooLong': '支払い方法が長すぎます（30文字まで）',
  'memo.tooLong': 'メモが長すぎます（200文字まで）',
  'startDate.invalid': '開始日は実在する日付を入力してください',
  'trialEndDate.invalid': 'トライアル終了日は実在する日付を入力してください',
  'trialEndDate.required': 'トライアル終了日を入力してください',
  'status.invalid': '状態の値が不正です。画面を開き直してください',
  'warnDaysOverride.invalid': '警告日数は0〜365の半角数字で入力してください',
  'schema.version': 'データの形式のバージョンが合いません',
  'schema.kind': 'このデータはサブスク台帳のバックアップではありません',
  'schema.items': 'バックアップの項目一覧が壊れています',
  'storage.quota': '端末の空き容量が足りません。JSONを書き出してから不要な項目を停止してください',
  'id.notFound': '対象の項目が見つかりません。画面を開き直してください',
  'id.duplicate': '同じIDの項目が重複しています',
});

const UNKNOWN_MESSAGE = '入力内容を確認してください';

// T-016: 削除の確認文と、確認そのものが出せないときの1行。
// 文言はチケットで固定し、テストが literal で照合する（裁定#23）。
// 確認が出せない環境では削除しない（安全側 / 裁定#44）。沈黙もさせない
const CONFIRM_UNSUPPORTED = '確認の表示ができないため削除を中止しました（データは変更していません）';

// T-023: 書き換えの途中で入力が消える操作（別の項目・同じ項目の編集を開く / 停止 / 再開）の確認文と、
// 確認が出せないときの1行。確認が出せない環境では進めない（削除と同じ安全側 / 裁定#44）
const DISCARD_CONFIRM = '保存していない内容は消えます。よろしいですか？';
const DISCARD_UNSUPPORTED =
  '確認の表示ができないため、編集を切り替えませんでした（入力は残っています）';

// T-015: 保存成功を非ブロッキングのトーストで知らせる（裁定#106）。
// 表示時間（ms）はモジュール定数にし、テストはタイマーの差し替えで時間に依存せず検査する。
// 正確な体感（短すぎ/長すぎ）は POゲートで調整する（目安 3000〜4000ms）
const TOAST_MS = 3500;

// タイマーの差し替え口（裁定#46。init の第3引数で渡す）。
// app.js は init(ctx) の1引数で呼び、この既定値が使われる。
// Node のタイマーはプロセスを起こし続けるので、UIの自動消去が
// イベントループを占有しないよう unref できるときは外す（ブラウザは数値を返すので無視される）
const defaultTimers = Object.freeze({
  set: (fn, ms) => {
    const handle = globalThis.setTimeout(fn, ms);
    if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clear: (id) => globalThis.clearTimeout(id),
});

// --- 小さな純粋ヘルパー ---

// オブジェクト以外（null / 配列 / 文字列 / undefined）は空オブジェクトに倒す。
// 呼び出し側が何を渡しても参照で落ちないようにするための入口
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// 「トライアル中」チェックの真偽。DOM のチェックボックスは boolean しか返さないため
// 真偽値への素直な変換で足りる（非空文字列はONとして扱う）。
// visibleKeys / fromFormValues / validateFormOnly がこの1箇所を共有するので、
// 「欄は出ているのに保存されない」ような食い違いが起きない
function isTrialOn(values) {
  return Boolean(plainObject(values).isTrial);
}

// 文字列は trim、それ以外は原値。空の判定を1箇所にまとめるための前処理
function trimOrKeep(value) {
  return typeof value === 'string' ? value.trim() : value;
}

// 空（未入力）とみなすもの: null / undefined / 空白だけの文字列
function isEmptyValue(value) {
  const trimmedValue = trimOrKeep(value);
  return trimmedValue === null || trimmedValue === undefined || trimmedValue === '';
}

// 任意項目の文字列・日付: 空なら null、そうでなければ trim 済みの値（型違いは原値のまま）
function emptyToNull(value) {
  return isEmptyValue(value) ? null : trimOrKeep(value);
}

// 必ず文字列で渡す項目: null / undefined は ''。型違いは原値のまま渡して model の判定に委ねる
function textOrEmpty(value) {
  const trimmedValue = trimOrKeep(value);
  if (trimmedValue === null || trimmedValue === undefined) return '';
  return trimmedValue;
}

// 数値項目: 空なら null、半角数字だけなら数値、それ以外は原値のまま
// （原値を渡すことで、model が amount.invalid / warnDaysOverride.invalid を返せる。
//  '1,000' や全角数字の解釈は js/model.js の責務なので、ここで先に潰さない）
function numberOrKeep(value) {
  if (isEmptyValue(value)) return null;
  const trimmedValue = trimOrKeep(value);
  if (typeof trimmedValue === 'number') return trimmedValue;
  if (typeof trimmedValue === 'string' && /^[0-9]+$/.test(trimmedValue)) return Number(trimmedValue);
  return value;
}

// 保存値 → 入力欄の文字列。null / undefined は ''、数値は文字列化（0 を空にしない）。
// それ以外の型は入力欄に出せる形がないので '' にする（保存すると必須エラーで気付ける）
function valueToText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

// --- 純粋関数（テスト対象） ---

// 入力欄の値 → ctx.store.upsert() に渡すオブジェクト。
// isTrial キーは出力しない（保存されないUI専用の状態 / requirements 1-10）
export function fromFormValues(values) {
  const source = plainObject(values);
  const trial = isTrialOn(source);
  return {
    // id / status は入力欄ではないが、編集中の項目を上書きするために往復させる。
    // id が空なら model.normalize が新しいIDを作り、status が空なら 'active' になる
    id: textOrEmpty(source.id),
    name: textOrEmpty(source.name),
    amount: numberOrKeep(source.amount),
    cycle: textOrEmpty(source.cycle),
    // トライアル中は終了日がそのまま基準（アンカー）になる。
    // 画面に出ていない renewalAnchor の旧値は使わない（PO決定 2026-11-24）
    renewalAnchor: trial ? emptyToNull(source.trialEndDate) : emptyToNull(source.renewalAnchor),
    paymentMethod: textOrEmpty(source.paymentMethod),
    memo: textOrEmpty(source.memo),
    startDate: emptyToNull(source.startDate),
    // チェックOFFなら、入力欄に値が残っていても null にして保存する
    trialEndDate: trial ? emptyToNull(source.trialEndDate) : null,
    status: textOrEmpty(source.status),
    warnDaysOverride: numberOrKeep(source.warnDaysOverride),
  };
}

// そのときフォームに表示するキー。トライアル中は次回更新日の欄を出さず、
// OFFに戻すと次回更新日の欄が復帰してトライアル終了日の欄が消える
export function visibleKeys(values) {
  const hiddenKey = isTrialOn(values) ? 'renewalAnchor' : 'trialEndDate';
  return FORM_KEYS.filter((key) => key !== hiddenKey);
}

// 保存済みの1件 → 入力欄に入れる値。null は ''、終了日があればチェックON
// （終了日が過去でもONのまま。終了日はアンカーとして使われ続けるため）
export function toFormValues(item) {
  const source = plainObject(item);
  const trialEnd = source.trialEndDate;
  return {
    id: valueToText(source.id),
    name: valueToText(source.name),
    amount: valueToText(source.amount),
    cycle: valueToText(source.cycle),
    renewalAnchor: valueToText(source.renewalAnchor),
    paymentMethod: valueToText(source.paymentMethod),
    memo: valueToText(source.memo),
    startDate: valueToText(source.startDate),
    isTrial: trialEnd !== null && trialEnd !== undefined,
    trialEndDate: valueToText(trialEnd),
    status: valueToText(source.status),
    warnDaysOverride: valueToText(source.warnDaysOverride),
  };
}

// フォームだけが持つ検証。trialEndDate.required の1件のみを扱う
// （js/model.js はこのコードを返さない / T-002）。
// 入力欄が出ていない renewalAnchor のエラーは併記しない
export function validateFormOnly(values) {
  const source = plainObject(values);
  const errors = [];
  if (isTrialOn(source) && isEmptyValue(source.trialEndDate)) {
    errors.push({ field: 'trialEndDate', code: 'trialEndDate.required' });
  }
  return { errors };
}

// 項目に結び付くエラーを FORM_KEYS の順にそろえる（入力欄の並びと戻り値の並びを合わせる / 波10 m3）。
// 項目キーを持たないエラー（storage / id / schema など）は、元の並びのまま後ろへ回す
function sortByFormKeys(errors) {
  const list = Array.isArray(errors) ? errors : [];
  const rankOf = (error) => {
    const field = plainObject(error).field;
    const at = typeof field === 'string' ? FORM_KEYS.indexOf(field) : -1;
    return at < 0 ? FORM_KEYS.length : at;
  };
  return list
    .map((error, index) => ({ error: error, index: index }))
    .sort((a, b) => rankOf(a.error) - rankOf(b.error) || a.index - b.index)
    .map((entry) => entry.error);
}

// エラーコード1件 → 日本語1行。未知のコードは共通の文言に倒す。
// プロトタイプ由来のキー（'constructor' 等）を拾わないよう自分のキーだけを見る
export function messageFor(error) {
  const code =
    typeof error === 'string'
      ? error
      : typeof plainObject(error).code === 'string'
        ? plainObject(error).code
        : '';
  if (!Object.prototype.hasOwnProperty.call(MESSAGES, code)) return UNKNOWN_MESSAGE;
  const message = MESSAGES[code];
  return typeof message === 'string' && message !== '' ? message : UNKNOWN_MESSAGE;
}

// 成功したときの1行。保存した名前と、利用者が入力した基準日（アンカー）をそのまま出す。
// 計算した次の更新日ではない（繰り越しの計算はこのモジュールの担当外 / 裁定#102）。
// kind は 'saved' / 'stopped' / 'resumed' / 'deleted' の4値で、未知の値は 'saved' として扱う。
// 列挙値はオブジェクトの添字で引かず明示的に照合する（裁定#59）。
// 空の日付・空の名前の枠は保存の成功経路からは到達しないが、
// 純粋関数として検査できる形にしてある（DOM を経由せずに文言を固定する）
export function resultText(kind, values, count) {
  const source = plainObject(values);
  const nameText = valueToText(source.name).trim();
  const shownName = nameText === '' ? '（名称なし）' : nameText;
  const anchorText = valueToText(source.renewalAnchor).trim();
  const head =
    kind === 'stopped'
      ? '停止しました'
      : kind === 'resumed'
        ? '再開しました'
        : kind === 'deleted'
          ? '削除しました'
          : '保存しました';
  // 日付を出すのは保存のときだけ。空のときは「更新日 null」のような表示を作らず件数だけにする
  // （削除に更新日は無関係なので 'deleted' でも出さない / T-016）
  const withDate =
    kind !== 'stopped' && kind !== 'resumed' && kind !== 'deleted' && anchorText !== '';
  const datePart = withDate ? '更新日 ' + anchorText + ' / ' : '';
  // 件数が数値でないときは、語がそのまま出ないよう 0 に倒す（日付と同じ向き）
  const countText = typeof count === 'number' && Number.isFinite(count) ? String(count) : '0';
  return head + ': ' + shownName + '（' + datePart + '登録 ' + countText + ' 件）';
}

// 対象の名前を必ず出す（「どれを消すのか」が分からない確認は確認になっていない）。
// 名前が空のときの（名称なし）は resultText と同じ表記にそろえる
function deleteConfirmText(values) {
  const nameText = valueToText(plainObject(values).name).trim();
  const shownName = nameText === '' ? '（名称なし）' : nameText;
  return '「' + shownName + '」を削除します。元に戻せません。よろしいですか？';
}

// 編集中の目印クラスを付け外しした className を返す（T-018 / 裁定#111）。
// 空白区切りの1語として完全一致で扱うので、二重に付かず、'is-editing-xyz' のような別のクラスも消さない
const EDITING_CLASS = 'is-editing';
export function editingClassName(base, editing) {
  const names = valueToText(base)
    .split(/\s+/)
    .filter((name) => name !== '' && name !== EDITING_CLASS);
  if (editing === true) names.push(EDITING_CLASS);
  return names.join(' ');
}

// --- 画面（DOM） ---

// 1項目の定義。label / 入力型 / 添え書きはチケットの表のとおりで、増やさない・減らさない
const FIELD_DEFS = Object.freeze({
  name: { label: 'サービス名', mark: '（必須）', type: 'text' },
  amount: {
    label: '金額（税込）',
    mark: '（必須）',
    type: 'number',
    hint: '実際に請求される額を入れてください',
  },
  cycle: {
    label: '請求サイクル',
    mark: '（必須）',
    type: 'select',
    options: [
      ['monthly', '月額'],
      ['yearly', '年額'],
    ],
  },
  renewalAnchor: {
    label: '次回更新日',
    mark: '（必須）',
    type: 'date',
    hint: 'この日を基準に、毎月（毎年）自動で次の更新日へ進みます。直すのは解約したときだけです',
  },
  paymentMethod: {
    label: '支払い方法',
    mark: '（任意）',
    type: 'text',
    placeholder: 'Apple / Google / カード / 口座',
  },
  memo: { label: 'メモ', mark: '（任意）', type: 'textarea' },
  startDate: { label: '開始日', mark: '（任意）', type: 'date' },
  isTrial: { label: 'トライアル中', mark: '', type: 'checkbox' },
  trialEndDate: {
    label: 'トライアル終了日',
    mark: '（必須）',
    type: 'date',
    hint: 'トライアル中は、トライアル終了日が基準（次回更新日）になります。終了後の操作は不要です',
  },
  warnDaysOverride: {
    label: '警告日数（既定と違う場合）',
    mark: '（任意）',
    type: 'number',
    hint: '既定は月額7日前・年額30日前。空欄なら既定のままです',
  },
});

// 読めない文字（badInput）のまま保存すると、値が '' になって「空欄」として保存されてしまう数値欄。
// 未入力を model が止めてくれる欄（`<キー>.required` の文言がある＝金額）は、保存がそちらで止まるので
// ここでは見ない。キー名を直書きせずこの条件から決めるので、FIELD_DEFS のキー名が変わっても
// save() が落ちない（波10 m2）
const SILENT_NUMBER_KEYS = Object.freeze(
  FORM_KEYS.filter(
    (key) =>
      plainObject(FIELD_DEFS[key]).type === 'number'
      && !Object.prototype.hasOwnProperty.call(MESSAGES, key + '.required'),
  ),
);

// トライアルON のときだけ出す金額の案内（requirements 1-3）
const TRIAL_AMOUNT_NOTE = '金額はトライアル後の金額を入れてください';

// 隠すときは hidden 属性とインラインの display:none !important の両方（裁定#52）。
// インラインの !important はどのCSSにも勝つので、CSSの読み込み順に左右されない
function styleOf(el) {
  const style = el === null || el === undefined ? null : el.style;
  return style !== null && typeof style === 'object' ? style : null;
}

function hideElement(el) {
  if (el === null || el === undefined) return;
  if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
  const style = styleOf(el);
  if (style !== null && typeof style.setProperty === 'function') {
    style.setProperty('display', 'none', 'important');
  }
}

function showElement(el) {
  if (el === null || el === undefined) return;
  if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
  const style = styleOf(el);
  if (style !== null && typeof style.removeProperty === 'function') {
    style.removeProperty('display');
  }
}

// 画面内へ寄せる。scrollIntoView を持たない環境では呼ばない（起動も操作も止めない / 裁定#44）。
// 引数はオブジェクト1個に固定して端末差の余地を減らす。
// 移動先は既定で中央（'center'）。編集を開いたときだけ 'start' を渡す（T-020）。
// 例外は沈黙させず console まで出す（裁定#44。外部へは送らない）
function scrollElementIntoView(el, block = 'center') {
  if (el === null || el === undefined) return false;
  if (typeof el.scrollIntoView !== 'function') return false;
  try {
    el.scrollIntoView({ block });
    return true;
  } catch (e) {
    console.error('画面の移動に失敗しました', String((e && e.message) || e));
    return false;
  }
}

function setText(el, text) {
  if (el !== null && el !== undefined) el.textContent = String(text);
}

function createNode(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className !== undefined && className !== '') node.className = className;
  if (text !== undefined && text !== '') node.textContent = text;
  return node;
}

// 1項目分の行（ラベル / 入力欄 / 添え書き / エラー行）を組み立てる
function createField(doc, key, def) {
  const row = createNode(doc, 'div', 'field field-' + key, '');
  const inputId = 'f-' + key;

  const label = createNode(doc, 'label', 'field-label', def.label + def.mark);
  label.setAttribute('for', inputId);

  let input = null;
  if (def.type === 'select') {
    input = doc.createElement('select');
    for (const pair of def.options) {
      const option = doc.createElement('option');
      option.setAttribute('value', pair[0]);
      option.value = pair[0];
      option.textContent = pair[1];
      input.appendChild(option);
    }
  } else if (def.type === 'textarea') {
    input = doc.createElement('textarea');
    input.setAttribute('rows', '3');
  } else {
    input = doc.createElement('input');
    input.setAttribute('type', def.type);
  }
  input.setAttribute('id', inputId);
  input.setAttribute('name', key);
  if (def.type !== 'checkbox' && def.type !== 'select') {
    // iOS対策: 勝手な大文字化を止める（font-size は css/form.css 側で16px以上）
    input.setAttribute('autocapitalize', 'off');
    // autocomplete="off" は <input> に付けない。WebKit は書き出しなどから戻って画面を復元するとき、
    // off の <input> を初期値へ戻すので、入力が消える（T-022 / 裁定#119）。<textarea> は戻されない
    if (def.type === 'textarea') input.setAttribute('autocomplete', 'off');
  }
  if (def.type === 'number') input.setAttribute('inputmode', 'numeric');
  if (def.placeholder !== undefined) input.setAttribute('placeholder', def.placeholder);

  row.appendChild(label);
  row.appendChild(input);

  if (def.hint !== undefined) row.appendChild(createNode(doc, 'p', 'hint', def.hint));

  // エラーは「各項目の直後」に置く。保存のたびに textContent を入れ替える
  const error = createNode(doc, 'p', 'field-error', '');
  error.setAttribute('id', 'e-' + key);
  error.setAttribute('role', 'alert');
  row.appendChild(error);

  return { key, row, input, error };
}

function createButton(doc, label, className) {
  const button = doc.createElement('button');
  // type を明示しないと、将来 form 要素の中に置かれたときに送信ボタンになってしまう
  button.setAttribute('type', 'button');
  button.className = className;
  button.textContent = label;
  return button;
}

// 画面の骨組みを作る。init から切り出しているのは、テストから組み立て結果だけを見られるようにするため
function buildForm(doc) {
  const wrapper = createNode(doc, 'div', 'form-wrapper', '');
  // T-018: 帯の入れ物。見出しと「キャンセル」を1行にまとめ、フォームの先頭に置く。
  // 新規モードでも存在するが、帯としての見た目は is-editing が付いたときだけ（css/form.css）
  const band = createNode(doc, 'div', 'form-band', '');
  const title = createNode(doc, 'h2', 'form-title', '新規登録');
  band.appendChild(title);
  wrapper.appendChild(band);

  const fields = {};
  for (const key of FORM_KEYS) {
    const field = createField(doc, key, FIELD_DEFS[key]);
    fields[key] = field;
    wrapper.appendChild(field.row);
    // 金額の案内（トライアル後の金額）は金額欄の行の中に置き、チェックONのときだけ出す
    if (key === 'amount') {
      field.trialNote = createNode(doc, 'p', 'hint trial-note', TRIAL_AMOUNT_NOTE);
      field.row.appendChild(field.trialNote);
    }
  }

  const actions = createNode(doc, 'div', 'form-actions', '');
  const buttons = {
    save: createButton(doc, '保存', 'btn-save'),
    cancel: createButton(doc, 'キャンセル', 'btn-cancel'),
    stop: createButton(doc, '停止', 'btn-stop'),
    resume: createButton(doc, '再開', 'btn-resume'),
    // T-016: 削除はボタン列の最後（停止 / 再開のさらに後ろ）。隣に並べない＝停止のつもりで
    // 押しにくくする。色でも分ける（css/form.css の `.btn-delete`＝危険色）
    delete: createButton(doc, '削除', 'btn-delete'),
  };
  // キャンセルだけは帯の中に置く（T-018。ボタンは1つのままで、ボタン列には出さない）
  band.appendChild(buttons.cancel);
  for (const key of ['save', 'stop', 'resume', 'delete']) actions.appendChild(buttons[key]);
  wrapper.appendChild(actions);

  // 状態行はボタン列の直後に1つだけ置く。押した位置の真下に結果が出る（裁定#100）。
  // 上下2箇所に同じ文言を出さない。位置はDOMの順序だけで決める（CSS で浮かせない）
  const status = createNode(doc, 'p', 'form-status', '');
  status.setAttribute('id', 'form-status');
  status.setAttribute('role', 'status');
  wrapper.appendChild(status);

  // トースト（非ブロッキングの保存通知 / 裁定#106）。view.wrapper の最後の子に1つだけ置く。
  // document.body には append しない（フォームのDOM内で完結）。画面のどこを見ていても出す
  // 「浮かせ」は css/form.css の position: fixed だけで成る。
  // クラスは form-status と別（form-toast）。role="status" は付けない
  // （状態行がちょうど１つだと数える検査を壊さない）。aria-live で読み上げには乗せる。
  // 初期は hidden 属性＋インライン display:none !important の両方（裁定#52。[hidden] は自分のCSSで定義しない / 裁定#47）
  const toast = createNode(doc, 'div', 'form-toast', '');
  toast.setAttribute('aria-live', 'polite');
  hideElement(toast);
  wrapper.appendChild(toast);

  return { wrapper, band, title, status, toast, fields, buttons };
}

// --- 初期化 ---

// 第2引数以降は裁定#46（既定値つきの追加引数と戻り値を持ってよい）に沿ったテスト用の差し替え口。
// app.js は init(ctx) の1引数で呼び、戻り値は使わない。
// 第4引数 scope は confirm の置き場所（js/backup.js と同じ流儀 / T-016）
export function init(ctx, doc = globalThis.document, timers = defaultTimers, scope = globalThis) {
  const context = plainObject(ctx);
  const els = plainObject(context.els);
  const root = els.form;
  if (root === null || root === undefined) return null;
  if (doc === null || doc === undefined || typeof doc.createElement !== 'function') return null;

  const store = plainObject(context.store);
  const refresh = typeof context.refresh === 'function' ? context.refresh : () => {};
  // confirm の置き場所。オブジェクト以外（null など）が来ても参照で落ちないようにする。
  // confirm が関数でない環境では削除を実行しない（下の removeCurrent / 裁定#44）
  const confirmScope = plainObject(scope);

  // タイマーは型を見てから使う。無ければ張らない（出すが自動では消えないだけ / 裁定#44）。
  // 起動も保存も止めない。次の保存で差し替わる
  const timerApi = plainObject(timers);
  const canSetTimer = typeof timerApi.set === 'function';
  const canClearTimer = typeof timerApi.clear === 'function';
  let toastTimerId = null;
  // 通知の世代。出すとき・隠すときに進め、古いタイマーかどうかを見分ける
  let toastTurn = 0;

  const view = buildForm(doc);
  // 先に空にしてから差し込む（逆順にすると、代入で子要素が消えて何も表示されない）
  if (typeof root.innerHTML === 'string') root.innerHTML = '';
  if (typeof root.appendChild === 'function') root.appendChild(view.wrapper);

  // 編集中の項目。新規モードでは id が空文字
  let editingId = '';
  let editingStatus = '';
  // モードに入った時点の入力内容（保存する形にしたもの）。書き換えの有無はこれと比べる（T-023）
  let baseline = '';

  const fieldInput = (key) => (view.fields[key] ? view.fields[key].input : null);

  const trialChecked = () => {
    const input = fieldInput('isTrial');
    return Boolean(input !== null && input !== undefined && input.checked);
  };

  function readValues() {
    const values = { id: editingId, status: editingStatus };
    for (const key of FORM_KEYS) {
      const input = fieldInput(key);
      if (key === 'isTrial') {
        values[key] = trialChecked();
      } else {
        values[key] = input !== null && typeof input.value === 'string' ? input.value : '';
      }
    }
    return values;
  }

  // 入力欄の文字ではなく、保存する形にそろえて比べる。'1490' と '01490' や前後の空白、
  // 隠れている欄の値のように、保存結果が同じ違いは書き換えに数えない（裁定#120）
  // トライアルのON/OFFは、終了日が空だと保存する形に表れないので別に足す
  const contentKey = () => {
    const values = readValues();
    return JSON.stringify([isTrialOn(values), fromFormValues(values)]);
  };

  // 数値欄に '1-' のような読めない文字があると、ブラウザは値を '' として返すので、
  // 画面には文字が見えているのに空欄と見分けられない。
  // validity が無い・null の環境では badInput を false と見る（例外にせず、これまでどおり落ちない
  // / 裁定#44）。そのとき何で判定することになるかは、呼び出し側で違う（波10 m1）:
  //   - 書きかけの判定（T-023）は、値だけを見る contentKey() の比較が別にあるので取りこぼさない
  //   - 保存を止める判定（T-027）は、ここが false になると止められない。値が '' なので model も
  //     空欄と区別できない（badInput を持たない環境では読めない文字自体が起きないので、これで困らない）
  // FIELD_DEFS に無いキーを渡しても落ちない（number 以外として扱う / 波10 m2）
  const isBadInput = (key) =>
    plainObject(FIELD_DEFS[key]).type === 'number'
    && plainObject(plainObject(fieldInput(key)).validity).badInput === true;

  // 書き換えがあるかの判定（T-023）: 画面に文字が見えている以上、書き換えに数える
  const hasUnreadableNumber = () => FORM_KEYS.some((key) => isBadInput(key));

  // 保存を止めるかの判定（T-027）: SILENT_NUMBER_KEYS の欄（いまは警告日数）は任意項目なので、
  // 読めない文字のまま保存すると model は何も言わず、空欄として保存される。
  // 保存する形に入る前にここで止める。
  // 文言は既存の `<キー>.invalid`（警告日数なら 0〜365の半角数字）を使う＝エラーコードを増やさない
  const unreadableNumberErrors = () =>
    SILENT_NUMBER_KEYS.filter((key) => isBadInput(key)).map((key) => ({
      field: key,
      code: key + '.invalid',
    }));

  // 書き換えがあるときだけ、入力が消えることを確認する（T-023）。
  // 進めてよければ null、進めないときは呼び出し側の戻り値を返す。
  // やめたときは入力・状態行・通知を変えず、何を編集中かが見えるようフォームの上端へ動かす
  function confirmDiscard() {
    if (contentKey() === baseline && !hasUnreadableNumber()) return null;

    let agreed = false;
    try {
      if (typeof confirmScope.confirm !== 'function') throw new Error('確認の表示ができない環境です');
      agreed = confirmScope.confirm(DISCARD_CONFIRM) === true;
    } catch (e) {
      console.error('入力を消す確認を表示できません', String((e && e.message) || e));
      setStatusText(DISCARD_UNSUPPORTED);
      scrollElementIntoView(view.status);
      return { ok: false, code: 'env.confirm' };
    }
    if (agreed) return null;
    scrollElementIntoView(view.wrapper, 'start');
    return { ok: false, code: 'cancelled' };
  }

  function writeValues(values) {
    const source = plainObject(values);
    for (const key of FORM_KEYS) {
      const input = fieldInput(key);
      if (input === null || input === undefined) continue;
      if (key === 'isTrial') input.checked = Boolean(source[key]);
      else input.value = valueToText(source[key]);
    }
    return applyVisibility();
  }

  // 表示する欄の切り替え。トライアルONのときは次回更新日の欄を出さない（PO決定 2026-11-24）
  function applyVisibility() {
    const visible = visibleKeys({ isTrial: trialChecked() });
    for (const key of FORM_KEYS) {
      const field = view.fields[key];
      if (field === undefined) continue;
      if (visible.includes(key)) showElement(field.row);
      else hideElement(field.row);
    }
    const amountField = view.fields.amount;
    if (amountField !== undefined && amountField.trialNote !== undefined) {
      if (trialChecked()) showElement(amountField.trialNote);
      else hideElement(amountField.trialNote);
    }
    return visible;
  }

  function clearErrors() {
    for (const key of FORM_KEYS) {
      const field = view.fields[key];
      if (field !== undefined) setText(field.error, '');
    }
  }

  // エラーを項目のそばに出す。項目に結び付かないコード（storage / id / schema / status）と、
  // 今は表示されていない欄のコードは、見えないところに置かず状態行用の配列で返す
  function showErrors(errors) {
    const list = Array.isArray(errors) ? errors : [];
    const visible = visibleKeys({ isTrial: trialChecked() });
    const byField = new Map();
    const others = [];

    for (const error of list) {
      const entry = plainObject(error);
      const field = typeof entry.field === 'string' ? entry.field : '';
      // トライアルONのときの renewalAnchor は、トライアル終了日の欄の値がそのまま基準になるので
      // 指摘もその欄の下に出す（出ていない欄の下に書くと誰にも読まれない）
      const target = trialChecked() && field === 'renewalAnchor' ? 'trialEndDate' : field;
      const message = messageFor(entry);
      if (Object.prototype.hasOwnProperty.call(view.fields, target) && visible.includes(target)) {
        const current = byField.get(target);
        byField.set(target, current === undefined ? message : current + ' / ' + message);
      } else if (!others.includes(message)) {
        others.push(message);
      }
    }

    for (const pair of byField) setText(view.fields[pair[0]].error, pair[1]);
    // 失敗したときに画面を動かす先を決めるため、文言を入れた項目キーも返す。
    // 並びは FORM_KEYS の順にそろえる（入力欄の並びで最初の1つへ寄せる）
    const touched = FORM_KEYS.filter((key) => byField.has(key));
    return { others: others, fields: touched };
  }

  // 失敗したときの移動先: 項目に結び付くエラーがあれば FORM_KEYS の順で最初の行、
  // 無ければ状態行（メッセージが出る場所）。いずれも呼ぶのは1回だけ
  function scrollToFailure(shown) {
    const keys = Array.isArray(plainObject(shown).fields) ? shown.fields : [];
    const first = keys.length > 0 ? view.fields[keys[0]] : undefined;
    if (first !== undefined && first !== null) return scrollElementIntoView(first.row);
    return scrollElementIntoView(view.status);
  }

  function itemCount() {
    if (typeof store.listAll !== 'function') return 0;
    const list = store.listAll();
    return Array.isArray(list) ? list.length : 0;
  }

  function setStatusText(text) {
    setText(view.status, text);
    return text;
  }

  // 成功のときだけ呼ぶ。状態行と同じ文言をトーストに出し、一定時間後に自動で隠す。
  // 文言のソースは resultText の1回の戸り値（setStatusText が返す値）だけなので、
  // 「同じ文を２箱所に持って片方だけ直す」事故（裁定#82）は起きない。
  // 多重押下は入れ替え: 動いているタイマーを止め、同じ要素の文言を差し替えて測り直す（要素は常に1つ）
  function showToast(text) {
    const toast = view.toast;
    if (toast === null || toast === undefined) return;
    stopToastTimer();
    setText(toast, text);
    showElement(toast);
    if (canSetTimer) {
      const turn = toastTurn;
      toastTimerId = timerApi.set(() => {
        // 止められなかった古いタイマーが、後から出た通知を消さないようにする（T-021）
        if (turn !== toastTurn) return;
        hideElement(toast);
        toastTimerId = null;
      }, TOAST_MS);
    }
  }

  // 動いているタイマーを止め、止められない環境でも古いコールバックを無効にする
  function stopToastTimer() {
    if (toastTimerId !== null && canClearTimer) timerApi.clear(toastTimerId);
    toastTimerId = null;
    toastTurn += 1;
  }

  // 出ている通知を、時間を待たずに隠す（T-021）
  function dismissToast() {
    stopToastTimer();
    hideElement(view.toast);
  }

  function failureText(head, others) {
    return head + (others.length > 0 ? others.join(' / ') : UNKNOWN_MESSAGE);
  }

  // item が null なら新規モード。編集モードでは見出しと停止 / 再開ボタンを切り替える。
  // 編集中の目印（背景色と帯）を触るのはここだけ。見出しの文字と必ず同時に切り替え、
  // 色だけ・文字だけの状態を作らない（T-018 / 裁定#111）
  function setMode(item) {
    clearErrors();
    if (item === null || item === undefined) {
      editingId = '';
      editingStatus = '';
      writeValues(toFormValues({}));
      baseline = contentKey();
      setText(view.title, '新規登録');
      view.wrapper.className = editingClassName(view.wrapper.className, false);
      view.band.className = editingClassName(view.band.className, false);
      hideElement(view.buttons.cancel);
      hideElement(view.buttons.stop);
      hideElement(view.buttons.resume);
      // 削除は編集モードでだけ出す（新規モードには消す対象が無い / T-016）
      hideElement(view.buttons.delete);
      return 'new';
    }

    const values = toFormValues(item);
    editingId = values.id;
    editingStatus = values.status;
    writeValues(values);
    baseline = contentKey();
    setText(view.title, '編集中: ' + (values.name === '' ? '（名称なし）' : values.name));
    view.wrapper.className = editingClassName(view.wrapper.className, true);
    view.band.className = editingClassName(view.band.className, true);
    showElement(view.buttons.cancel);
    // 削除は status の値に関わらず出す（'Active' のような想定外の値の項目こそ消したいため）
    showElement(view.buttons.delete);
    if (editingStatus === 'stopped') {
      showElement(view.buttons.resume);
      hideElement(view.buttons.stop);
    } else if (editingStatus === 'active') {
      showElement(view.buttons.stop);
      hideElement(view.buttons.resume);
    } else {
      // 'Active' のような想定外の値は、どちらのボタンも出さない（押した結果が読めないため）
      hideElement(view.buttons.stop);
      hideElement(view.buttons.resume);
    }
    return 'edit';
  }

  // 保存。検証は ctx.store.upsert() が通す model.validate が正で、
  // ここで normalize を呼んで直接書く経路は作らない（不正値が永続化される / T-002）
  function save() {
    const values = readValues();
    clearErrors();

    // 編集中の項目が既に無いのに保存すると、消えた項目が復活する（T-021）。
    // 新規モードでは引くものが無いので見ない
    if (editingId !== '') {
      const found = findEditingItem('保存できませんでした。');
      if (found.item === null) return found.failure;
    }

    // フォーム側で止めるもの。読めない文字（T-027）は、保存する形では空欄と区別できないので、
    // store.upsert へ渡す前に止める。トライアル終了日の未入力と同じ早抜けで、
    // model 側のエラーは警告日数を直した次の保存で出る
    const formOnly = validateFormOnly(values);
    const blocking = sortByFormKeys(unreadableNumberErrors().concat(formOnly.errors));
    if (blocking.length > 0) {
      const shown = showErrors(blocking);
      setStatusText(failureText('保存できませんでした。', shown.others));
      scrollToFailure(shown);
      return { ok: false, errors: blocking };
    }

    if (typeof store.upsert !== 'function') {
      setStatusText('保存できませんでした。保存機能を初期化できていません');
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    // 文言に出す名前と日付はこの値から取る。setMode(null) で入力欄が空になる前に持つ
    const payload = fromFormValues(values);

    let result = null;
    try {
      result = plainObject(store.upsert(payload));
    } catch (e) {
      // 沈黙させない（裁定#44）。画面には1行、詳細は console まで。外部へは送らない
      console.error('保存に失敗しました', String((e && e.message) || e));
      setStatusText('保存できませんでした。' + UNKNOWN_MESSAGE);
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    if (result.ok === true) {
      setMode(null);
      // 状態行とトーストは同じ resultText の戸り値を使う（ソースが1つ / 裁定#82）
      const message = setStatusText(resultText('saved', payload, itemCount()));
      showToast(message);
      refresh();
      return result;
    }

    const errors = Array.isArray(result.errors) ? result.errors : [];
    const shown = showErrors(errors);
    setStatusText(failureText('保存できませんでした。', shown.others));
    scrollToFailure(shown);
    return { ok: false, errors };
  }

  // 停止 / 再開。status は入力欄にしない（ボタンからだけ変える）
  function changeStatus(next) {
    if (editingId === '') return null;

    if (typeof store.setStatus !== 'function') {
      clearErrors();
      setStatusText('変更できませんでした。保存機能を初期化できていません');
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    // 停止・再開は入力欄の内容を保存せずに編集を終えるので、書きかけがあれば先に聞く（T-023 E1）
    const blocked = confirmDiscard();
    if (blocked !== null) return blocked;
    clearErrors();

    let result = null;
    try {
      result = plainObject(store.setStatus(editingId, next));
    } catch (e) {
      console.error('状態の変更に失敗しました', String((e && e.message) || e));
      setStatusText('変更できませんでした。' + UNKNOWN_MESSAGE);
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    if (result.ok === true) {
      const kind = next === 'stopped' ? 'stopped' : 'resumed';
      setMode(null);
      // 状態行とトーストは同じ resultText の戸り値を使う（ソースが1つ / 裁定#82）
      // 名前は入力欄ではなく保存済みの項目（store.setStatus の戻り値）から取る。
      // 停止・再開は入力欄の内容を保存しないので、書き換え途中の名前を出すと事実と違う（T-021）
      const message = setStatusText(resultText(kind, result.item, itemCount()));
      showToast(message);
      refresh();
      return result;
    }

    const errors = Array.isArray(result.errors) ? result.errors : [];
    const shown = showErrors(errors);
    setStatusText(failureText('変更できませんでした。', shown.others));
    scrollToFailure(shown);
    return { ok: false, errors };
  }

  // 削除（T-016 / requirements 1-5 改訂）。元に戻せないので、必ず確認を1つ挟んでから
  // ctx.store.remove() を呼ぶ。成功したら新規モードへ戻す（消した項目はもう編集できない）
  function removeCurrent() {
    // 新規モードでは削除ボタンが出ていないが、二重の歯止めとしてここでも止める
    if (editingId === '') return null;

    if (typeof store.remove !== 'function') {
      setStatusText('削除できませんでした。保存機能を初期化できていません');
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    // 確認文の名前は、入力欄ではなく保存済みの項目から取る。書き換え途中の名前を出すと、
    // 実際に消えるものと違う名前で同意を求めてしまう（波8レビュー B1）。
    // 対象を引けないときは名前を示せないので、確認も削除もしない
    const found = findEditingItem('削除できませんでした。');
    if (found.item === null) return found.failure;
    const target = found.item;

    // 確認は js/backup.js の applyText と同じ流儀。関数でなければ削除しない（安全側 / 裁定#44）
    const confirmFn = typeof confirmScope.confirm === 'function' ? confirmScope.confirm : null;
    if (confirmFn === null) {
      console.error('削除の確認を表示できません', '確認の表示ができない環境です');
      setStatusText(CONFIRM_UNSUPPORTED);
      scrollElementIntoView(view.status);
      return { ok: false, code: 'env.confirm' };
    }

    let agreed = false;
    try {
      agreed = confirmFn.call(confirmScope, deleteConfirmText(target)) === true;
    } catch (e) {
      console.error('削除の確認に失敗しました', String((e && e.message) || e));
      setStatusText(CONFIRM_UNSUPPORTED);
      scrollElementIntoView(view.status);
      return { ok: false, code: 'env.confirm' };
    }
    // やめたときは何も消さず、画面もそのまま（状態行に文言を足さない / T-016）
    if (!agreed) return { ok: false, code: 'cancelled' };

    clearErrors();

    let result = null;
    try {
      result = plainObject(store.remove(editingId));
    } catch (e) {
      console.error('削除に失敗しました', String((e && e.message) || e));
      setStatusText('削除できませんでした。' + UNKNOWN_MESSAGE);
      scrollElementIntoView(view.status);
      return { ok: false, errors: [] };
    }

    if (result.ok === true) {
      setMode(null);
      // 状態行とトーストは同じ resultText の戻り値を使う（ソースが1つ / 裁定#82）
      // 名前は実際に消えた項目（store.remove の戻り値）から取る（B1）
      const message = setStatusText(resultText('deleted', result.item, itemCount()));
      showToast(message);
      refresh();
      return result;
    }

    const errors = Array.isArray(result.errors) ? result.errors : [];
    const shown = showErrors(errors);
    setStatusText(failureText('削除できませんでした。', shown.others));
    scrollToFailure(shown);
    return { ok: false, errors };
  }

  function cancel() {
    const mode = setMode(null);
    setStatusText('');
    return mode;
  }

  function findItem(id) {
    const key = typeof id === 'string' ? id.trim() : '';
    if (key === '') return null;
    if (typeof store.listAll !== 'function') return null;
    const list = store.listAll();
    if (!Array.isArray(list)) return null;
    const found = list.find((candidate) => plainObject(candidate).id === key);
    return found === undefined ? null : found;
  }

  // 編集中の項目を store から引き直す。既に無い・読み出せないときは、失敗を画面に出して
  // failure に戻り値を入れる（編集モードには留まる）。何も書き込む前に呼ぶ
  function findEditingItem(head) {
    let item = null;
    try {
      item = findItem(editingId);
    } catch (e) {
      console.error('編集中の項目の読み出しに失敗しました', String((e && e.message) || e));
      setStatusText(head + UNKNOWN_MESSAGE);
      scrollElementIntoView(view.status);
      return { item: null, failure: { ok: false, errors: [] } };
    }
    if (item === null) {
      const errors = [{ field: 'id', code: 'id.notFound' }];
      clearErrors();
      const shown = showErrors(errors);
      setStatusText(failureText(head, shown.others));
      scrollToFailure(shown);
      return { item: null, failure: { ok: false, errors } };
    }
    return { item, failure: null };
  }

  function loadForEdit(id) {
    // 新規の入力途中（E2）でも、同じ項目の開き直し（E3）でも、書きかけがあれば先に聞く（T-023）
    if (confirmDiscard() !== null) return null;

    const item = findItem(id);
    if (item === null) {
      setMode(null);
      setStatusText(messageFor({ code: 'id.notFound' }));
      // 見つからなかったときも動く。文言が出るのはこのフォームの状態行で、
      // フォームは一覧の下にあるため、動かないと読まれない（裁定#100）
      scrollElementIntoView(view.wrapper);
      return null;
    }
    setMode(item);
    // 前の操作の通知が残っていると、画面上端の帯とキャンセルに重なる（T-021）
    dismissToast();
    setStatusText('');
    // 編集モードに入ったことが分かるように、フォームの上端（編集中の帯）へ画面を動かす。
    // フォームは画面より長く、中央に合わせると帯が画面の上へ出てしまう（T-020）。
    // 入力欄に focus は呼ばない（キーボードで表示領域が半分になる。実機で確かめられない挙動に頼らない）
    scrollElementIntoView(view.wrapper, 'start');
    return item;
  }

  // JSONの読み込みで全件が置き換わったら、編集を終える（T-021 / PO承認）。編集中の入力は
  // 置き換わる前の項目のもので、保存すると読み込んだ内容を上書きするか、消えた項目を復活させる。
  // 新規モードの入力は読み込んだ内容と無関係なので触らない
  function onImported() {
    if (editingId === '') return;
    cancel();
  }

  const onEdit = (event) => loadForEdit(plainObject(plainObject(event).detail).id);

  function addListener(target, type, handler) {
    if (target !== null && target !== undefined && typeof target.addEventListener === 'function') {
      target.addEventListener(type, handler);
    }
  }

  addListener(doc, 'subscan:edit', onEdit);
  addListener(doc, 'subscan:imported', onImported);
  addListener(view.buttons.save, 'click', () => save());
  addListener(view.buttons.cancel, 'click', () => cancel());
  addListener(view.buttons.stop, 'click', () => changeStatus('stopped'));
  addListener(view.buttons.resume, 'click', () => changeStatus('active'));
  addListener(view.buttons.delete, 'click', () => removeCurrent());
  addListener(fieldInput('isTrial'), 'change', () => applyVisibility());

  setMode(null);

  return {
    root,
    view,
    readValues,
    writeValues,
    applyVisibility,
    setMode,
    loadForEdit,
    save,
    cancel,
    stop: () => changeStatus('stopped'),
    resume: () => changeStatus('active'),
    remove: () => removeCurrent(),
    onEdit,
    mode: () => (editingId === '' ? 'new' : 'edit'),
  };
}
