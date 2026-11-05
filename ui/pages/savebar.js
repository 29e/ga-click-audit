// 未保存の変更があるときに下に出る保存バー（Ctrl/⌘+S でも保存）
import { h, icon, onLeave, setDirtyCheck } from '../lib.js';

export function saveBar({ isDirty, onSave, onReset, label = '保存' }) {
  const saveBtn = h('button', { class: 'btn primary' }, icon('check'), label);
  const bar = h('div', { class: 'savebar', role: 'region', 'aria-label': '保存' }, h('div', {},
    h('span', {}, '保存していない変更があります'),
    onReset ? h('button', { class: 'btn ghost', onclick: () => onReset() }, icon('undo'), '元に戻す') : null,
    saveBtn,
    h('span', { class: 'kbd' }, /Mac/.test(navigator.platform) ? '⌘S' : 'Ctrl+S')));
  let busy = false;
  const save = async () => {
    if (busy) return;
    busy = true; saveBtn.disabled = true;
    try { await onSave(); } finally { busy = false; saveBtn.disabled = false; update(); }
  };
  saveBtn.addEventListener('click', save);
  const update = () => bar.classList.toggle('show', isDirty());
  const key = (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (isDirty()) save(); } };
  document.addEventListener('keydown', key);
  document.addEventListener('input', update, true);
  document.addEventListener('change', update, true);
  onLeave(() => { document.removeEventListener('keydown', key); document.removeEventListener('input', update, true); document.removeEventListener('change', update, true); bar.remove(); });
  setDirtyCheck(isDirty);
  document.body.append(bar);
  return { update, save };
}
