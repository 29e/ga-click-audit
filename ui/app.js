// 管理画面の入口: 全体の枠（サイドバー・実行中バナー）とページ切り替え
import { h, icon, api, state, refreshProjects, runCleanups, isDirty, confirmDialog, toast, devOf, DEVICE, PHASES, statusOf, projectsIn, groupOf, runOf, fetchStatus } from './lib.js';
import { homePage } from './pages/home.js';
import { projectPage } from './pages/project.js';
import { runPage } from './pages/run.js';
import { crawlListPage, crawlPage } from './pages/crawl.js';
import { groupPage, newGroup } from './pages/group.js';

const $app = document.getElementById('app');
const $side = document.getElementById('sidebar');
const $banner = document.getElementById('running-banner');

// ---------- サイドバー ----------
// 監査の設定（URL）は多くなるので、サイドバーにはそれをまとめるプロジェクトだけを出す
function renderSidebar() {
  const hash = location.hash || '#/';
  const gm = hash.match(/^#\/g\/([a-f0-9]+|none)/);
  const pm = hash.match(/^#\/p\/([a-f0-9]+)/);
  const pid = pm ? pm[1] : state.currentProjectId;
  // 今見ているプロジェクト（設定・実行結果のページでは、その設定が入っているプロジェクト）
  const activeGroup = gm ? gm[1] : pid ? (groupOf(state.projects.find((p) => p.id === pid))?.id || 'none') : null;
  const link = (href, ic, label, active, extra) => h('a', { href, class: `side-link ${active ? 'active' : ''}` }, ic, h('span', { class: 'name' }, label), extra);
  const groupLink = (gid, name) => {
    const ps = projectsIn(gid);
    const running = ps.some((p) => runOf(p.id));
    const st = ps.map(statusOf);
    const worst = ['ng', 'warn', 'ok'].find((k) => st.includes(k)) || '';
    const n = (k) => st.filter((x) => x === k).length;
    const dot = running ? icon('refresh', 'spin') : h('span', { class: `dot ${worst}`, title: ps.length ? `NG ${n('ng')} / 要確認 ${n('warn')} / OK ${n('ok')} / 未実行 ${n('none')}（URLの数）` : 'URLがありません' });
    return link(`#/g/${gid || 'none'}`, dot, name, activeGroup === (gid || 'none'), h('span', { class: 'count' }, ps.length));
  };
  const loose = projectsIn(null).length;
  $side.replaceChildren(
    h('a', { href: '#/', class: 'side-brand' }, h('span', { class: 'logo' }, icon('spark')), 'GA Click Audit'),
    h('div', { class: 'side-section' },
      link('#/', icon('home'), 'ホーム', hash === '#/' || hash === '#' || hash === ''),
      link('#/crawl', state.crawling ? icon('refresh', 'spin') : icon('search'), 'サイトを巡回', hash.startsWith('#/crawl'))),
    h('div', { class: 'side-section' },
      h('div', { class: 'side-label' }, 'プロジェクト'),
      state.groups.map((g) => groupLink(g.id, g.name)),
      loose ? groupLink(null, '未分類') : null,
      !state.groups.length && !loose ? h('div', { class: 'side-label' }, 'まだありません') : null),
    h('div', { class: 'side-foot' },
      h('button', { class: 'btn primary', onclick: newGroup }, icon('plus'), '新しいプロジェクト'),
      state.canRestart ? h('button', { class: 'btn ghost sm side-restart', onclick: restartServer, disabled: restarting,
        title: '更新（git pull など）のあとに、新しい版で動かし直します' }, icon('refresh', restarting ? 'spin' : ''), restarting ? '再起動しています…' : '管理画面を再起動') : null));
}

// ---------- 再起動（更新のあとに新しい版で動かし直す） ----------
let restarting = false;
async function restartServer() {
  if (restarting) return;
  if (isDirty() && !(await confirmDialog({ title: '保存していない変更があります', body: '再起動すると、この画面の変更は失われます。', ok: '破棄して再起動', danger: true }))) return;
  const ok = await confirmDialog({
    title: '管理画面を再起動しますか？',
    body: '更新（git pull など）のあとに、新しい版で動かし直します。設定や結果は消えません。監査・巡回の実行中や順番待ちがあるあいだは再起動できません。',
    ok: '再起動',
  });
  if (!ok) return;
  try { await api('POST', '/api/restart', {}); } catch (e) { toast(e.message, 'error'); return; }
  restarting = true;
  renderSidebar();
  // 落ちたのを確かめてから、上がるのを待って読み込み直す（起動処理が同じポートで起動し直す）
  const alive = () => fetch('/api/status', { cache: 'no-store' }).then((r) => r.ok, () => false);
  const until = async (want, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await alive() === want) return true; await new Promise((r) => setTimeout(r, 500)); } return false; };
  await until(false, 10_000);
  if (await until(true, 60_000)) { location.reload(); return; }
  restarting = false;
  renderSidebar();
  toast('再起動に時間がかかっています。ターミナル（起動したときの画面）にエラーが出ていないか確認してください', 'error');
}

