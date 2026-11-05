// ページ間で使う部品
import { h, icon, api, toast, tag, DEVICE, DEVICE_ICON, refreshProjects, state } from '../lib.js';

export async function startRun(projectId, opts = {}) {
  try {
    await api('POST', `/api/projects/${projectId}/runs`, opts);
    toast('監査を開始しました');
    state.running = { projectId };
    await refreshProjects();
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

export function projectTags(p) {
  const dev = p.config.device || 'pc';
  return h('div', { class: 'tags' },
    tag(DEVICE[dev], DEVICE_ICON[dev]),
    p.config.auth && p.config.auth.basic ? tag('Basic認証', 'lock') : null,
    p.session ? tag('ログイン保存済み', 'key') : (p.config.login && p.config.login.checkSelector ? tag('ログイン未保存', 'key') : null),
    tag(p.whitelistEnabled ? 'ホワイトリスト照合' : '観測のみ', p.whitelistEnabled ? 'shield' : 'list'),
    p.config.network && p.config.network.allowHosts && p.config.network.allowHosts.length ? tag('通信制限あり', 'shield') : null);
}

export function crumbs(...items) {
  const out = [];
  items.forEach((it, i) => {
    if (i) out.push(icon('chevron'));
    out.push(it.href ? h('a', { href: it.href }, it.label) : h('span', {}, it.label));
  });
  return h('nav', { class: 'crumbs', 'aria-label': '現在地' }, h('a', { href: '#/' }, icon('home')), icon('chevron'), out);
}

/** 端末を選べる実行ボタン */
export function runButton(p, { size = 'lg', disabled = false, onStarted } = {}) {
  const def = p.config.device || 'pc';
  const sel = h('select', { 'aria-label': '端末', title: '端末（この実行だけ切り替え）' },
    Object.entries(DEVICE).map(([v, l]) => h('option', { value: v, selected: v === def ? 'selected' : null }, l)));
  const btn = h('button', { class: `btn primary ${size}`, disabled }, icon('play'), '監査を実行');
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    btn.disabled = true;
    const ok = await startRun(p.id, { device: sel.value });
    if (ok && onStarted) onStarted(); else btn.disabled = false;
  });
  sel.addEventListener('click', (e) => e.stopPropagation());
  return h('div', { class: 'btn-group' }, btn, sel);
}
