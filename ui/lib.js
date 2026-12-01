// 共通の小道具: DOM組み立て・API・通知・確認ダイアログ・アイコン・表示用の定数

export function h(tag, attrs = {}, ...children) {
  const svg = tag === 'svg' || tag === 'path' || tag === 'rect' || tag === 'line' || tag === 'g' || tag === 'text' || tag === 'circle' || tag === 'polyline';
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.setAttribute('class', v);
    else if (k === 'value' && !svg) el.value = v;
    else if (k === 'checked' && !svg) el.checked = !!v;
    else if (k === 'html') el.innerHTML = v; // アイコンSVG（固定文字列）専用
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    // 本文のないDELETE等でも付ける（サーバーは GET/HEAD 以外に application/json を要求する）
    headers: method === 'GET' || method === 'HEAD' ? {} : { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `エラー (${res.status})`);
  return data;
}

// ---- アイコン（16px・線画） ----
const P = {
  play: '<path d="M5 3.5v9l7.5-4.5z" fill="currentColor" stroke="none"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>',
  gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2"/>',
  list: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.8" cy="4" r=".7" fill="currentColor"/><circle cx="2.8" cy="8" r=".7" fill="currentColor"/><circle cx="2.8" cy="12" r=".7" fill="currentColor"/>',
  home: '<path d="M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5"/>',
  external: '<path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3.5h-9v-9H6"/>',
  download: '<path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11"/>',
  upload: '<path d="M8 10.5v-8M4.5 6 8 2.5 11.5 6M2.5 13.5h11"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  alert: '<path d="M8 2.5 14 13H2z"/><path d="M8 6.5v3M8 11.2v.1"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  desktop: '<rect x="2" y="3" width="12" height="8" rx="1"/><path d="M6 13.5h4M8 11v2.5"/>',
  phone: '<rect x="4.5" y="1.8" width="7" height="12.4" rx="1.5"/><path d="M7.3 12h1.4"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
  key: '<circle cx="5.5" cy="10.5" r="2.5"/><path d="m7.3 8.7 5.2-5.2M10.5 5.5l1.5 1.5"/>',
  shield: '<path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z"/>',
  diff: '<path d="M5 2.5v7M2 6h6M8.5 11h5"/>',
  doc: '<path d="M4 2h5.5L12 4.5V14H4z"/><path d="M6 7.5h4M6 10h4"/>',
  terminal: '<rect x="2" y="3" width="12" height="10" rx="1"/><path d="m4.5 6 2 2-2 2M8 10.5h3"/>',
  chevron: '<path d="m6 4 4 4-4 4"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="m10 10 3.5 3.5"/>',
  undo: '<path d="M5 4 2.5 6.5 5 9"/><path d="M2.5 6.5H10a3.5 3.5 0 0 1 0 7H6"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>',
  spark: '<path d="M8 2v3M8 11v3M2 8h3M11 8h3M3.8 3.8l2 2M10.2 10.2l2 2M3.8 12.2l2-2M10.2 5.8l2-2"/>',
};
export function icon(name, cls = '') {
  return h('span', { class: `icon ${cls}`, 'aria-hidden': 'true', html:
    `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>` });
}

// ---- 通知 ----
export function toast(msg, kind = 'info') {
  const el = h('div', { class: `toast ${kind}` }, icon(kind === 'error' ? 'alert' : 'check'), h('span', {}, msg));
  document.getElementById('toast').append(el);
  setTimeout(() => el.classList.add('out'), kind === 'error' ? 6500 : 2800);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3300);
}

// ---- 確認ダイアログ（ネイティブの confirm の代わり） ----
export function confirmDialog({ title, body, ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'dialog' },
      h('h3', {}, title),
      body ? h('p', {}, body) : null,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn', value: 'cancel', onclick: () => dlg.close('cancel') }, 'キャンセル'),
        h('button', { class: `btn ${danger ? 'danger-solid' : 'primary'}`, onclick: () => dlg.close('ok') }, ok)));
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok'); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** 名前などを1つ入れてもらうダイアログ。キャンセルなら null */
export function promptDialog({ title, body, label, value = '', ok = 'OK', placeholder = '' }) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'text', value, placeholder, required: true });
    const form = h('form', { method: 'dialog' },
      h('h3', {}, title),
      body ? h('p', {}, body) : null,
      field(label, input),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => dlg.close('cancel') }, 'キャンセル'),
        h('button', { class: 'btn primary', value: 'ok' }, ok)));
    const dlg = h('dialog', { class: 'dialog' }, form);
    form.addEventListener('submit', (e) => { if (!input.value.trim()) { e.preventDefault(); setFieldError(input, '入れてください'); input.focus(); } });
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok' ? input.value.trim() : null); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
    input.select();
  });
}

// ---- 表示用 ----
export const DEVICE = { pc: 'PC', iphone: 'iPhone', android: 'Android' };
export const DEVICE_ICON = { pc: 'desktop', iphone: 'phone', android: 'phone' };
export const devOf = (r) => (r && r.device) || 'pc';
export const RUN_STATUS = { running: '実行中', done: '完了', error: 'エラー', cancelled: '中止' };
export const PHASES = [['starting', 'ブラウザ起動'], ['snapshot', '読み込み・撮影'], ['clicking', 'クリックと記録'], ['report', 'レポート作成']];

