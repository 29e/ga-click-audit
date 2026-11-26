// 「実行と結果」タブ: 実行・進み具合・最新の結果・推移・履歴
import { h, icon, api, toast, confirmDialog, every, state, refreshProjects, summaryChips, runStatusChip, fmtDate, fmtAgo, fmtDur, fmtSec, DEVICE, DEVICE_ICON, devOf, PHASES, runOf, isQueued, isBusy, fetchStatus } from '../lib.js';
import { trendChart } from '../chart.js';
import { runButton, excelMenu, confirmRun } from './common.js';

export async function overviewTab(root, p) {
  let runs = await api('GET', `/api/projects/${p.id}/runs`);
  let devFilter = 'all';
  const eta = { t0: 0, d0: 0 };

  const liveBox = h('div');
  const resultsBox = h('div');
  root.replaceChildren(liveBox, resultsBox);

  // ---- 実行パネル ----
  const headed = h('input', { type: 'checkbox' });
  const only = h('input', { type: 'text', placeholder: '例: 1,3,5', style: 'width:140px' });
  const runPanel = () => h('div', { class: 'card' },
    h('div', { class: 'card-body spread' },
      h('div', {},
        h('h2', {}, '監査を実行'),
        h('div', { class: 'small muted' }, `${p.config.normalRuns || 1}回の通常クリック＋遷移停止モードで、ページ上の要素を1つずつ確かめます`)),
      h('div', { class: 'row' },
        h('details', { class: 'small' },
          h('summary', { class: 'muted', style: 'cursor:pointer' }, '実行オプション'),
          h('div', { class: 'row', style: 'margin-top:8px' },
            h('label', { class: 'check' }, headed, 'ブラウザを表示する'),
            h('label', { class: 'row' }, '番号で絞る', only))),
        isQueued(p.id)
          ? h('div', { class: 'row' }, h('span', { class: 'chip rs-queued' }, icon('clock'), '順番待ち'),
            h('span', { class: 'small muted' }, 'ほかの監査が終わりしだい始めます'),
            h('button', { class: 'btn ghost sm', onclick: async () => { try { await api('DELETE', `/api/queue/${p.id}`); state.queued = state.queued.filter((q) => q.projectId !== p.id); refresh(); } catch (e) { toast(e.message, 'error'); } } }, '取り消す'))
          : runButton(p, { disabled: isBusy(p.id), onStarted: refresh }))));

  const liveCard = (r) => {
    const pr = r.progress || { phase: 'starting', done: 0, total: 0 };
    const idx = PHASES.findIndex(([k]) => k === pr.phase);
    const pct = pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
    if (pr.phase === 'clicking' && !eta.t0 && pr.done > 0) { eta.t0 = Date.now(); eta.d0 = pr.done; }
    let etaText = '';
    if (eta.t0 && pr.done > eta.d0) {
      const rate = (pr.done - eta.d0) / ((Date.now() - eta.t0) / 1000);
      etaText = ` ・ 残り約${fmtSec((pr.total - pr.done) / rate)}`;
    }
    const elapsed = fmtSec((Date.now() - new Date(r.startedAt)) / 1000);
    const log = h('pre', { class: 'log' }, (r.log || []).join('\n'));
    setTimeout(() => { log.scrollTop = log.scrollHeight; });
    return h('div', { class: 'card live' },
      h('div', { class: 'card-head' },
        h('div', {}, h('h2', { class: 'row' }, icon('refresh', 'spin'), `監査を実行中（${DEVICE[devOf(r)]}）`), h('div', { class: 'desc' }, `開始 ${fmtDate(r.startedAt)} ・ 経過 ${elapsed}${etaText}`)),
        h('button', { class: 'btn danger', onclick: async () => {
          if (!(await confirmDialog({ title: '監査を中止しますか？', body: '今クリックしている要素が終わったところで止まります。途中までの結果は残りません。', ok: '中止する', danger: true }))) return;
          await api('POST', `/api/runs/${r.id}/cancel`, {});
          toast('中止を指示しました');
        } }, icon('stop'), '中止')),
      h('div', { class: 'card-body' },
        h('div', { class: 'phases' }, PHASES.map(([k, l], i) => h('div', { class: `phase ${i < idx ? 'done' : i === idx ? 'now' : ''}` },
          h('span', { class: 'pd' }, i < idx ? icon('check') : i === idx ? icon('refresh', 'spin') : null), l))),
        h('div', { class: 'spread small', style: 'margin-bottom:6px' },
          h('span', {}, pr.phase === 'clicking' ? `${pr.done} / ${pr.total} 回のクリック` : '準備中'),
          h('b', {}, pr.phase === 'clicking' ? `${pct}%` : '')),
        h('div', { class: `progress ${pr.phase === 'clicking' || pr.phase === 'report' ? '' : 'indet'}` }, h('div', { style: `width:${pct}%` })),
        h('details', { style: 'margin-top:12px' }, h('summary', { class: 'small muted', style: 'cursor:pointer' }, 'ログ'), log)));
  };

  const resultsView = () => {
    const done = runs.filter((r) => r.status === 'done');
    const devices = [...new Set(runs.map(devOf))];
    const filtered = devFilter === 'all' ? runs : runs.filter((r) => devOf(r) === devFilter);
    const doneF = filtered.filter((r) => r.status === 'done');
    const latest = doneF[0];
    const prev = latest ? done.find((r) => r.startedAt < latest.startedAt && devOf(r) === devOf(latest)) : null;
    if (!runs.length) return h('div', { class: 'card' }, h('div', { class: 'empty-state' }, icon('play'), h('p', {}, 'まだ実行していません。「監査を実行」を押すと、ここに結果が出ます。')));

    const deltaText = (k, better) => {
      if (!prev) return h('div', { class: 'delta' }, '前回の実行なし');
      const d = latest.summary[k] - prev.summary[k];
      if (!d) return h('div', { class: 'delta' }, '前回と同じ');
      const good = better === 'down' ? d < 0 : d > 0;
      return h('div', { class: `delta ${good ? 'better' : 'worse'}` }, `前回から ${d > 0 ? '+' : ''}${d}`);
    };
    const tile = (k, label, ic, better) => h('div', { class: `stat ${k}` }, h('div', { class: 'label' }, icon(ic), label), h('div', { class: 'value' }, latest.summary[k]), deltaText(k, better));
    const seg = devices.length > 1 ? h('div', { class: 'seg', role: 'tablist' },
      [['all', 'すべて'], ...devices.map((d) => [d, DEVICE[d]])].map(([k, l]) => h('button', { class: devFilter === k ? 'on' : '', onclick: () => { devFilter = k; renderResults(); } }, k !== 'all' ? icon(DEVICE_ICON[k]) : null, l))) : null;

    return h('div', {},
      latest ? h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('div', {}, h('h2', {}, '最新の結果'), h('div', { class: 'desc' }, `${fmtDate(latest.startedAt)}（${fmtAgo(latest.startedAt)}） ・ ${DEVICE[devOf(latest)]} ・ ${latest.summary.targets}要素 ・ ${latest.usedWhitelist ? 'ホワイトリスト照合' : '観測のみ'}`)),
          h('div', { class: 'row' }, seg,
            prev ? h('a', { class: 'btn', href: `#/run/${latest.id}/diff` }, icon('diff'), '前回と比較') : null,
            excelMenu(latest.id),
            h('a', { class: 'btn primary', href: `#/run/${latest.id}` }, icon('doc'), '結果を見る'))),
        h('div', { class: 'card-body' },
          h('div', { class: 'grid-3' }, tile('ng', 'NG', 'x', 'down'), tile('warn', '要確認', 'alert', 'down'), tile('ok', 'OK', 'check', 'up')))) : null,
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, '推移'), h('div', { class: 'desc' }, '実行ごとの判定件数。棒を押すとその実行の結果を開きます')), latest ? null : seg),
        h('div', { class: 'card-body' }, trendChart([...doneF].reverse().slice(-30), { onSelect: (r) => { location.hash = `#/run/${r.id}`; } }))),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, '実行履歴'), h('span', { class: 'small muted' }, `${filtered.length}件`)),
        h('div', { class: 'card-body flush table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, ['日時', '端末', '状態', '結果', '要素', '所要時間', ''].map((t, i) => h('th', { class: i === 4 || i === 5 ? 'num' : '' }, t)))),
          h('tbody', {}, filtered.map((r) => [
            h('tr', { class: r.status === 'running' ? '' : 'clickable', onclick: (e) => { if (r.status !== 'running' && !e.target.closest('a,button')) location.hash = `#/run/${r.id}`; } },
              h('td', {}, h('div', {}, fmtDate(r.startedAt)), h('div', { class: 'small muted' }, fmtAgo(r.startedAt))),
              h('td', { class: 'nowrap' }, h('span', { class: 'row', style: 'gap:4px' }, icon(DEVICE_ICON[devOf(r)]), DEVICE[devOf(r)])),
              h('td', {}, runStatusChip(r.status), r.usedWhitelist ? null : h('div', { class: 'small muted' }, '観測のみ')),
              h('td', {}, r.status === 'done' ? summaryChips(r.summary) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'num' }, r.summary ? r.summary.targets : ''),
              h('td', { class: 'num nowrap' }, fmtDur(r.startedAt, r.finishedAt)),
              h('td', { class: 'actions' },
                r.status === 'done' ? h('a', { class: 'btn ghost sm', href: `/runs/${r.id}/export.xlsx`, download: '', title: 'Excelでダウンロード（画像なし）', 'aria-label': 'Excelでダウンロード' }, icon('download')) : null,
                r.status === 'done' ? h('a', { class: 'btn ghost sm', href: `/runs/${r.id}/report`, target: '_blank', rel: 'noopener', title: 'レポートを新しいタブで開く' }, icon('external')) : null,
                r.status !== 'running' ? h('button', { class: 'btn ghost sm danger', title: '削除', 'aria-label': '削除', onclick: async () => {
                  if (!(await confirmDialog({ title: 'この実行結果を削除しますか？', body: `${fmtDate(r.startedAt)}（${DEVICE[devOf(r)]}）のレポートとログを削除します。`, ok: '削除', danger: true }))) return;
                  try { await api('DELETE', `/api/runs/${r.id}`); await refresh(); await refreshProjects(); } catch (e) { toast(e.message, 'error'); }
                } }, icon('trash')) : null)),
            r.error ? h('tr', {}, h('td', { colspan: 7 }, h('div', { class: 'error-box' }, icon('alert'), r.error))) : null,
          ]))))));
  };
  const renderResults = () => resultsBox.replaceChildren(resultsView());

  let wasRunning = false;
  let wasQueued = false;
  async function refresh() {
    // 順番待ちかどうかも一緒に取り直す（待ちから実行に変わったらすぐ進み具合を出す）
    [runs] = await Promise.all([api('GET', `/api/projects/${p.id}/runs`), fetchStatus().catch(() => {})]);
    const running = runs.find((r) => r.status === 'running');
    // 一覧の実行中の状態を、この設定の分だけすぐ直す（全体はサイドバーの定期取得で直る）
    state.runs = running ? (runOf(p.id) ? state.runs : [...state.runs, { ...running, projectId: p.id }]) : state.runs.filter((r) => r.projectId !== p.id);
    if (running) state.queued = state.queued.filter((q) => q.projectId !== p.id);
    liveBox.replaceChildren(running ? liveCard(running) : runPanel());
    if (!running) eta.t0 = 0;
    if (!running || !wasRunning) renderResults();
    wasRunning = !!running;
    wasQueued = isQueued(p.id);
  }

  // 実行オプション（画面表示・番号）を実行ボタンに乗せる
  liveBox.addEventListener('click', async (e) => {
    const btn = e.target.closest('.btn-group .btn.primary');
    if (!btn || !(headed.checked || only.value.trim())) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    const sel = btn.parentElement.querySelector('select');
    const nums = only.value.split(/[,\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!(await confirmRun(p))) return;
    try {
      await api('POST', `/api/projects/${p.id}/runs`, { device: sel.value, headed: headed.checked, only: nums.length ? nums : undefined });
      toast('監査を開始しました');
      await refresh();
    } catch (err) { toast(err.message, 'error'); }
  }, true);

  await refresh();
  every(1500, () => { if (runs.some((r) => r.status === 'running') || wasRunning || wasQueued || isBusy(p.id)) refresh(); });
}
