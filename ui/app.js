// 管理画面の入口: 全体の枠（サイドバー・実行中バナー）とページ切り替え
import { h, icon, api, state, refreshProjects, runCleanups, isDirty, confirmDialog, toast, devOf, DEVICE, PHASES } from './lib.js';
import { homePage } from './pages/home.js';
import { projectPage } from './pages/project.js';
import { runPage } from './pages/run.js';
import { crawlListPage, crawlPage } from './pages/crawl.js';

const $app = document.getElementById('app');
const $side = document.getElementById('sidebar');
const $banner = document.getElementById('running-banner');

// ---------- サイドバー ----------
function renderSidebar() {
  const hash = location.hash || '#/';
  const m = hash.match(/^#\/p\/([a-f0-9]+)/);
  const activeId = m ? m[1] : (state.currentProjectId || null);
  const link = (href, ic, label, active, extra) => h('a', { href, class: `side-link ${active ? 'active' : ''}` }, ic, h('span', { class: 'name' }, label), extra);
  $side.replaceChildren(
    h('a', { href: '#/', class: 'side-brand' }, h('span', { class: 'logo' }, icon('spark')), 'GA Click Audit'),
    h('div', { class: 'side-section' },
      link('#/', icon('home'), 'ホーム', hash === '#/' || hash === '#' || hash === ''),
      link('#/crawl', state.crawling ? icon('refresh', 'spin') : icon('search'), 'サイトを巡回', hash.startsWith('#/crawl'))),
    h('div', { class: 'side-section' },
      h('div', { class: 'side-label' }, '監査の設定'),
      state.projects.length ? state.projects.map((p) => {
        const running = state.running && state.running.projectId === p.id;
        const lr = [...(p.recentRuns || [])].reverse().find((r) => r.status === 'done' && r.summary);
        const dot = running ? icon('refresh', 'spin') : h('span', { class: `dot ${lr && lr.summary ? (lr.summary.ng ? 'ng' : lr.summary.warn ? 'warn' : 'ok') : ''}`, title: lr && lr.summary ? `NG ${lr.summary.ng} / 要確認 ${lr.summary.warn} / OK ${lr.summary.ok}` : '未実行' });
        return link(`#/p/${p.id}`, dot, p.name, p.id === activeId);
      }) : h('div', { class: 'side-label' }, 'まだありません')),
    h('div', { class: 'side-foot' }, h('a', { href: '#/new', class: 'btn primary' }, icon('plus'), '新しい設定')));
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
  const r = state.running;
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

let lastRunningId = null;
async function pollStatus() {
  try {
    const s = await api('GET', '/api/status');
    const was = lastRunningId;
    state.running = s.running;
    state.crawling = s.crawling;
    lastRunningId = s.running ? s.running.id : null;
    if (was !== lastRunningId && lastRunningId) await refreshProjects(); // 実行が始まったら各画面を描き直す
    if (was && !lastRunningId) {
      // 実行が終わったら一覧（サイドバーの状態）を更新
      await refreshProjects();
      const meta = await api('GET', `/api/runs/${was}`).catch(() => null);
      if (meta) toast(`${meta.projectName}: ${meta.status === 'done' ? `完了（NG ${meta.summary.ng} / 要確認 ${meta.summary.warn} / OK ${meta.summary.ok}）` : meta.status === 'error' ? 'エラーで終了しました' : '中止しました'}`, meta.status === 'error' ? 'error' : 'info');
    }
  } catch { /* サーバー停止中など */ }
  renderSidebar();
  renderBanner();
}
setInterval(pollStatus, 2000);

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
  state.currentProjectId = null;
  $app.replaceChildren(h('div', { class: 'skeleton' }));
  try {
    if (!parts.length) await homePage($app);
    else if (parts[0] === 'new') await projectPage($app, null, 'settings');
    else if (parts[0] === 'p') { state.currentProjectId = parts[1]; await projectPage($app, parts[1], parts[2] || 'overview'); }
    else if (parts[0] === 'run') await runPage($app, parts[1], parts[2] || 'report');
    else if (parts[0] === 'crawl' && (!parts[1] || parts[1] === 'from')) await crawlListPage($app, parts[2]);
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
