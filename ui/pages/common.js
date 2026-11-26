// ページ間で使う部品
import { h, icon, api, toast, tag, DEVICE, DEVICE_ICON, refreshProjects, state, onLeave, fetchStatus } from '../lib.js';

export async function startRun(projectId, opts = {}) {
  try {
    const r = await api('POST', `/api/projects/${projectId}/runs`, opts);
    toast(r && r.queued ? `ほかの監査が終わりしだい始めます（順番待ち ${r.queued}番目）` : '監査を開始しました');
    await fetchStatus().catch(() => {});
    await refreshProjects();
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

/**
 * クリックする要素の一覧を、実際にはクリックせずに見せるダイアログ。
 * 「この内容で実行」を押したら true、閉じたら false を返す。
 * opts.override に画面で編集中の設定（未保存）を渡すと、その設定で調べる（シナリオを「試す」）。
 */
export function showPreview(p, opts = {}) {
  return new Promise((resolve) => {
    let result = false;
    const body = h('div', { class: 'preview-body' },
      h('div', { class: 'row muted' }, icon('refresh', 'spin'), '対象ページを開いて、クリックする要素を調べています…（数十秒かかることがあります。クリックはしません）'));
    const actions = h('div', { class: 'dialog-actions' });
    const dlg = h('dialog', { class: 'dialog wide' }, h('h3', {}, opts.title || 'クリックする要素の確認'), body, actions);
    const close = (v) => { result = v; dlg.close(); };
    const cancel = h('button', { class: 'btn', onclick: () => close(false) }, opts.runLabel ? 'キャンセル' : '閉じる');
    actions.append(cancel);
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    document.body.append(dlg);
    dlg.showModal();

    api('POST', `/api/projects/${p.id}/preview`, opts.override ? { config: opts.override } : {}).then((r) => {
      const groups = new Map();
      for (const t of r.targets) {
        const k = t.scenario || '初期表示';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(t);
      }
      const skippedAll = [...r.skipped.map((x) => ({ ...x, where: '初期表示' })), ...r.scenarios.flatMap((sc) => sc.skipped.map((x) => ({ ...x, where: sc.name })))];
      const nodes = [
        h('div', { class: 'small muted' }, h('code', {}, r.url)),
        h('div', { class: 'preview-count' }, h('b', {}, `${r.targets.length}件`), ' の要素をクリックします',
          r.scenarios.length ? h('span', { class: 'muted' }, `（初期表示 ${(groups.get('初期表示') || []).length}件 ＋ シナリオ ${r.scenarios.length}件分）`) : null),
        ...r.scenarios.filter((sc) => sc.error).map((sc) => h('div', { class: 'error-box' }, icon('alert'), h('div', {}, h('b', {}, `シナリオ「${sc.name}」の手順が失敗しました`), h('div', {}, sc.error), h('div', { class: 'small' }, 'このシナリオの要素は、今のままだと対象になりません。')))),
        ...[...groups].map(([name, list]) => h('details', { class: 'preview-group', open: groups.size <= 3 || name === '初期表示' ? '' : null },
          h('summary', {}, h('b', {}, name), h('span', { class: 'muted' }, `（${list.length}件）`)),
          h('div', { class: 'table-wrap preview-table' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { class: 'num' }, '番号'), h('th', {}, '要素の文字'), h('th', {}, 'リンク先'))),
            h('tbody', {}, list.map((t) => h('tr', {}, h('td', { class: 'num' }, t.index), h('td', {}, t.text || h('code', {}, `<${t.tag}>`), t.offscreen ? h('span', { class: 'tag', style: 'margin-left:6px' }, '画面の外') : null), h('td', { class: 'small' }, t.href ? h('code', {}, t.href) : '')))))))),
        skippedAll.length ? h('details', { class: 'preview-group' },
          h('summary', {}, h('b', {}, '安全のためクリックしない要素'), h('span', { class: 'muted' }, `（${skippedAll.length}件）`)),
          h('div', { class: 'small muted', style: 'margin:6px 0' }, '「ログアウト」「退会・削除・購入」などらしい要素です。押すと本番のデータやログイン状態が変わるおそれがあるため押しません。'),
          h('ul', { class: 'preview-skipped' }, skippedAll.map((x) => h('li', {}, x.text || `<${x.tag}>`, ' ', h('span', { class: 'muted small' }, `— ${x.reason}（${x.where}）`))))) : null,
        r.overview ? h('details', { class: 'preview-group' }, h('summary', {}, h('b', {}, 'ページの画面（番号つき）')), h('img', { src: r.overview, class: 'preview-img', alt: '初期表示' })) : null,
        ...r.scenarios.filter((sc) => sc.overview).map((sc) => h('details', { class: 'preview-group' }, h('summary', {}, h('b', {}, `シナリオ「${sc.name}」の画面`)), h('img', { src: sc.overview, class: 'preview-img', alt: sc.name })))];
      // replaceChildren に null を渡すと「null」という文字が入ってしまうので、取り除く
      body.replaceChildren(...nodes.filter(Boolean));
      if (opts.runLabel) {
        const run = h('button', { class: 'btn primary', onclick: () => close(true) }, icon('play'), opts.runLabel);
        actions.append(run);
        run.focus();
      }
    }).catch((e) => {
      body.replaceChildren(h('div', { class: 'error-box' }, icon('alert'), e.message));
    });
  });
}

