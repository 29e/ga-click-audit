// ログイン状態の保存パネル
import { h, icon, api, toast, confirmDialog, fmtDate, every, DEVICE, refreshProjects } from '../lib.js';

export function sessionPanel(p) {
  const box = h('div');
  const render = (st) => {
    const s = st.session;
    const act = async (method, path, msg) => {
      try { const r = await api(method, `/api/projects/${p.id}/session${path}`, method === 'POST' ? {} : undefined); if (msg) toast(msg); render(r); refreshProjects(); }
      catch (e) { toast(e.message, 'error'); }
    };
    if (st.capturing) {
      box.replaceChildren(h('div', { class: 'info' }, icon('key'), h('div', {},
        h('b', {}, 'ログイン用のブラウザを開きました'),
        h('ol', { style: 'margin:6px 0 10px;padding-left:20px' },
          h('li', {}, '開いたブラウザで、いつもどおりログインする（2段階認証もそのまま）'),
          h('li', {}, 'ログイン後の画面が出たら、下の「保存」を押す')),
        h('div', { class: 'small muted' }, 'ウィンドウを閉じてしまっても保存できます。30分で自動的に閉じます。'),
        h('div', { class: 'row', style: 'margin-top:10px' },
          h('button', { class: 'btn primary', onclick: () => act('POST', '/save', 'ログイン状態を保存しました') }, icon('check'), '保存'),
          h('button', { class: 'btn', onclick: () => act('POST', '/cancel', 'キャンセルしました') }, 'キャンセル')))));
      return;
    }
    const expired = s && s.earliestExpiry && new Date(s.earliestExpiry) < new Date();
    box.replaceChildren(
      s ? h('div', { class: expired ? 'notice' : 'info' }, icon(expired ? 'alert' : 'key'), h('div', { style: 'flex:1' },
        h('div', {}, h('b', {}, expired ? 'ログイン状態の期限が切れているかもしれません' : 'ログイン状態を保存済み'), ` ・ ${fmtDate(s.savedAt, true)}（${DEVICE[s.device] || s.device}）`),
        s.dropped && (s.dropped.cookies || s.dropped.origins) ? h('div', { class: 'small muted' }, `対象サイト以外（ログインに使った他サイトなど）の Cookie ${s.dropped.cookies}件・localStorage ${s.dropped.origins}件は、安全のため保存していません`) : null,
        h('div', { class: 'small muted' }, `Cookie ${s.cookies}件 ・ ${s.domains.join(', ') || 'ドメインなし'}`),
        h('div', { class: 'small muted' }, s.earliestExpiry ? `いちばん早く切れるCookie: ${fmtDate(s.earliestExpiry, true)}` : '期限つきのCookieはありません',
          s.hasSessionCookies ? '（サイト側の期限で切れることもあります）' : ''),
        s.device !== (p.config.device || 'pc') ? h('div', { class: 'small', style: 'color:var(--danger)' }, `保存したときの端末（${DEVICE[s.device] || s.device}）と設定の端末が違います。サイトによってはログインが切れます`) : null))
        : h('div', { class: 'small muted' }, 'ログイン状態は保存されていません。ログイン不要のページならこのままで大丈夫です。'),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn', onclick: () => act('POST', '/start') }, icon('key'), s ? 'ログインし直して保存' : 'ブラウザでログインして保存'),
        s ? h('button', { class: 'btn ghost danger', onclick: async () => { if (await confirmDialog({ title: '保存したログイン状態を削除しますか？', ok: '削除', danger: true })) act('DELETE', '', '削除しました'); } }, icon('trash'), '削除') : null),
      h('div', { class: 'small muted', style: 'margin-top:8px' }, 'ツールはパスワードを保存しません。ログイン後のCookie等だけを、このPCの data/ フォルダに保存します（共有しないでください）。'));
  };
  render({ session: p.session, capturing: p.capturing });
  every(3000, async () => {
    if (!box.isConnected) return;
    if (box.querySelector('.info b')?.textContent === 'ログイン用のブラウザを開きました') render(await api('GET', `/api/projects/${p.id}/session`).catch(() => ({ session: p.session, capturing: false })));
  });
  return box;
}
