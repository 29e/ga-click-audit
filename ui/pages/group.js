// プロジェクトのページ: 中の監査の設定（URL）の一覧。絞り込み・まとめて移動・実行
// gid が null なら「未分類」（どのプロジェクトにも入っていない設定）
import { h, icon, api, state, toast, confirmDialog, promptDialog, refreshProjects, onStateChange, onLeave, summaryChips, runStatusChip, fmtAgo, statusOf, STATUS_ORDER, lastDone, projectsIn, DEVICE, DEVICE_ICON, tag, runOf, isQueued, isBusy, fetchStatus } from '../lib.js';
import { miniTrend } from '../chart.js';
import { crumbs, runButton, checkCell, pickableRow, confirmRun } from './common.js';

const STATUS_LABEL = { all: 'すべて', ng: 'NG', warn: '要確認', ok: 'OK', none: '未実行' };

export async function groupPage(root, gid) {
  await refreshProjects();
  const g = gid ? state.groups.find((x) => x.id === gid) : null;
  if (gid && !g) throw new Error('プロジェクトが見つかりません');
  const title = g ? g.name : '未分類';

  let query = '';
  let filter = 'all';
  const picked = new Set();

  // ---- 見出し ----
  const more = h('div', { class: 'menu' });
  if (g) {
    const closeMenu = (e) => { if (!more.contains(e.target)) more.classList.remove('open'); };
    document.addEventListener('click', closeMenu);
    onLeave(() => document.removeEventListener('click', closeMenu));
    more.append(
      h('button', { class: 'btn', 'aria-label': 'その他の操作', onclick: (e) => { e.preventDefault(); more.classList.toggle('open'); } }, '⋯'),
      h('div', { class: 'menu-pop' },
        h('button', { onclick: rename }, icon('gear'), '名前を変える'),
        h('hr'),
        h('button', { onclick: remove }, icon('trash'), 'プロジェクトを削除')));
  }
  const sub = h('div', { class: 'sub' });
  // GA4 のプロパティが 360 か。送信の中身からは分からないので、プロジェクトごとに選ぶ（収集の上限が変わる）
  const ga = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'GA4 のプロパティ', title: '次の実行から、中のすべてのURLの判定に使います' });
  const gaNote = h('span', { class: 'small muted' });
  // 標準と 360 で違う上限（src/judge.ts の ga4Limits と同じ値）。名前の長さ（イベント名・パラメータ名40文字）などは共通
  const GA_TIERS = [
    [false, '標準', 'パラメータ値100文字・1イベント25個・ユーザープロパティ25個まで'],
    [true, 'GA4 360', 'パラメータ値500文字・1イベント100個・ユーザープロパティ100個まで'],
  ];
  const drawGa = () => {
    ga.replaceChildren(...GA_TIERS.map(([v, l, d]) =>
      h('button', { type: 'button', role: 'radio', 'aria-checked': String(!!g.ga360 === v), class: !!g.ga360 === v ? 'on' : '', title: d, onclick: () => setGa(v) }, l)));
    gaNote.textContent = GA_TIERS.find(([v]) => v === !!g.ga360)[2] + 'として判定（イベント名・パラメータ名40文字はどちらも同じ）';
  };
  async function setGa(v) {
    if (!!g.ga360 === v) return;
    try { await api('PUT', `/api/groups/${g.id}`, { ga360: v }); g.ga360 = v; drawGa(); toast(v ? 'GA4 360 として判定します（次の実行から）' : '標準の GA4 として判定します（次の実行から）'); } catch (e) { toast(e.message, 'error'); }
  }
  if (g) drawGa();
  const head = h('div', { class: 'page-head' },
    h('div', { style: 'min-width:0' }, h('h1', {}, title), sub,
      g ? h('div', { class: 'row', style: 'margin-top:8px;align-items:center;gap:8px' }, h('span', { class: 'small muted' }, 'GA4 のプロパティ'), ga, gaNote) : null),
    h('div', { class: 'head-actions' },
      g ? null : h('button', { class: 'btn', onclick: byHost, title: 'URLのホスト（example.com など）ごとにプロジェクトを作って、未分類の設定を入れます' }, icon('list'), 'ホストごとにまとめる'),
      h('a', { class: 'btn', href: g ? `#/crawl/group/${g.id}` : '#/crawl', title: 'サイトを巡回して、まだ設定の無いページの種類を洗い出し、まとめて設定を作る' }, icon('search'), 'サイトを巡回して追加'),
      h('a', { class: 'btn primary', href: g ? `#/g/${g.id}/new` : '#/new' }, icon('plus'), 'URLを追加'),
      g ? more : null));

  // ---- 絞り込み（入力中にフォーカスが外れないよう、作り直さない） ----
  const search = h('input', { type: 'search', placeholder: '名前・URLで絞り込む', 'aria-label': '名前・URLで絞り込む' });
  search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); render(); });
  const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '結果で絞り込む' });
  const all = h('input', { type: 'checkbox', 'aria-label': '表示中のURLをすべて選ぶ' });
  all.addEventListener('change', () => { for (const p of shown()) { if (all.checked) picked.add(p.id); else picked.delete(p.id); } render(); });

  const tiles = h('div', { class: 'grid-4', style: 'margin-bottom:20px' });
  const bulk = h('div', { class: 'bulkbar' });
  const tbody = h('tbody');
  const listCard = h('div', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'list-tools' }, search, seg),
      bulk),
    h('div', { class: 'card-body flush table-wrap' }, h('table', { class: 'url-table' },
      h('thead', {}, h('tr', {},
        checkCell(all, 'th'), h('th', {}, '名前・URL'), h('th', { class: 'nowrap' }, '端末'),
        h('th', { class: 'nowrap' }, '最新の結果'), h('th', { class: 'nowrap' }, '推移'), h('th', { class: 'nowrap' }, '最終実行'), h('th', {}))),
      tbody)));
  const emptyBox = h('div');
  root.replaceChildren(crumbs({ label: title }), head, tiles, listCard, emptyBox);

  const mine = () => projectsIn(g ? g.id : null);
  const matches = (p) => !query || p.name.toLowerCase().includes(query) || (p.config.url || '').toLowerCase().includes(query);
  const shown = () => mine().filter((p) => matches(p) && (filter === 'all' || statusOf(p) === filter))
    .sort((a, b) => STATUS_ORDER[statusOf(a)] - STATUS_ORDER[statusOf(b)] || a.name.localeCompare(b.name, 'ja'));

  function render() {
    const ps = mine();
    // 消えた設定は選択から外す
    for (const id of [...picked]) if (!ps.some((p) => p.id === id)) picked.delete(id);
    const count = (k) => ps.filter((p) => statusOf(p) === k).length;
    sub.textContent = `${ps.length}件のURL${g ? '' : ' ・ どのプロジェクトにも入っていない監査の設定です'}`;

    const tile = (k, label, ic, n, note) => h('button', { class: `stat ${k} stat-btn ${filter === k ? 'on' : ''}`, onclick: () => { filter = filter === k ? 'all' : k; render(); } },
      h('div', { class: 'label' }, icon(ic), label), h('div', { class: 'value' }, n), h('div', { class: 'delta' }, note));
    tiles.replaceChildren(
      tile('ng', 'NGがあるURL', 'x', count('ng'), '最新の実行で1件以上NG'),
      tile('warn', '要確認があるURL', 'alert', count('warn'), 'NGは無いが要確認あり'),
      tile('ok', '問題なし', 'check', count('ok'), 'すべてOK'),
      tile('none', '未実行', 'doc', count('none'), 'まだ結果がないURL'));

    seg.replaceChildren(...Object.entries(STATUS_LABEL).map(([k, l]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(filter === k), class: filter === k ? 'on' : '',
      onclick: () => { filter = k; render(); } }, l, h('span', { class: 'muted' }, ` ${k === 'all' ? ps.length : count(k)}`))));

    const list = shown();
    tbody.replaceChildren(...list.map(row));
    if (!list.length) tbody.append(h('tr', {}, h('td', { colspan: 7, class: 'empty-state' }, ps.length ? '条件に合うURLはありません' : 'まだURLがありません')));
    all.checked = list.length > 0 && list.every((p) => picked.has(p.id));
    all.indeterminate = !all.checked && list.some((p) => picked.has(p.id));
    drawBulk();

    listCard.style.display = ps.length ? '' : 'none';
    tiles.style.display = ps.length ? '' : 'none';
    emptyBox.replaceChildren(...(ps.length ? [] : [empty()]));
  }

  const row = (p) => {
    const lr = p.lastRun;
    const ld = lastDone(p);
    const running = !!runOf(p.id);
    const queued = isQueued(p.id);
    const dev = p.config.device || 'pc';
    const cb = h('input', { type: 'checkbox', checked: picked.has(p.id), 'aria-label': `${p.name} を選ぶ` });
    cb.addEventListener('change', () => { if (cb.checked) picked.add(p.id); else picked.delete(p.id); render(); });
    return pickableRow(h('tr', { class: picked.has(p.id) ? 'picked' : '' },
      checkCell(cb),
      h('td', { class: 'url-cell' },
        h('a', { href: `#/p/${p.id}`, class: 'url-name' }, p.name),
        h('div', { class: 'small muted url-text' }, p.config.url || '—')),
      h('td', { class: 'nowrap' }, tag(DEVICE[dev], DEVICE_ICON[dev]),
        p.session ? h('span', { title: 'ログイン保存済み', class: 'muted' }, ' ', icon('key')) : null),
      h('td', { class: 'nowrap' },
        running ? runStatusChip('running') : queued ? h('span', { class: 'chip rs-queued' }, icon('clock'), '順番待ち') : lr && lr.status !== 'done' ? runStatusChip(lr.status) : null,
        ld ? summaryChips(ld.summary) : (!running && !queued ? h('span', { class: 'small muted' }, '未実行') : null)),
      h('td', {}, miniTrend(p.recentRuns || [])),
      h('td', { class: 'nowrap small muted' }, lr ? fmtAgo(lr.startedAt) : '—'),
      h('td', { class: 'actions nowrap' }, running ? null
        : queued ? h('button', { class: 'btn ghost sm', title: '順番待ちから外す', onclick: () => cancelQueued(p) }, '待ちを取り消す')
          : runButton(p, { size: 'sm', onStarted: render }))), cb);
  };

  async function cancelQueued(p) {
    try { await api('DELETE', `/api/queue/${p.id}`); await fetchStatus(); render(); } catch (e) { toast(e.message, 'error'); }
  }

  // 選んだ設定をまとめて実行する（同時に走らせる上限を超えた分は、サーバーが順番待ちにする）
  async function runPicked(device, btn) {
    const list = [...picked].map((id) => state.projects.find((x) => x.id === id)).filter(Boolean);
    const todo = list.filter((p) => !isBusy(p.id));
    if (!todo.length) { toast('選んだURLは、すべて実行中か順番待ちです', 'error'); return; }
    const needCheck = todo.filter((p) => p.session && p.config.confirmBeforeRun !== false).length;
    const ok = await confirmDialog({
      title: `${todo.length}件の監査を実行しますか？`,
      body: `同時に ${state.maxParallel} 件まで並べて実行し、残りは順番に始めます。`
        + (list.length > todo.length ? `（実行中・順番待ちの ${list.length - todo.length} 件は除きます）` : '')
        + (needCheck ? `ログイン状態を保存してある ${needCheck} 件は、先に1件ずつクリックする要素を確認します。` : ''),
      ok: '実行',
    });
    if (!ok) return;
    btn.disabled = true;
    try {
      // 実行前の確認（対象の一覧づくり）はブラウザを使うので、まとめて始める前に1件ずつ済ませる
      const ids = [];
      for (const p of todo) if (await confirmRun(p)) ids.push(p.id);
      if (!ids.length) { btn.disabled = false; return; }
      const r = await api('POST', '/api/runs/batch', { ids, device });
      toast([r.started.length ? `${r.started.length}件の監査を始めました` : '', r.queued.length ? `${r.queued.length}件は順番待ちです` : ''].filter(Boolean).join('。') || '始められた監査はありません');
      for (const s of r.skipped) toast(`${s.name}: ${s.reason}`, 'error');
      picked.clear();
      await fetchStatus().catch(() => {});
      await refreshProjects();
    } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
  }

  function drawBulk() {
    if (!picked.size) { bulk.replaceChildren(); return; }
    const others = state.groups.filter((x) => !g || x.id !== g.id);
    const dest = h('select', { 'aria-label': '移す先のプロジェクト' },
      h('option', { value: '' }, '移す先を選ぶ…'),
      others.map((x) => h('option', { value: x.id }, x.name)),
      g ? h('option', { value: 'none' }, '未分類') : null,
      h('option', { value: 'new' }, '＋ 新しいプロジェクト…'));
    const moveBtn = h('button', { class: 'btn', onclick: async () => {
      let to = dest.value;
      if (!to) { dest.focus(); return; }
      if (to === 'new') {
        const name = await promptDialog({ title: '新しいプロジェクト', label: 'プロジェクトの名前', ok: '作って移す', placeholder: '例: ポータル（本番）' });
        if (!name) return;
        try { to = (await api('POST', '/api/groups', { name })).id; } catch (e) { toast(e.message, 'error'); return; }
      }
      try {
        const r = await api('POST', '/api/projects/move', { ids: [...picked], groupId: to === 'none' ? null : to });
        picked.clear();
        await refreshProjects();
        const name = to === 'none' ? '未分類' : state.groups.find((x) => x.id === to)?.name;
        toast(`${r.moved}件を「${name}」へ移しました`);
      } catch (e) { toast(e.message, 'error'); }
    } }, icon('chevron'), '移す');
    const runDev = h('select', { 'aria-label': 'まとめて実行する端末', title: '端末（この実行だけ切り替え）' },
      h('option', { value: '' }, '各設定の端末'),
      Object.entries(DEVICE).map(([v, l]) => h('option', { value: v }, l)));
    const runBtn = h('button', { class: 'btn primary', onclick: () => runPicked(runDev.value || undefined, runBtn) }, icon('play'), 'まとめて実行');
    bulk.replaceChildren(h('div', { class: 'row' },
      h('b', { class: 'small' }, `${picked.size}件を選択中`),
      h('div', { class: 'btn-group' }, runBtn, runDev),
      h('span', { class: 'bulk-sep' }), dest, moveBtn,
      h('span', { class: 'bulk-sep' }),
      h('button', { class: 'btn ghost danger', onclick: removePicked }, icon('trash'), '削除'),
      h('button', { class: 'btn ghost sm', onclick: () => { picked.clear(); render(); } }, '選択を外す')));
  }

  // 選んだ設定をまとめて削除する（実行履歴・ホワイトリスト・ログイン状態も消える）
  async function removePicked() {
    const list = [...picked].map((id) => state.projects.find((x) => x.id === id)).filter(Boolean);
    if (!list.length) return;
    if (state.runs.length) { toast('監査の実行中は削除できません。終わってからもう一度お試しください', 'error'); return; }
    const names = list.slice(0, 5).map((p) => `・${p.name}`).join('\n') + (list.length > 5 ? `\nほか ${list.length - 5} 件` : '');
    const ok = await confirmDialog({
      title: `${list.length}件のURLを削除しますか？`,
      body: `${names}\n\n実行履歴・ホワイトリスト・保存したログイン状態もすべて削除されます。元に戻せません。`,
      ok: '削除する', danger: true,
    });
    if (!ok) return;
    try {
      const r = await api('POST', '/api/projects/delete', { ids: list.map((p) => p.id) });
      picked.clear();
      await fetchStatus().catch(() => {});
      await refreshProjects();
      toast(`${r.removed}件を削除しました`);
    } catch (e) { toast(e.message, 'error'); }
  }

  const empty = () => h('div', { class: 'card' }, h('div', { class: 'empty-state' },
    icon('list'),
    h('p', {}, g ? 'このプロジェクトにはまだURLがありません' : '未分類の監査の設定はありません'),
    g ? h('div', { class: 'row', style: 'justify-content:center' },
      h('a', { class: 'btn', href: `#/crawl/group/${g.id}` }, icon('search'), 'サイトを巡回して追加'),
      h('a', { class: 'btn primary', href: `#/g/${g.id}/new` }, icon('plus'), 'URLを追加')) : h('a', { class: 'btn', href: '#/' }, icon('home'), 'ホームへ')));

  async function rename() {
    more.classList.remove('open');
    const name = await promptDialog({ title: 'プロジェクトの名前を変える', label: 'プロジェクトの名前', value: g.name, ok: '変える' });
    if (!name || name === g.name) return;
    try { await api('PUT', `/api/groups/${g.id}`, { name }); await refreshProjects(); toast('名前を変えました'); window.dispatchEvent(new HashChangeEvent('hashchange')); } catch (e) { toast(e.message, 'error'); }
  }
  async function remove() {
    more.classList.remove('open');
    const n = mine().length;
    if (!(await confirmDialog({ title: `「${g.name}」を削除しますか？`, body: n ? `中の ${n} 件の監査の設定は消さずに「未分類」へ移します。` : 'このプロジェクトは空です。', ok: '削除する', danger: true }))) return;
    try { await api('DELETE', `/api/groups/${g.id}`); await refreshProjects(); toast('プロジェクトを削除しました'); location.hash = n ? '#/g/none' : '#/'; } catch (e) { toast(e.message, 'error'); }
  }
  async function byHost() {
    const n = mine().length;
    if (!n) return;
    if (!(await confirmDialog({ title: 'ホストごとにまとめますか？', body: `未分類の ${n} 件を、URLのホスト（example.com など）ごとのプロジェクトに入れます。同じ名前のプロジェクトがあればそこへ入れます。あとで移し替えられます。`, ok: 'まとめる' }))) return;
    try {
      const r = await api('POST', '/api/groups/by-host', {});
      await refreshProjects();
      toast(`${r.moved}件をまとめました（新しいプロジェクト ${r.created}件）`);
      location.hash = '#/';
    } catch (e) { toast(e.message, 'error'); }
  }

  onStateChange(render);
  render();
}

/** 新しいプロジェクトを作って開く */
export async function newGroup() {
  const name = await promptDialog({ title: '新しいプロジェクト', body: 'サイトや案件ごとに、監査するURLをまとめます。', label: 'プロジェクトの名前', ok: '作る', placeholder: '例: ポータル（本番）' });
  if (!name) return;
  try {
    const g = await api('POST', '/api/groups', { name });
    await refreshProjects();
    location.hash = `#/g/${g.id}`;
  } catch (e) { toast(e.message, 'error'); }
}
