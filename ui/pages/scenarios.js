// シナリオの編集（開閉メニュー・モーダル・スクロールで出る要素を、手順を行ってから押すための設定）
import { h, icon, confirmDialog } from '../lib.js';

const TYPES = [
  ['click', 'クリック'],
  ['hover', 'マウスを乗せる'],
  ['fill', '文字を入力'],
  ['press', 'キーを押す'],
  ['scroll', 'スクロール'],
  ['wait', '待つ'],
  ['waitFor', '表示されるまで待つ'],
];
const NEEDS_SELECTOR = ['click', 'hover', 'fill', 'waitFor'];
const LIMITS = { scenarios: 20, steps: 30 };

const PRESETS = [
  { label: 'メニューやモーダルを開く', scenario: { name: 'メニューを開く', scope: '', steps: [{ type: 'click', selector: '' }] } },
  { label: 'マウスを乗せて開くメニュー', scenario: { name: 'ホバーメニュー', scope: '', steps: [{ type: 'hover', selector: '' }] } },
  { label: '一番下までスクロール（後から出る要素）', scenario: { name: '下までスクロール', scope: '', steps: [{ type: 'scroll' }, { type: 'wait', ms: 1500 }] } },
];

const validSel = (s) => { try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; } };

/**
 * @param {{ initial: any[], onChange: () => void, onTry?: () => void, canTry: boolean }} o
 * @returns {{ el: HTMLElement, get: () => any[], errors: () => string[] }}
 */
