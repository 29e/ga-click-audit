// 「ホワイトリスト」タブ: イベントごとにまとめて編集する
import { h, icon, api, toast, confirmDialog, fmtDate, DEVICE, devOf, refreshProjects, onLeave } from '../lib.js';
import { saveBar } from './savebar.js';

const KIND = [['required', '必須'], ['optional', '任意']];
let seq = 0;
const uid = () => `g${++seq}`;

function rowsToGroups(rows) {
  const global = { id: 'global', event: '*', global: true, open: true, params: [] };
  const map = new Map();
  for (const r of rows) {
    if (r.event === '*' || r.kind === 'global') { global.params.push({ param: r.param, kind: 'global', values: r.values || '' }); continue; }
    if (!map.has(r.event)) map.set(r.event, { id: uid(), event: r.event, open: false, params: [] });
    if (r.param) map.get(r.event).params.push({ param: r.param, kind: r.kind === 'optional' ? 'optional' : 'required', values: r.values || '' });
  }
  return { global, groups: [...map.values()] };
}
function groupsToRows(global, groups) {
  const rows = global.params.filter((x) => x.param.trim()).map((x) => ({ event: '*', param: x.param.trim(), kind: 'global', values: x.values.trim() }));
  for (const g of groups) {
    if (!g.event.trim()) continue;
    const ps = g.params.filter((x) => x.param.trim());
    if (!ps.length) rows.push({ event: g.event.trim(), param: '', kind: 'required', values: '' });
    for (const x of ps) rows.push({ event: g.event.trim(), param: x.param.trim(), kind: x.kind, values: x.values.trim() });
  }
  return rows;
}

async function decodeFile(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* Excel の既定は Shift_JIS */ }
  return new TextDecoder('shift_jis').decode(buf);
}

