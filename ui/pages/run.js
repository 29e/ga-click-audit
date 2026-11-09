// 実行結果のページ: レポート（埋め込み）・前回との比較・ログ
import { h, icon, api, summaryChips, runStatusChip, fmtDate, fmtDur, DEVICE, DEVICE_ICON, devOf, tag, state, refreshProjects, groupOf } from '../lib.js';
import { crumbs, excelMenu } from './common.js';

export async function runPage(root, runId, tab) {
  const meta = await api('GET', `/api/runs/${runId}`);
  const back = `#/p/${meta.projectId}`;
  state.currentProjectId = meta.projectId; // サイドバーで、この設定が入っているプロジェクトを選んだ表示にする
  if (!state.projects.length) await refreshProjects();
  const pr = state.projects.find((x) => x.id === meta.projectId);
  const g = pr ? groupOf(pr) : null;
  const groupCrumb = pr ? (g ? { label: g.name, href: `#/g/${g.id}` } : { label: '未分類', href: '#/g/none' }) : null;
  const tabs = [['report', 'レポート', 'doc'], ['diff', '前回との比較', 'diff'], ['log', 'ログ', 'terminal']];
  root.replaceChildren(
    crumbs(...[groupCrumb, { label: meta.projectName, href: back }, { label: `${fmtDate(meta.startedAt)} の実行` }].filter(Boolean)),
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', {}, `${meta.projectName} の結果`),
        h('div', { class: 'sub' }, `${fmtDate(meta.startedAt, true)} ・ 所要 ${fmtDur(meta.startedAt, meta.finishedAt) || '—'}`),
        h('div', { class: 'tags' },
          tag(DEVICE[devOf(meta)], DEVICE_ICON[devOf(meta)]),
          runStatusChip(meta.status),
          meta.status === 'done' ? summaryChips(meta.summary) : null,
          tag(meta.usedWhitelist ? 'ホワイトリスト照合' : '観測のみ', meta.usedWhitelist ? 'shield' : 'list'))),
      h('div', { class: 'head-actions' },
        h('a', { class: 'btn', href: back }, icon('chevron', 'flip'), '設定に戻る'),
        h('a', { class: 'btn', href: '#/' }, icon('home'), 'ホーム'),
        meta.status === 'done' ? excelMenu(runId) : null,
        meta.status === 'done' ? h('a', { class: 'btn', href: `/runs/${runId}/report`, target: '_blank', rel: 'noopener' }, icon('external'), '新しいタブで開く') : null)),
    h('nav', { class: 'tabs' }, tabs.map(([k, l, ic]) => h('a', { href: `#/run/${runId}/${k}`, class: tab === k ? 'on' : '' }, icon(ic), l))));
  const body = h('div');
  root.append(body);

  if (tab === 'log') {
    const log = meta.log && meta.log.length ? meta.log.join('\n') : 'ログはありません';
    body.append(h('div', { class: 'card' }, h('div', { class: 'card-body' }, meta.error ? h('div', { class: 'error-box', style: 'margin-bottom:12px' }, icon('alert'), meta.error) : null, h('pre', { class: 'log tall' }, log))));
    return;
  }
  if (meta.status !== 'done') {
    body.append(h('div', { class: 'card' }, h('div', { class: 'card-body' },
      meta.error ? h('div', { class: 'error-box' }, icon('alert'), meta.error) : h('div', { class: 'info' }, icon('alert'), meta.status === 'running' ? '実行中です。終わるとここにレポートが出ます。' : 'この実行は完了していないため、レポートがありません。'))));
    return;
  }
  if (tab === 'diff') return diffView(body, runId);
  body.append(h('iframe', { class: 'report-frame', sandbox: 'allow-scripts', src: `/runs/${runId}/report?embed=1`, title: 'レポート' }));
}