export function scenarioEditor({ initial, onChange, onTry, canTry }) {
  let list = (initial || []).map((sc) => ({ name: sc.name || '', scope: sc.scope || '', steps: (sc.steps || []).map((st) => ({ ...st })) }));
  const root = h('div');

  const errorOf = (sc, i) => {
    const out = [];
    if (!sc.name.trim() && sc.steps.length) out.push(`シナリオ${i + 1}: 名前を入れてください`);
    if (sc.scope.trim() && !validSel(sc.scope)) out.push(`シナリオ${i + 1}「${sc.name}」: 範囲がCSSセレクタとして読めません`);
    sc.steps.forEach((st, j) => {
      if (NEEDS_SELECTOR.includes(st.type) && !(st.selector || '').trim()) out.push(`シナリオ${i + 1}「${sc.name}」の手順${j + 1}: 要素のセレクタを入れてください`);
      else if ((st.selector || '').trim() && !validSel(st.selector)) out.push(`シナリオ${i + 1}「${sc.name}」の手順${j + 1}: セレクタとして読めません`);
      if (st.type === 'press' && !/^[A-Za-z0-9+]{1,30}$/.test((st.value || '').trim())) out.push(`シナリオ${i + 1}「${sc.name}」の手順${j + 1}: キー名を入れてください（例: Enter, Escape）`);
      if (st.type === 'wait' && !(Number(st.ms) >= 0 && Number(st.ms) <= 10000)) out.push(`シナリオ${i + 1}「${sc.name}」の手順${j + 1}: 待つ時間は 0〜10000ms です`);
    });
    return out;
  };
  const changed = () => { onChange(); };

  const stepRow = (sc, st, j) => {
    const on = (key, el) => { el.addEventListener('input', () => { st[key] = el.value; markErrors(); changed(); }); return el; };
    const sel = h('select', { 'aria-label': '手順の種類' }, TYPES.map(([v, l]) => h('option', { value: v, selected: st.type === v ? 'selected' : null }, l)));
    sel.addEventListener('change', () => { st.type = sel.value; if (st.type === 'wait' && st.ms === undefined) st.ms = 1000; render(); changed(); });
    const selector = on('selector', h('input', { type: 'text', value: st.selector || '', placeholder: st.type === 'scroll' ? '省略すると一番下まで' : '要素のセレクタ（例: .menu-button）' }));
    const value = on('value', h('input', { type: 'text', value: st.value || '', placeholder: st.type === 'press' ? 'キー名（例: Enter）' : '入力する文字' }));
    const ms = on('ms', h('input', { type: 'number', value: st.ms ?? 1000, min: 0, max: 10000, step: 100, 'aria-label': '待つ時間(ms)' }));
    const fields = st.type === 'wait' ? [ms, h('span', { class: 'small muted' }, 'ミリ秒')]
      : st.type === 'press' ? [h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('div', { style: 'flex:1' }, value), h('div', { style: 'flex:2' }, h('input', { type: 'text', value: st.selector || '', placeholder: '押す先の要素（省略可）', oninput: (e) => { st.selector = e.target.value; markErrors(); changed(); } })))]
      : st.type === 'fill' ? [h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('div', { style: 'flex:2' }, selector), h('div', { style: 'flex:1' }, value))]
      : [selector];
    const row = h('li', { class: 'scn-step', 'data-step': j },
      h('span', { class: 'no' }, j + 1), sel, h('div', {}, ...fields),
      h('div', { class: 'scn-tools' },
        h('button', { type: 'button', class: 'btn ghost sm', title: '上へ', 'aria-label': '上へ', disabled: j === 0, onclick: () => { [sc.steps[j - 1], sc.steps[j]] = [sc.steps[j], sc.steps[j - 1]]; render(); changed(); } }, '↑'),
        h('button', { type: 'button', class: 'btn ghost sm', title: '下へ', 'aria-label': '下へ', disabled: j === sc.steps.length - 1, onclick: () => { [sc.steps[j + 1], sc.steps[j]] = [sc.steps[j], sc.steps[j + 1]]; render(); changed(); } }, '↓'),
        h('button', { type: 'button', class: 'btn ghost sm danger', title: '手順を削除', 'aria-label': '手順を削除', onclick: () => { sc.steps.splice(j, 1); render(); changed(); } }, icon('x'))));
    return row;
  };

  // 入力のたびに、エラー表示だけを更新する（入力欄は作り直さない＝フォーカスを保つ）
  const errBox = h('div');
  const markErrors = () => {
    const all = list.flatMap((sc, i) => errorOf(sc, i));
    errBox.replaceChildren(...(all.length ? [h('div', { class: 'error-box', style: 'margin-top:8px' }, icon('alert'), h('div', {}, all.map((m) => h('div', {}, m))))] : []));
  };

  const card = (sc, i) => h('div', { class: 'scn-card' },
    h('div', { class: 'scn-head' },
      h('div', {}, h('label', {}, '名前'), h('input', { type: 'text', value: sc.name, maxlength: 60, placeholder: '例: ハンバーガーメニューを開く', oninput: (e) => { sc.name = e.target.value; markErrors(); changed(); } })),
      h('div', {}, h('label', {}, '対象にする範囲（任意）'), h('input', { type: 'text', value: sc.scope, placeholder: '例: .modal（空なら新しく出た要素だけ）', oninput: (e) => { sc.scope = e.target.value; markErrors(); changed(); } })),
      h('div', { class: 'scn-tools' },
        h('button', { type: 'button', class: 'btn ghost sm', title: '上へ', 'aria-label': 'シナリオを上へ', disabled: i === 0, onclick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; render(); changed(); } }, '↑'),
        h('button', { type: 'button', class: 'btn ghost sm', title: '下へ', 'aria-label': 'シナリオを下へ', disabled: i === list.length - 1, onclick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; render(); changed(); } }, '↓'),
        h('button', { type: 'button', class: 'btn ghost sm danger', title: 'シナリオを削除', 'aria-label': 'シナリオを削除', onclick: async () => {
          if ((sc.steps.length || sc.name) && !(await confirmDialog({ title: `シナリオ「${sc.name || i + 1}」を削除しますか？`, body: '保存するまでは元に戻せます。', ok: '削除', danger: true }))) return;
          list.splice(i, 1); render(); changed();
        } }, icon('trash')))),
    h('ol', { class: 'scn-steps' }, sc.steps.map((st, j) => stepRow(sc, st, j))),
    h('button', { type: 'button', class: 'btn sm', disabled: sc.steps.length >= LIMITS.steps, onclick: () => { sc.steps.push({ type: 'click', selector: '' }); render(); changed(); root.querySelectorAll('.scn-card')[i]?.querySelector('.scn-step:last-child input')?.focus(); } }, icon('plus'), '手順を追加'));

  const render = () => {
    const presetMenu = h('div', { class: 'menu' });
    const closeMenu = (e) => { if (!presetMenu.contains(e.target)) presetMenu.classList.remove('open'); };
    document.addEventListener('click', closeMenu);
    presetMenu.append(
      h('button', { type: 'button', class: 'btn', disabled: list.length >= LIMITS.scenarios, onclick: (e) => { e.preventDefault(); presetMenu.classList.toggle('open'); } }, icon('plus'), 'シナリオを追加'),
      h('div', { class: 'menu-pop' },
        h('button', { type: 'button', onclick: () => { presetMenu.classList.remove('open'); list.push({ name: '', scope: '', steps: [{ type: 'click', selector: '' }] }); render(); changed(); } }, icon('plus'), '空のシナリオ'),
        h('hr'),
        PRESETS.map((pr) => h('button', { type: 'button', onclick: () => { presetMenu.classList.remove('open'); list.push(JSON.parse(JSON.stringify(pr.scenario))); render(); changed(); } }, icon('spark'), pr.label))));
    root.replaceChildren(
      h('div', { class: 'info', style: 'margin-bottom:12px' }, icon('spark'), h('div', {},
        'ページを開いただけでは押せない要素（開閉メニュー・モーダル・ホバーで出るメニュー・スクロールで読み込まれる要素）は、ここで手順を決めると対象にできます。',
        h('div', { class: 'small muted', style: 'margin-top:4px' }, '「初期表示」の要素（ページを開いた直後に見えているもの）は、シナリオがなくても常に対象です。各シナリオは、手順を行ったあとに新しく押せるようになった要素だけを対象にします（「範囲」を指定した場合は、その中の要素すべて）。手順の途中のクリックでは、GA4のイベントを記録しません。'))),
      ...(list.length ? list.map(card) : [h('div', { class: 'muted', style: 'padding:6px 0 12px' }, 'シナリオはまだありません。')]),
      errBox,
      h('div', { class: 'row', style: 'margin-top:10px' },
        presetMenu,
        h('button', { type: 'button', class: 'btn', disabled: !canTry || !list.length, title: canTry ? '' : '設定を作成してから試せます', onclick: () => onTry && onTry() }, icon('search'), '試す（クリックはしません）'),
        h('span', { class: 'small muted' }, canTry ? '手順を行って、対象になる要素の一覧と画面を確認できます（保存前でも試せます）' : '設定を作成すると、保存前でも試せるようになります')));
    markErrors();
  };

  render();
  return {
    el: root,
    errors: () => list.flatMap((sc, i) => errorOf(sc, i)),
    get: () => list.filter((sc) => sc.name.trim() || sc.steps.length).map((sc) => ({
      name: sc.name.trim(),
      ...(sc.scope.trim() ? { scope: sc.scope.trim() } : {}),
      steps: sc.steps.map((st) => {
        const o = { type: st.type };
        if ((st.selector || '').trim()) o.selector = st.selector.trim();
        if (st.type === 'fill' || st.type === 'press') o.value = st.value ?? '';
        if (st.type === 'wait') o.ms = Number(st.ms);
        return o;
      }),
    })),
  };
}