/**
 * 実行の前に確認が要る設定（ログイン状態を保存してあり、確認を切っていない）なら、一覧を見せて確認を取る。
 * 実行してよければ true。
 */
export async function confirmRun(p) {
  const needs = !!p.session && p.config.confirmBeforeRun !== false;
  if (!needs) return true;
  return showPreview(p, { runLabel: 'この内容で実行', title: '実行の前に、クリックする要素を確認してください' });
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
    if (!(await confirmRun(p))) { btn.disabled = false; return; }
    const ok = await startRun(p.id, { device: sel.value });
    if (ok && onStarted) onStarted(); else btn.disabled = false;
  });
  sel.addEventListener('click', (e) => e.stopPropagation());
  return h('div', { class: 'btn-group' }, btn, sel);
}

/** Excel 書き出しメニュー（画像なし／画像つき）。Google スプレッドシートにもアップロードして開ける */
export function excelMenu(runId) {
  const menu = h('div', { class: 'menu' });
  const close = (e) => { if (!menu.contains(e.target)) menu.classList.remove('open'); };
  document.addEventListener('click', close);
  onLeave(() => document.removeEventListener('click', close));
  const item = (href, ic, label, sub) => h('a', { href, download: '', class: 'menu-item', onclick: () => menu.classList.remove('open') },
    icon(ic), h('span', {}, label, sub ? h('div', { class: 'small muted' }, sub) : null));
  menu.append(
    h('button', { class: 'btn', 'aria-haspopup': 'true', onclick: (e) => { e.preventDefault(); menu.classList.toggle('open'); } }, icon('download'), 'Excel'),
    h('div', { class: 'menu-pop' },
      item(`/runs/${runId}/export.xlsx`, 'download', 'Excelでダウンロード', '要素一覧・パラメータ明細・問題一覧'),
      item(`/runs/${runId}/export.xlsx?images=1`, 'download', '画像つきでダウンロード', 'クリック箇所のキャプチャを貼り込む（ファイルが大きくなります）'),
      h('hr'),
      h('div', { class: 'small muted', style: 'padding:6px 10px;max-width:260px' }, 'Google スプレッドシートで使うときは、ダウンロードしたファイルを Google ドライブにアップロードして開いてください。')));
  return menu;
}

// ---- 表の選択列: セル全体と行のどこを押しても選べるようにする ----
// セル全体を label にして、小さなチェックボックスを狙わなくてよくする
export function checkCell(cb, tag = 'td') {
  return h(tag, { class: 'cb-cell' }, h('label', { class: 'cb-hit' }, cb));
}
// 行の空いたところを押しても切り替える（リンク・ボタン・入力欄や、文字を選んでいるときは除く）
export function pickableRow(tr, cb) {
  tr.classList.add('pickable');
  tr.addEventListener('click', (e) => {
    if (e.target.closest('a, button, input, select, textarea, label, summary, details')) return;
    if (String(window.getSelection() || '').trim()) return;
    cb.checked = !cb.checked;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return tr;
}
