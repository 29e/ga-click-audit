// ホーム: 全設定の最新結果と推移
import { h, icon, api, state, refreshProjects, summaryChips, runStatusChip, fmtAgo, onStateChange, toast } from '../lib.js';
import { miniTrend } from '../chart.js';
import { projectTags, runButton } from './common.js';

export async function homePage(root) {
  const projects = await refreshProjects();
  const view = h('div');
  root.replaceChildren(view);

  const render = () => {
    const ps = state.projects;
    // 実行中でも、最後に完了した結果で数える
    const lastDone = (p) => [...(p.recentRuns || [])].reverse().find((r) => r.status === 'done' && r.summary);
    const status = (p) => { const r = lastDone(p); return !r ? 'none' : r.summary.ng ? 'ng' : r.summary.warn ? 'warn' : 'ok'; };
    const count = (k) => ps.filter((p) => status(p) === k).length;
    const head = h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'ホーム'), h('div', { class: 'sub' }, 'ページごとの監査設定と、最新の結果です')),
      h('div', { class: 'head-actions' },
        h('button', { class: 'btn', onclick: addDemo }, icon('spark'), 'デモを追加'),
        h('a', { class: 'btn primary', href: '#/new' }, icon('plus'), '新しい設定')));
    if (!ps.length) { view.replaceChildren(head, welcome()); return; }
    const tile = (k, label, ic, n, note) => h('div', { class: `stat ${k}` }, h('div', { class: 'label' }, icon(ic), label), h('div', { class: 'value' }, n), h('div', { class: 'delta' }, note));
    view.replaceChildren(
      head,
      h('div', { class: 'grid-4', style: 'margin-bottom:20px' },
        tile('ng', 'NGがある設定', 'x', count('ng'), '最新の実行で1件以上NG'),
        tile('warn', '要確認がある設定', 'alert', count('warn'), 'NGは無いが要確認あり'),
        tile('ok', '問題なし', 'check', count('ok'), 'すべてOK'),
        tile('', '未実行', 'doc', count('none'), 'まだ結果がない設定')),
      h('div', { class: 'proj-grid' }, [...ps].sort((a, b) => ({ ng: 0, warn: 1, none: 2, ok: 3 })[status(a)] - ({ ng: 0, warn: 1, none: 2, ok: 3 })[status(b)]).map(card)));
  };

  const card = (p) => {
    const lr = p.lastRun;
    const ld = [...(p.recentRuns || [])].reverse().find((r) => r.status === 'done' && r.summary);
    const running = state.running && state.running.projectId === p.id;
    return h('a', { class: 'card proj', href: `#/p/${p.id}` },
      h('div', {}, h('div', { class: 'title' }, p.name), h('div', { class: 'url' }, p.config.url)),
      projectTags(p),
      h('div', { class: 'proj-result' },
        h('div', { class: 'row' },
          running ? runStatusChip('running') : lr && lr.status !== 'done' ? runStatusChip(lr.status) : null,
          ld ? summaryChips(ld.summary) : (!running ? h('span', { class: 'small muted' }, 'まだ実行していません') : null)),
        miniTrend(p.recentRuns || [])),
      h('div', { class: 'foot' },
        h('span', { class: 'small muted' }, lr ? `最終実行 ${fmtAgo(lr.startedAt)}` : ''),
        running ? null : runButton(p, { size: 'sm', disabled: !!state.running, onStarted: render })));
  };

  const welcome = () => h('div', { class: 'card welcome' },
    h('h2', {}, 'GA Click Audit へようこそ'),
    h('p', { class: 'muted' }, 'ページ上の要素を自動でクリックし、GTM経由で送られたGA4イベントを捕まえてホワイトリストと照合します。'),
    h('div', { class: 'steps' },
      h('div', {}, h('div', { class: 'n' }, '1'), h('b', {}, '設定を作る'), h('div', { class: 'small muted' }, '対象ページのURL・端末・Basic認証やログインを登録')),
      h('div', {}, h('div', { class: 'n' }, '2'), h('b', {}, '監査を実行'), h('div', { class: 'small muted' }, 'すべての要素をクリックし、送られたイベントを記録')),
      h('div', {}, h('div', { class: 'n' }, '3'), h('b', {}, 'ホワイトリストで照合'), h('div', { class: 'small muted' }, '観測結果から下書きを作り、CSVで管理'))),
    h('div', { class: 'row', style: 'justify-content:center' },
      h('button', { class: 'btn lg', onclick: addDemo }, icon('spark'), 'デモで試す'),
      h('a', { class: 'btn primary lg', href: '#/new' }, icon('plus'), '新しい設定を作る')));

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