async function diffView(body, runId) {
  const res = await api('GET', `/api/runs/${runId}/diff`);
  if (!res.diff) {
    body.append(h('div', { class: 'card' }, h('div', { class: 'empty-state' }, icon('diff'), h('p', {}, res.message))));
    return;
  }
  const d = res.diff;
  const delta = (k) => {
    const a = d.before.summary?.[k] ?? 0, b = d.after.summary?.[k] ?? 0, x = b - a;
    return x ? h('span', { class: `small ${(k === 'ok' ? x > 0 : x < 0) ? '' : ''}` }, ` (${x > 0 ? '+' : ''}${x})`) : null;
  };
  const CHG = { added: ['diff-add', '新しく出た'], removed: ['diff-del', '出なくなった'], changed: ['diff-chg', 'パラメータが変化'] };
  const SL = { ok: ['OK', 'check'], warn: ['要確認', 'alert'], ng: ['NG', 'x'] };
  const st = (s) => h('span', { class: `chip st-${s}` }, icon(SL[s][1]), SL[s][0]);
  body.append(
    h('div', { class: 'card' },
      h('div', { class: 'card-body flush table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, '日時'), h('th', { class: 'num' }, 'NG'), h('th', { class: 'num' }, '要確認'), h('th', { class: 'num' }, 'OK'), h('th', {}))),
        h('tbody', {},
          h('tr', {}, h('td', {}, '前回'), h('td', {}, fmtDate(d.before.startedAt)), ...['ng', 'warn', 'ok'].map((k) => h('td', { class: 'num' }, d.before.summary?.[k] ?? '—')),
            h('td', { class: 'actions' }, h('a', { href: `#/run/${res.baseId}` }, '結果を見る'))),
          h('tr', {}, h('td', {}, h('b', {}, '今回')), h('td', {}, fmtDate(d.after.startedAt)), ...['ng', 'warn', 'ok'].map((k) => h('td', { class: 'num' }, h('b', {}, d.after.summary?.[k] ?? '—'), delta(k))),
            h('td', {})))))),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'イベントの変化'), h('div', { class: 'desc' }, 'イベント名とパラメータの構成を、ページ全体で比べています'))),
      d.events.length ? h('div', { class: 'card-body flush table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, ['イベント', '変化', '増えたパラメータ', '消えたパラメータ', '出した要素数'].map((t) => h('th', {}, t)))),
        h('tbody', {}, d.events.map((e) => h('tr', {},
          h('td', {}, h('code', {}, e.name)),
          h('td', {}, h('span', { class: `diff-pill ${CHG[e.change][0]}` }, CHG[e.change][1])),
          h('td', {}, e.addedParams.map((x) => [h('code', {}, x), ' '])),
          h('td', {}, e.removedParams.map((x) => [h('code', {}, x), ' '])),
          h('td', { class: 'nowrap' }, e.count[0], h('span', { class: 'arrow' }, '→'), e.count[1]))))))
        : h('div', { class: 'card-body muted' }, '変化はありません')),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, '結果が変わった要素'),
        h('div', { class: 'desc' }, `要素は位置で突き合わせています。前回だけの要素 ${d.unmatched.onlyBefore}件・今回だけの要素 ${d.unmatched.onlyAfter}件は対象外（記事の入れ替わり等）`))),
      d.targets.length ? h('div', { class: 'card-body flush table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, ['#', '要素', '前回', '', '今回'].map((t) => h('th', {}, t)))),
        h('tbody', {}, d.targets.map((t) => h('tr', {},
          h('td', { class: 'num' }, t.index),
          h('td', {}, t.text || h('code', {}, t.selector)),
          h('td', {}, st(t.before.status), ' ', h('span', { class: 'small muted' }, t.before.events.join(', ') || '送信なし')),
          h('td', { class: 'arrow' }, '→'),
          h('td', {}, st(t.after.status), ' ', h('span', { class: 'small' }, t.after.events.join(', ') || '送信なし')))))))
        : h('div', { class: 'card-body muted' }, '結果が変わった要素はありません')));
}
