// T-001: 初期化規約と例外の隔離のみ。業務ロジックは一切置かない（以降のチケットは本ファイルを触らない）
import { createStore } from './store.js';
import * as installGuide from './install-guide.js';
import * as backup from './backup.js';
import * as totals from './totals.js';
import * as uiList from './ui-list.js';
import * as uiForm from './ui-form.js';
import * as ics from './ics.js';

// 呼び出し順はこの配列の順。name は失敗表示に出すのでファイル名に合わせる
const MODULES = [
  { name: 'install-guide', init: installGuide.init },
  { name: 'backup', init: backup.init },
  { name: 'totals', init: totals.init },
  { name: 'ui-list', init: uiList.init },
  { name: 'ui-form', init: uiForm.init },
  { name: 'ics', init: ics.init },
];

// 1モジュールの失敗が他を止めないようにする。DOMには触らない（素のオブジェクトで検証できるようにするため）
export function initAll(modules, ctx) {
  const failures = [];
  for (const mod of modules) {
    try {
      mod.init(ctx);
    } catch (err) {
      failures.push({ name: mod.name, message: String((err && err.message) || err) });
    }
  }
  return { failures };
}

// 失敗が沈黙しないようにPOへ見せる1行。失敗が無ければ空文字
export function failureText(failures) {
  if (failures.length === 0) return '';
  const names = failures.map((failure) => failure.name).join(', ');
  return `初期化に失敗した機能があります: ${names}（この機能は使えません）`;
}

// --- Service Worker の登録（条件18 / 裁定#85。裁定#44 の同じ節の中の抜けを塞ぐ） ---
// 登録が失敗するとオフライン起動とキャッシュの更新が丸ごと効かなくなる。
// 画面に出すのは案内とエラーの message まで。スタックは console のみ・外部送信はしない（裁定#44）

function bootErrorsElement() {
  return globalThis.document ? document.getElementById('boot-errors') : null;
}

// #boot-errors に1行書き足す。initAll の失敗表示（failureText）を消さずに追記する（条件18）
export function appendBootError(line, el = bootErrorsElement()) {
  if (!el || !line) return '';
  const existing = typeof el.textContent === 'string' ? el.textContent : '';
  el.textContent = existing.length > 0 ? `${existing}\n${line}` : line;
  return el.textContent;
}

// 画面に出す1行。message の取り出し方は initAll とそろえる
export function swFailureText(err) {
  const message = String((err && err.message) || err || '');
  const head = 'オフラインでの起動と更新の受け取りができない可能性があります';
  return message
    ? `${head}（Service Worker の登録に失敗: ${message}）`
    : `${head}（Service Worker の登録に失敗）`;
}

// DOM に触らない（表示は showError 経由）ので、偽 navigator を渡して node:test から検証できる（裁定#46）。
// 返り値は決着を待つための Promise、または何もしなかったときの null
export function registerServiceWorker(
  nav = globalThis.navigator,
  showError = appendBootError,
  logger = console,
) {
  const container = nav && nav.serviceWorker;
  // serviceWorker が無い環境では何もしない（起動は止めない）
  if (!container || typeof container.register !== 'function') return null;

  const report = (err) => {
    logger.error('Service Worker の登録に失敗しました', err);
    showError(swFailureText(err));
  };

  try {
    const registering = container.register('./sw.js');
    if (registering && typeof registering.then === 'function') {
      return registering.catch(report);
    }
    return null;
  } catch (err) {
    report(err);
    return null;
  }
}

function refresh() {
  document.dispatchEvent(new CustomEvent('subscan:changed'));
}

function boot() {
  const store = createStore();

  const els = {
    bootErrors: document.getElementById('boot-errors'),
    installGate: document.getElementById('install-gate'),
    backupBanner: document.getElementById('backup-banner'),
    totals: document.getElementById('totals'),
    alerts: document.getElementById('alerts'),
    list: document.getElementById('list'),
    form: document.getElementById('form'),
    toolsBackup: document.getElementById('tools-backup'),
    toolsIcs: document.getElementById('tools-ics'),
  };

  const ctx = { store, els, refresh };

  const { failures } = initAll(MODULES, ctx);

  // 画面にはモジュール名と message まで。外部へは一切送らない
  els.bootErrors.textContent = failureText(failures);
  for (const failure of failures) {
    console.error(`init に失敗しました: ${failure.name}`, failure.message);
  }

  // Service Worker の登録失敗も沈黙させない（条件18）。既定引数のまま boot から呼ぶ
  registerServiceWorker();
}

// `?.` は Node から initAll / failureText を import して検証するためのガード（受け入れ条件14）
globalThis.document?.addEventListener('DOMContentLoaded', boot);