export async function whitelistTab(root, p) {
  const data = await api('GET', `/api/projects/${p.id}/whitelist`);
  const runs = (await api('GET', `/api/projects/${p.id}/runs`)).filter((r) => r.status === 'done');
  let { global, groups } = rowsToGroups(data.rows);
  const enabled = h('input', { type: 'checkbox', checked: data.enabled });
  const allowUnlisted = h('input', { type: 'checkbox', checked: data.allowUnlistedParams });
  const search = h('input', { type: 'text', placeholder: 'イベント・パラメータを検索' });
  const list = h('div');
  const counter = h('span', { class: 'small muted' });

  // 保存・取り込み時にサーバーが返す「遅くなるおそれのある正規表現」の警告（保存は止めない）
  let warnings = new Map();
  const setWarnings = (list) => { warnings = new Map((list || []).map((w) => [`${w.event}\u0000${w.param}`, w.message])); };
  const current = () => JSON.stringify([enabled.checked, allowUnlisted.checked, groupsToRows(global, groups)]);
  let initial = current();

  // ---- 入力チェック ----
  const problems = () => {
    const errs = new Map(); // key -> message
    const names = new Map();
    for (const g of groups) {
      const n = g.event.trim();
      if (!n) errs.set(`${g.id}:name`, 'イベント名を入れてください');
      else if (names.has(n)) errs.set(`${g.id}:name`, `「${n}」が重複しています（保存するとまとめられます）`);
      names.set(n, true);
    }
    for (const g of [global, ...groups]) {
      const seen = new Set();
      g.params.forEach((x, i) => {
        const k = x.param.trim();
        if (k && seen.has(k)) errs.set(`${g.id}:${i}`, `パラメータ「${k}」が重複しています`);
        seen.add(k);
        const v = x.values.trim();
        if (v.length > 2 && v.startsWith('/') && v.endsWith('/')) { try { new RegExp(v.slice(1, -1)); } catch { errs.set(`${g.id}:${i}`, '許可する値の正規表現が読めません'); } }
      });
    }
    return errs;
  };

  const render = () => {
    const q = search.value.trim().toLowerCase();
    const errs = problems();
    const match = (g) => !q || g.event.toLowerCase().includes(q) || g.params.some((x) => x.param.toLowerCase().includes(q));
    const paramRow = (g, x, i) => {
      const err = errs.get(`${g.id}:${i}`);
      const warn = warnings.get(`${g.global ? '*' : g.event.trim()}\u0000${x.param.trim()}`);
      const inp = (key, ph, cls = '') => h('input', { type: 'text', value: x[key], placeholder: ph, class: cls, oninput: (e) => { x[key] = e.target.value; bar.update(); } });
      return h('div', { class: `wl-row ${err ? 'invalid' : ''}` },
        inp('param', 'パラメータ名', err && err.includes('重複') ? 'bad' : ''),
        g.global ? h('span', { class: 'small muted' }, '共通') : h('div', { class: 'seg' }, KIND.map(([k, l]) => h('button', { type: 'button', class: x.kind === k ? 'on' : '', onclick: () => { x.kind = k; render(); bar.update(); } }, l))),
        inp('values', '空なら問わない（例: a|b、/^https/）', err && err.includes('正規表現') ? 'bad' : ''),
        h('button', { class: 'btn ghost sm', title: 'パラメータを削除', 'aria-label': 'パラメータを削除', onclick: () => { g.params.splice(i, 1); render(); bar.update(); } }, icon('x')),
        err ? h('div', { class: 'err' }, err) : null,
        !err && warn ? h('div', { class: 'warn-msg' }, '注意: ', warn) : null);
    };
    const group = (g) => {
      const nameErr = errs.get(`${g.id}:name`);
      const open = g.open || !!q;
      const req = g.params.filter((x) => x.kind === 'required').length, opt = g.params.filter((x) => x.kind === 'optional').length;
      return h('div', { class: `wl-group ${open ? 'open' : ''}` },
        h('div', { class: 'wl-ghead' },
          h('button', { class: 'toggle', 'aria-label': open ? '閉じる' : '開く', onclick: () => { g.open = !g.open; render(); } }, icon('chevron')),
          g.global ? h('b', {}, '全イベント共通のパラメータ')
            : h('input', { type: 'text', class: `ev ${nameErr ? 'bad' : ''}`, value: g.event, placeholder: 'イベント名', style: nameErr ? 'border-color:var(--danger)' : '', oninput: (e) => { g.event = e.target.value; bar.update(); }, onchange: render }),
          h('span', { class: 'meta' }, g.global ? `${g.params.length}件・どのイベントに付いていてもOK` : `必須 ${req} ・ 任意 ${opt}`),
          nameErr ? h('span', { class: 'small', style: 'color:var(--danger)' }, nameErr) : null,
          h('span', { class: 'grow' }),
          h('button', { class: 'btn ghost sm', onclick: () => { g.params.push({ param: '', kind: g.global ? 'global' : 'required', values: '' }); g.open = true; render(); bar.update(); list.querySelector(`[data-g="${g.id}"] .wl-row:last-of-type input`)?.focus(); } }, icon('plus'), 'パラメータ'),
          g.global ? null : h('button', { class: 'btn ghost sm danger', title: 'イベントを削除', 'aria-label': 'イベントを削除', onclick: async () => {
            if (g.params.length && !(await confirmDialog({ title: `イベント「${g.event || '名前なし'}」を削除しますか？`, body: `${g.params.length}件のパラメータもまとめて消えます（保存するまでは元に戻せます）`, ok: '削除', danger: true }))) return;
            groups = groups.filter((x) => x !== g); render(); bar.update();
          } }, icon('trash'))),
        h('div', { class: 'wl-rows', 'data-g': g.id },
          g.params.length ? h('div', { class: 'wl-cols' }, h('span', {}, 'パラメータ'), h('span', {}, '区分'), h('span', {}, '許可する値（a|b または /正規表現/）'), h('span', {})) : h('div', { class: 'small muted', style: 'padding:6px 0' }, g.global ? '共通のパラメータはありません' : 'パラメータなし（イベント名だけを許可）'),
          g.params.map((x, i) => paramRow(g, x, i))));
    };
    const shown = groups.filter(match);
    list.replaceChildren(...[
      (!q || match(global)) ? group(global) : null,
      ...shown.map(group),
      !groups.length ? h('div', { class: 'wl-empty' }, icon('shield'), h('p', {}, 'イベントがありません。'), h('p', { class: 'small' }, '「取り込み・書き出し」から実行結果の下書きやCSVを読み込むか、「イベントを追加」で登録してください。'))
        : (q && !shown.length ? h('div', { class: 'wl-empty' }, `「${search.value}」に一致するものはありません`) : null),
    ].filter(Boolean));
    const np = groups.reduce((a, g) => a + g.params.length, 0);
    counter.textContent = `${groups.length} イベント ・ ${np} パラメータ`;
    list.style.opacity = enabled.checked ? '' : '.55';
  };
  search.addEventListener('input', render);
  enabled.addEventListener('change', render);

  // ---- 取り込み・書き出し ----
  const fileInput = h('input', { type: 'file', accept: '.csv,text/csv', style: 'display:none' });
  let importMode = 'replace';
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const csv = await decodeFile(file);
      const res = await api('POST', '/api/whitelist/csv-parse', { csv, base: groupsToRows(global, groups), mode: importMode });
      ({ global, groups } = rowsToGroups(res.rows));
      setWarnings(res.warnings);
      render(); bar.update();
      toast(`CSVから ${res.imported} 行を${importMode === 'merge' ? '追加' : '読み込み'}ました（まだ保存していません）`);
    } catch (e) { toast(e.message, 'error'); }
  });
  const pickRun = () => new Promise((resolve) => {
    const sel = h('select', {}, runs.map((r) => h('option', { value: r.id }, `${fmtDate(r.startedAt)} ・ ${DEVICE[devOf(r)]} ・ ${r.summary ? `${r.summary.targets}要素` : ''}`)));
    const dlg = h('dialog', { class: 'dialog' },
      h('h3', {}, '実行結果の下書きから追加'),
      h('p', {}, '選んだ実行で観測したイベントとパラメータのうち、まだ登録していないものを追加します。毎回付いていたものは必須、一部だけのものは任意になります。'),
      sel,
      h('div', { class: 'dialog-actions', style: 'margin-top:16px' },
        h('button', { class: 'btn', onclick: () => dlg.close('') }, 'キャンセル'),
        h('button', { class: 'btn primary', onclick: () => dlg.close(sel.value) }, '追加')));
    dlg.addEventListener('close', () => { resolve(dlg.returnValue); dlg.remove(); });
    document.body.append(dlg);
    dlg.showModal();
  });
  const addDraft = async () => {
    if (!runs.length) return toast('完了した実行がまだありません。先に監査を実行してください', 'error');
    const runId = await pickRun();
    if (!runId) return;
    try {
      const res = await api('GET', `/api/runs/${runId}/draft-rows`);
      const before = groupsToRows(global, groups);
      const key = (r) => `${r.event}\u0000${r.param}`;
      const have = new Set(before.map(key));
      const add = res.rows.filter((r) => !have.has(key(r)));
      ({ global, groups } = rowsToGroups([...before, ...add]));
      render(); bar.update();
      toast(add.length ? `下書きから ${add.length} 行を追加しました（まだ保存していません）` : '追加するものはありませんでした');
    } catch (e) { toast(e.message, 'error'); }
  };
  const exportCsv = async () => {
    try {
      const text = await api('POST', '/api/whitelist/csv-export', { rows: groupsToRows(global, groups) });
      const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: `whitelist_${p.name}.csv` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) { toast(e.message, 'error'); }
  };
  const menu = h('div', { class: 'menu' });
  const closeMenu = (e) => { if (!menu.contains(e.target)) menu.classList.remove('open'); };
  document.addEventListener('click', closeMenu);
  onLeave(() => document.removeEventListener('click', closeMenu));
  const item = (ic, label, fn) => h('button', { onclick: () => { menu.classList.remove('open'); fn(); } }, icon(ic), label);
  menu.append(
    h('button', { class: 'btn', onclick: () => menu.classList.toggle('open'), 'aria-haspopup': 'true' }, icon('upload'), '取り込み・書き出し'),
    h('div', { class: 'menu-pop' },
      item('spark', '実行結果の下書きから追加…', addDraft),
      h('hr'),
      item('upload', 'CSVを追加（既存に足す）', () => { importMode = 'merge'; fileInput.click(); }),
      item('upload', 'CSVで置き換え', async () => { if (groups.length && !(await confirmDialog({ title: 'CSVで置き換えますか？', body: '今の内容はCSVの内容で置き換わります（保存するまでは元に戻せます）', ok: '置き換える' }))) return; importMode = 'replace'; fileInput.click(); }),
      h('hr'),
      item('download', 'CSVをダウンロード', exportCsv)),
    fileInput);

  const bar = saveBar({
    isDirty: () => current() !== initial,
    onReset: () => { initial = current(); window.dispatchEvent(new HashChangeEvent('hashchange')); },
    onSave: async () => {
      const errs = [...problems().values()].filter((m) => !m.includes('まとめられます'));
      if (errs.length) { toast(`直してから保存してください: ${errs[0]}`, 'error'); return; }
      try {
        const res = await api('PUT', `/api/projects/${p.id}/whitelist`, { enabled: enabled.checked, allowUnlistedParams: allowUnlisted.checked, rows: groupsToRows(global, groups) });
        ({ global, groups } = rowsToGroups(res.rows));
        setWarnings(res.warnings);
        // 警告のあるイベントは開いて見せる
        for (const g of groups) if ([...warnings.keys()].some((k) => k.startsWith(`${g.event}\u0000`))) g.open = true;
        initial = current();
        render();
        await refreshProjects();
        if (warnings.size) toast(`保存しました。ただし ${warnings.size} 件の正規表現は、値によって判定が遅くなるおそれがあります（行に表示）`, 'error');
        else toast('保存しました。次の実行から使われます');
      } catch (e) { toast(e.message, 'error'); }
    },
  });

  root.replaceChildren(
    h('div', { class: 'card' }, h('div', { class: 'card-body spread' },
      h('div', {},
        h('label', { class: 'switch' }, enabled, 'ホワイトリストで照合する'),
        h('div', { class: 'small muted', style: 'margin:4px 0 0 44px' }, 'オフにすると観測のみ（照合なし）。どちらでも、実行のたびに観測結果から下書きを作ります')),
      h('label', { class: 'check' }, allowUnlisted, h('span', {}, '登録外のパラメータをNGにしない', h('div', { class: 'small muted' }, 'イベント名と必須パラメータだけを確かめたいとき'))))),
    h('div', { class: 'card' },
      h('div', { class: 'wl-toolbar' },
        h('div', { class: 'wl-search' }, icon('search'), search),
        counter,
        h('span', { style: 'flex:1' }),
        h('button', { class: 'btn ghost sm', onclick: () => { const anyClosed = groups.some((g) => !g.open); groups.forEach((g) => { g.open = anyClosed; }); render(); } }, 'すべて開く／閉じる'),
        menu,
        h('button', { class: 'btn primary', onclick: () => {
          const g = { id: uid(), event: '', open: true, params: [{ param: '', kind: 'required', values: '' }] };
          groups.unshift(g); search.value = ''; render(); bar.update();
          list.querySelector(`[data-g="${g.id}"]`)?.previousElementSibling?.querySelector('input.ev')?.focus();
        } }, icon('plus'), 'イベントを追加')),
      list),
    h('div', { class: 'small muted' }, 'CSVの列: event, param, kind（required / optional / global、または 必須 / 任意 / 共通）, values。UTF-8 と Shift_JIS（Excelの既定）のどちらも読めます。'));
  render();
  bar.update();
}
