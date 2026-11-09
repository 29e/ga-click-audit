// 設定ごとのページ: 見出し・タブ
import { h, icon, api, state, refreshProjects, groupOf } from '../lib.js';
import { crumbs, projectTags, runButton } from './common.js';
import { overviewTab } from './overview.js';
import { settingsTab } from './settings.js';
import { whitelistTab } from './whitelist.js';

export async function projectPage(root, id, tab, newInGroupId) {
  const p = id ? await api('GET', `/api/projects/${id}`) : null;
  if (!state.groups.length) await refreshProjects();
  // パンくずは ホーム ＞ プロジェクト ＞ 設定
  const g = p ? groupOf(p) : (newInGroupId && state.groups.find((x) => x.id === newInGroupId)) || null;
  const groupCrumb = p || g ? (g ? { label: g.name, href: `#/g/${g.id}` } : { label: '未分類', href: '#/g/none' }) : null;
  const trail = (label) => crumbs(...[groupCrumb, { label }].filter(Boolean));
  const tabs = [['overview', '実行と結果', 'play'], ['settings', '設定', 'gear'], ['whitelist', 'ホワイトリスト', 'shield']];
  const running = p && state.running && state.running.projectId === p.id;
  const head = p
    ? [trail(p.name),
      h('div', { class: 'page-head' },
        h('div', { style: 'min-width:0' },
          h('h1', {}, p.name),
          h('div', { class: 'sub' }, h('a', { href: p.config.url, target: '_blank', rel: 'noopener' }, p.config.url, ' ', icon('external'))),
          projectTags(p)),
        h('div', { class: 'head-actions' },
          h('a', { class: 'btn', href: `#/crawl/from/${p.id}`, title: 'このサイトを巡回して、監査の設定が無いページの種類を洗い出す' }, icon('search'), 'このサイトを巡回'),
          tab !== 'overview' ? runButton(p, { disabled: !!state.running, onStarted: () => { location.hash = `#/p/${p.id}`; } }) : null)),
      h('nav', { class: 'tabs' }, tabs.map(([k, l, ic]) => h('a', { href: `#/p/${p.id}/${k}`, class: tab === k ? 'on' : '' }, icon(ic), l)))]
    : [trail('URLを追加'), h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'URLを追加'), h('div', { class: 'sub' }, `${g ? `「${g.name}」に` : ''}監査するページを登録します。作成したあとで、ログイン状態の保存やホワイトリストの設定ができます`)))];
  const body = h('div');
  root.replaceChildren(...head, body);
  if (!p || tab === 'settings') return settingsTab(body, p, { groupId: g ? g.id : null });
  if (tab === 'whitelist') return whitelistTab(body, p);
  return overviewTab(body, p, running);
}