// ---------- 実行中バナー（どのページにいても見える） ----------
function renderBanner() {
  const c = state.crawling;
  if (c && !location.hash.startsWith(`#/crawl/${c.id}`)) {
    const pr = c.progress || { done: 0, total: 0, discovered: 0 };
    $banner.replaceChildren(h('div', { class: 'banner' },
      icon('refresh', 'spin'),
      h('span', {}, h('b', {}, c.url), ` を巡回中 ・ ${pr.done}/${pr.total} ページ ・ 見つけたURL ${pr.discovered}件`),
      h('div', { class: 'bar' }, h('div', { style: `width:${pr.total ? Math.round((pr.done / pr.total) * 100) : 5}%` })),
      h('a', { href: `#/crawl/${c.id}` }, '進み具合を見る')));
    return;
  }
  const rs = state.runs, qs = state.queued;
  if (rs.length + qs.length > 1) {
    // 複数を同時に実行中・順番待ちあり
    const pcts = rs.map((r) => { const p = r.progress || {}; return p.phase === 'clicking' && p.total ? p.done / p.total : 0.05; });
    const avg = pcts.length ? Math.round((pcts.reduce((a, b) => a + b, 0) / pcts.length) * 100) : 5;
    $banner.replaceChildren(h('div', { class: 'banner' },
      icon('refresh', 'spin'),
      h('span', {}, h('b', {}, `${rs.length}件`), 'を同時に監査中', qs.length ? ` ・ 順番待ち ${qs.length}件` : '', ' ・ ',
        rs.map((r, i) => [i ? '、' : '', h('a', { href: `#/p/${r.projectId}` }, r.projectName)])),
      h('div', { class: 'bar' }, h('div', { style: `width:${avg}%` }))));
    return;
  }
  const r = rs[0];
  const onThatPage = r && (location.hash.startsWith(`#/p/${r.projectId}`) && !location.hash.includes('/settings') && !location.hash.includes('/whitelist'));
  if (!r || onThatPage) { $banner.replaceChildren(); return; }
  const pr = r.progress || { phase: 'starting', done: 0, total: 0 };
  const pct = pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
  const phase = (PHASES.find(([k]) => k === pr.phase) || [, '準備中'])[1];
  $banner.replaceChildren(h('div', { class: 'banner' },
    icon('refresh', 'spin'),
    h('span', {}, h('b', {}, r.projectName), `（${DEVICE[devOf(r)]}）を監査中 ・ ${phase}${pr.total ? ` ${pr.done}/${pr.total}` : ''}`),
    h('div', { class: 'bar' }, h('div', { style: `width:${pr.phase === 'clicking' ? pct : 5}%` })),
    h('a', { href: `#/p/${r.projectId}` }, '進み具合を見る')));
}

let lastRunIds = new Set();
async function pollStatus() {
  try {
    await fetchStatus();
    const was = lastRunIds;
    lastRunIds = new Set(state.runs.map((r) => r.id));
    const started = [...lastRunIds].some((id) => !was.has(id));
    const ended = [...was].filter((id) => !lastRunIds.has(id));
    // 実行が始まった・終わったら一覧（サイドバーの状態・各画面）を描き直す
    if (started || ended.length) await refreshProjects();
    for (const id of ended) {
      const meta = await api('GET', `/api/runs/${id}`).catch(() => null);
      if (meta) toast(`${meta.projectName}: ${meta.status === 'done' ? `完了（NG ${meta.summary.ng} / 要確認 ${meta.summary.warn} / OK ${meta.summary.ok}）` : meta.status === 'error' ? 'エラーで終了しました' : '中止しました'}`, meta.status === 'error' ? 'error' : 'info');
    }
  } catch { /* サーバー停止中など */ }
  renderSidebar();
  renderBanner();
}
setInterval(pollStatus, 2000);
// 設定を移した・作ったなど、一覧を取り直したらすぐサイドバーの件数も直す（ページを離れても外さない）
state.listeners.add(renderSidebar);

// ---------- ページ切り替え ----------
let currentHash = location.hash;
let ignoreNext = false;
async function route() {
  if (ignoreNext) { ignoreNext = false; return; }
  if (isDirty()) {
    const ok = await confirmDialog({ title: '保存していない変更があります', body: 'このまま移動すると、変更は失われます。', ok: '破棄して移動', danger: true });
    if (!ok) { ignoreNext = true; location.hash = currentHash; return; }
  }
  currentHash = location.hash;
  runCleanups();
  window.scrollTo(0, 0);
  $side.classList.remove('open');
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  state.currentProjectId = null; // 実行結果のページは、読み込んだあとで設定のIDを入れる（サイドバーの現在地用）
  $app.replaceChildren(h('div', { class: 'skeleton' }));
  try {
    if (!parts.length) await homePage($app);
    else if (parts[0] === 'new') await projectPage($app, null, 'settings');
    else if (parts[0] === 'g' && parts[2] === 'new') await projectPage($app, null, 'settings', parts[1]);
    else if (parts[0] === 'g') await groupPage($app, parts[1] === 'none' ? null : parts[1]);
    else if (parts[0] === 'p') { state.currentProjectId = parts[1]; await projectPage($app, parts[1], parts[2] || 'overview'); }
    else if (parts[0] === 'run') await runPage($app, parts[1], parts[2] || 'report');
    else if (parts[0] === 'crawl' && (!parts[1] || parts[1] === 'from')) await crawlListPage($app, { projectId: parts[2] });
    else if (parts[0] === 'crawl' && parts[1] === 'group') await crawlListPage($app, { groupId: parts[2] });
    else if (parts[0] === 'crawl') await crawlPage($app, parts[1]);
    else $app.replaceChildren(notFound());
  } catch (e) {
    $app.replaceChildren(h('div', { class: 'error-box' }, icon('alert'), h('div', {}, e.message, h('div', {}, h('a', { href: '#/' }, 'ホームに戻る')))));
  }
  renderSidebar();
  renderBanner();
  document.title = `${document.querySelector('#app h1')?.textContent || 'ホーム'} - GA Click Audit`;
}
const notFound = () => h('div', { class: 'empty-state' }, h('p', {}, 'ページが見つかりません'), h('a', { class: 'btn', href: '#/' }, icon('home'), 'ホームへ'));

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });
document.getElementById('menu-btn').addEventListener('click', () => $side.classList.toggle('open'));

await refreshProjects();
await pollStatus();
route();