export const fmtDate = (s, withYear = false) => (s ? new Date(s).toLocaleString('ja-JP', {
  ...(withYear ? { year: 'numeric' } : {}), month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '');
export const fmtSec = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)}分${String(Math.round(sec % 60)).padStart(2, '0')}秒` : `${Math.round(sec)}秒`);
export const fmtDur = (a, b) => (a && b ? fmtSec((new Date(b) - new Date(a)) / 1000) : '');
export function fmtAgo(s) {
  if (!s) return '';
  const d = (Date.now() - new Date(s)) / 1000;
  if (d < 60) return 'たった今';
  if (d < 3600) return `${Math.floor(d / 60)}分前`;
  if (d < 86400) return `${Math.floor(d / 3600)}時間前`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}日前`;
  return fmtDate(s, true);
}

/** 判定結果（NG/要確認/OK）。色だけに頼らずアイコンと文字を必ず添える */
const RESULT = { ng: ['NG', 'x'], warn: ['要確認', 'alert'], ok: ['OK', 'check'] };
export function resultChip(kind, n) {
  return h('span', { class: `chip st-${kind}` }, icon(RESULT[kind][1]), RESULT[kind][0], n !== undefined ? h('b', {}, n) : null);
}
export function summaryChips(s) {
  if (!s) return h('span', { class: 'muted' }, '—');
  return h('span', { class: 'chips' }, resultChip('ng', s.ng), resultChip('warn', s.warn), resultChip('ok', s.ok));
}
export function runStatusChip(st) {
  const ic = { running: 'refresh', done: 'check', error: 'alert', cancelled: 'stop' }[st];
  return h('span', { class: `chip rs-${st}` }, icon(ic, st === 'running' ? 'spin' : ''), RUN_STATUS[st]);
}
export function tag(text, ic) { return h('span', { class: 'tag' }, ic ? icon(ic) : null, text); }

/** 入力欄つきのラベル */
export function field(label, input, hint, extra = {}) {
  return h('label', { class: `field ${extra.class || ''}` },
    h('span', { class: 'field-label' }, label, extra.badge ? h('span', { class: 'field-badge' }, extra.badge) : null),
    input,
    hint ? h('small', { class: 'field-hint' }, hint) : null,
    h('small', { class: 'field-error' }));
}
export function setFieldError(input, msg) {
  const f = input.closest('.field');
  if (!f) return;
  f.classList.toggle('invalid', !!msg);
  f.querySelector('.field-error').textContent = msg || '';
}

/** ページ単位の後片付け（タイマー・キー操作）を登録する */
const cleanups = new Set();
export function onLeave(fn) { cleanups.add(fn); }
export function runCleanups() { for (const fn of cleanups) { try { fn(); } catch { /* 無視 */ } } cleanups.clear(); }
export function every(ms, fn) { const t = setInterval(fn, ms); onLeave(() => clearInterval(t)); return t; }

// ---- 未保存の変更があるときの離脱確認 ----
let dirtyCheck = null;
export function setDirtyCheck(fn) { dirtyCheck = fn; onLeave(() => { if (dirtyCheck === fn) dirtyCheck = null; }); }
export const isDirty = () => !!(dirtyCheck && dirtyCheck());

// ---- 共有の状態（サイドバーと各ページで使う） ----
// projects = 監査の設定（1URLずつ）、groups = それをまとめるプロジェクト
export const state = { projects: [], groups: [], runs: [], queued: [], maxParallel: 3, crawling: null, listeners: new Set() };
// 監査は同時に複数走る（上限を超えた分は順番待ち）
export const runOf = (projectId) => state.runs.find((r) => r.projectId === projectId) || null;
export const isQueued = (projectId) => state.queued.some((q) => q.projectId === projectId);
export const isBusy = (projectId) => !!runOf(projectId) || isQueued(projectId);
/** 実行中・順番待ちの監査と巡回を取り直す */
export async function fetchStatus() {
  const s = await api('GET', '/api/status');
  state.runs = s.runs || (s.running ? [s.running] : []);
  state.queued = s.queued || [];
  state.maxParallel = s.maxParallel || state.maxParallel;
  state.crawling = s.crawling;
  state.canRestart = !!s.canRestart;
  return s;
}
export async function refreshProjects() {
  try { [state.projects, state.groups] = await Promise.all([api('GET', '/api/projects'), api('GET', '/api/groups')]); } catch { /* 無視 */ }
  for (const fn of state.listeners) fn();
  return state.projects;
}
export function onStateChange(fn) { state.listeners.add(fn); onLeave(() => state.listeners.delete(fn)); }

// ---- 監査の設定の状態・プロジェクト ----
/** 最後に完了した実行（実行中でも、前の結果で数える） */
export const lastDone = (p) => [...(p.recentRuns || [])].reverse().find((r) => r.status === 'done' && r.summary);
/** ng / warn / ok / none（未実行） */
export function statusOf(p) { const r = lastDone(p); return !r ? 'none' : r.summary.ng ? 'ng' : r.summary.warn ? 'warn' : 'ok'; }
export const STATUS_ORDER = { ng: 0, warn: 1, none: 2, ok: 3 };
/** 監査の設定が属するプロジェクト（無い・消えた＝未分類で null） */
export const groupOf = (p) => (p && p.groupId && state.groups.find((g) => g.id === p.groupId)) || null;
/** プロジェクトに入っている監査の設定。gid が null なら未分類 */
export const projectsIn = (gid) => state.projects.filter((p) => (groupOf(p)?.id || null) === gid);
