// ホーム: プロジェクトごとの最新結果（URLが多くても見渡せるよう、URLごとではなくプロジェクトごとに出す）
import { h, icon, api, state, refreshProjects, fmtAgo, onStateChange, toast, statusOf, STATUS_ORDER, projectsIn } from '../lib.js';
import { newGroup } from './group.js';

export async function homePage(root) {
  await refreshProjects();
  const view = h('div');
  root.replaceChildren(view);

  const render = () => {
    const ps = state.projects;
    const count = (list, k) => list.filter((p) => statusOf(p) === k).length;
    const head = h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'ホーム'), h('div', { class: 'sub' }, 'プロジェクトごとの、最新の監査結果です')),
      h('div', { class: 'head-actions' },
        h('button', { class: 'btn', onclick: addDemo }, icon('spark'), 'デモを追加'),
        h('button', { class: 'btn primary', onclick: newGroup }, icon('plus'), '新しいプロジェクト')));
    if (!ps.length && !state.groups.length) { view.replaceChildren(head, welcome()); return; }
    const tile = (k, label, ic, n, note) => h('div', { class: `stat ${k}` }, h('div', { class: 'label' }, icon(ic), label), h('div', { class: 'value' }, n), h('div', { class: 'delta' }, note));
    const cards = [...state.groups.map((g) => ({ gid: g.id, name: g.name })), ...(projectsIn(null).length ? [{ gid: null, name: '未分類' }] : [])]
      .map((x) => ({ ...x, list: projectsIn(x.gid) }));
    // 悪い結果があるプロジェクトを先に
    const rank = (x) => Math.min(...x.list.map((p) => STATUS_ORDER[statusOf(p)]), 9);
    cards.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'ja'));
    // replaceChildren に null を渡すと「null」という文字が入ってしまうので、取り除く
    view.replaceChildren(...[
      head,
      h('div', { class: 'grid-4', style: 'margin-bottom:20px' },
        tile('ng', 'NGがあるURL', 'x', count(ps, 'ng'), '最新の実行で1件以上NG'),
        tile('warn', '要確認があるURL', 'alert', count(ps, 'warn'), 'NGは無いが要確認あり'),
        tile('ok', '問題なし', 'check', count(ps, 'ok'), 'すべてOK'),
        tile('', '未実行', 'doc', count(ps, 'none'), 'まだ結果がないURL')),
      projectsIn(null).length && state.groups.length === 0 ? h('div', { class: 'info', style: 'margin-bottom:16px' }, icon('list'), h('div', {},
        '監査の設定はプロジェクトにまとめて管理します。「未分類」を開いて「ホストごとにまとめる」と、サイトごとのプロジェクトに分けられます。')) : null,
      h('div', { class: 'proj-grid' }, cards.map(card))].filter(Boolean));
  };

  const card = ({ gid, name, list }) => {
    const n = (k) => list.filter((p) => statusOf(p) === k).length;
    const running = state.running && list.some((p) => p.id === state.running.projectId);
    const last = list.map((p) => p.lastRun).filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    const seg = (k, label) => (n(k) ? h('div', { class: `seg-${k}`, style: `flex:${n(k)}`, title: `${label} ${n(k)}件` }) : null);
    const legend = (k, label, ic) => h('span', { class: `chip st-${k}` }, icon(ic), label, h('b', {}, n(k)));
    return h('a', { class: 'card proj', href: `#/g/${gid || 'none'}` },
      h('div', { class: 'spread' }, h('div', { class: 'title' }, name), h('span', { class: 'small muted nowrap' }, `${list.length}件のURL`)),
      list.length ? h('div', { class: 'stackbar', role: 'img', 'aria-label': `NG ${n('ng')}件、要確認 ${n('warn')}件、OK ${n('ok')}件、未実行 ${n('none')}件` },
        seg('ng', 'NG'), seg('warn', '要確認'), seg('ok', 'OK'), seg('none', '未実行')) : null,
      list.length ? h('div', { class: 'chips' }, legend('ng', 'NG', 'x'), legend('warn', '要確認', 'alert'), legend('ok', 'OK', 'check'),
        n('none') ? h('span', { class: 'chip' }, '未実行', h('b', {}, n('none'))) : null)
        : h('div', { class: 'small muted' }, 'まだURLがありません'),
      h('div', { class: 'foot' },
        h('span', { class: 'small muted' }, running ? h('span', { class: 'row' }, icon('refresh', 'spin'), '実行中') : last ? `最終実行 ${fmtAgo(last.startedAt)}` : ''),
        h('span', { class: 'small', style: 'color:var(--accent)' }, 'URLの一覧', icon('chevron'))));
  };

  const welcome = () => h('div', { class: 'card welcome' },
    h('h2', {}, 'GA Click Audit へようこそ'),
    h('p', { class: 'muted' }, 'ページ上の要素を自動でクリックし、GTM経由で送られたGA4イベントを捕まえてホワイトリストと照合します。'),
    h('div', { class: 'steps' },
      h('div', {}, h('div', { class: 'n' }, '1'), h('b', {}, 'プロジェクトを作る'), h('div', { class: 'small muted' }, 'サイトや案件ごとに作り、監査するURLを登録（サイトの巡回でまとめて作れます）')),
      h('div', {}, h('div', { class: 'n' }, '2'), h('b', {}, '監査を実行'), h('div', { class: 'small muted' }, 'すべての要素をクリックし、送られたイベントを記録')),
      h('div', {}, h('div', { class: 'n' }, '3'), h('b', {}, 'ホワイトリストで照合'), h('div', { class: 'small muted' }, '観測結果から下書きを作り、CSVで管理'))),
    h('div', { class: 'row', style: 'justify-content:center' },
      h('button', { class: 'btn lg', onclick: addDemo }, icon('spark'), 'デモで試す'),
      h('button', { class: 'btn primary lg', onclick: newGroup }, icon('plus'), '新しいプロジェクトを作る')));

  onStateChange(render);
  render();
}

async function addDemo() {
  try {
    const p = await api('POST', '/api/projects', { demo: true });
    await refreshProjects();
    toast('デモの設定を追加しました');
    location.hash = `#/p/${p.id}`;
  } catch (e) { toast(e.message, 'error'); }
}
