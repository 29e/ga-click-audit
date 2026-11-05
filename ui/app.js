// GA Click Audit 管理画面（ビルド不要の素のJS）

// ---------- 小道具 ----------
const $app = document.getElementById('app');

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `エラー (${res.status})`);
  return data;
}

function toast(msg, isErr = false) {
  const el = h('div', { class: isErr ? 'err' : '' }, msg);
  document.getElementById('toast').append(el);
  setTimeout(() => el.remove(), isErr ? 7000 : 3000);
}

const fmtDate = (s) => (s ? new Date(s).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const fmtDur = (a, b) => {
  if (!a || !b) return '';
  const s = Math.round((new Date(b) - new Date(a)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`;
};
const DEVICE = { pc: 'PC', iphone: 'iPhone', android: 'Android' };
const devOf = (r) => r.device || 'pc';
const STATUS = { running: '実行中', done: '完了', error: 'エラー', cancelled: '中止' };
const PHASE = { starting: 'ブラウザを起動中', snapshot: '対象ページを読み込み・撮影中', clicking: 'クリックして送信を記録中', report: 'レポート作成中', done: '完了' };
const counts = (s) => (s ? h('span', { class: 'counts' },
  h('span', { class: 'n-ng' }, `NG ${s.ng}`), h('span', { class: 'n-warn' }, `要確認 ${s.warn}`), h('span', { class: 'n-ok' }, `OK ${s.ok}`)) : '');

let pollTimer = null;
let leaveGuard = null; // 未保存の変更があるときの確認
function clearPage() {
  clearTimeout(pollTimer);
  pollTimer = null;
  leaveGuard = null;
  $app.replaceChildren();
}
window.addEventListener('beforeunload', (e) => { if (leaveGuard && leaveGuard()) { e.preventDefault(); e.returnValue = ''; } });

// ---------- ルーティング ----------
let currentHash = location.hash;
async function route() {
  if (leaveGuard && leaveGuard() && !confirm('保存していない変更があります。移動しますか？')) {
    history.replaceState(null, '', currentHash || '#/');
    return;
  }
  currentHash = location.hash;
  clearPage();
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  try {
    if (!parts.length) await projectsPage();
    else if (parts[0] === 'new') await projectPage(null, 'settings');
    else if (parts[0] === 'p') await projectPage(parts[1], parts[2] || 'runs');
    else if (parts[0] === 'run' && parts[2] === 'diff') await diffPage(parts[1]);
    else $app.append(h('div', { class: 'empty' }, 'ページがありません'));
  } catch (e) {
    $app.append(h('div', { class: 'error-box' }, e.message));
  }
}
window.addEventListener('hashchange', route);

async function refreshIndicator() {
  try {
    const s = await api('GET', '/api/status');
    document.getElementById('running-indicator').textContent = s.running ? '● 監査を実行中' : '';
  } catch { /* 無視 */ }
}
setInterval(refreshIndicator, 3000);
refreshIndicator();

// ---------- 一覧 ----------
async function projectsPage() {
  const projects = await api('GET', '/api/projects');
  $app.append(h('div', { class: 'spread' },
    h('div', {}, h('h1', {}, '監査の設定'), h('div', { class: 'muted small' }, 'ページごとに設定を作り、実行・履歴・ホワイトリストを管理します')),
    h('div', { class: 'row' },
      h('button', { onclick: addDemo }, 'デモを追加'),
      h('a', { class: 'btn primary', href: '#/new' }, '＋ 新しい設定'))));
  if (!projects.length) {
    $app.append(h('div', { class: 'card empty' },
      h('p', {}, 'まだ設定がありません。'),
      h('p', {}, '「デモを追加」で同梱のデモサイトを試すか、「新しい設定」で対象ページを登録してください。')));
    return;
  }
  $app.append(h('div', { class: 'grid', style: 'margin-top:16px' }, projects.map((p) => h('a', { href: `#/p/${p.id}`, style: 'text-decoration:none;color:inherit' },
    h('div', { class: 'card proj-card' },
      h('h3', {}, p.name),
      h('div', { class: 'url' }, p.config.url || ''),
      h('div', { class: 'row small', style: 'margin-top:8px' },
        h('span', { class: 'badge running' }, DEVICE[p.config.device || 'pc']),
        p.config.auth && p.config.auth.basic ? h('span', { class: 'badge running' }, 'Basic認証') : null,
        p.session ? h('span', { class: 'badge running' }, 'ログイン保存済み') : null,
        h('span', { class: 'badge running' }, p.whitelistEnabled ? 'ホワイトリスト照合' : '観測のみ')),
      h('div', { class: 'small', style: 'margin-top:8px' },
        p.lastRun ? [h('span', { class: `badge ${p.lastRun.status}` }, STATUS[p.lastRun.status]), ' ', fmtDate(p.lastRun.startedAt), ' ', counts(p.lastRun.summary)]
          : h('span', { class: 'muted' }, '未実行')))))));
}

async function addDemo() {
  try {
    const p = await api('POST', '/api/projects', { demo: true });
    location.hash = `#/p/${p.id}`;
  } catch (e) { toast(e.message, true); }
}

// ---------- 設定ページ（タブ） ----------
async function projectPage(id, tab) {
  const p = id ? await api('GET', `/api/projects/${id}`) : null;
  $app.append(h('div', { class: 'small' }, h('a', { href: '#/' }, '← 一覧へ')));
  $app.append(h('h1', {}, p ? p.name : '新しい設定'));
  if (p) $app.append(h('div', { class: 'muted small' }, p.config.url));
  if (p) {
    const t = (key, label) => h('a', { href: `#/p/${id}/${key}`, class: tab === key ? 'on' : '' }, label);
    $app.append(h('nav', { class: 'tabs' }, t('runs', '実行・履歴'), t('settings', '設定'), t('whitelist', 'ホワイトリスト')));
  }
  const body = h('div');
  $app.append(body);
  if (tab === 'settings' || !p) settingsTab(body, p);
  else if (tab === 'whitelist') await whitelistTab(body, p);
  else await runsTab(body, p);
}

// ---------- 設定タブ ----------
const lines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

function settingsTab(root, p) {
  const c = (p && p.config) || {};
  const basic = (c.auth && c.auth.basic) || null;
  const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
  const num = (v, min, max) => h('input', { type: 'number', value: v, min, max });

  const f = {
    name: h('input', { type: 'text', value: p ? p.name : '', placeholder: '例: ポータル トップページ' }),
    url: h('input', { type: 'url', value: c.url || '', placeholder: 'https://example.com/' }),
    authOn: h('input', { type: 'checkbox', checked: !!basic }),
    user: h('input', { type: 'text', value: basic ? basic.username : '', autocomplete: 'off' }),
    pass: h('input', { type: 'password', value: '', autocomplete: 'new-password', placeholder: p && p.passwordSet ? '（保存済み。変えるときだけ入力）' : '' }),
    origin: h('input', { type: 'text', value: basic && basic.origin ? basic.origin : '', placeholder: '省略時は対象URLのオリジンだけに送る' }),
    loginUrl: h('input', { type: 'url', value: (c.login && c.login.url) || '', placeholder: '省略時は対象URL' }),
    loginCheck: h('input', { type: 'text', value: (c.login && c.login.checkSelector) || '', placeholder: '例: .user-name, #mypage-link' }),
    loginUrlPattern: h('input', { type: 'text', value: (c.login && c.login.loginUrlPattern) || '', placeholder: '例: /login|id\\.example\\.com' }),
    excludeLogout: h('input', { type: 'checkbox', checked: c.excludeLogout !== false }),
    selector: h('input', { type: 'text', value: (c.targets && c.targets.selector) || 'a, button, [role=button], input[type=submit], input[type=button]' }),
    exclude: h('textarea', {}, ((c.targets && c.targets.exclude) || []).join('\n')),
    max: num((c.targets && c.targets.max) || 100, 1, 1000),
    allowHosts: h('textarea', { placeholder: '例:\nexample.com\ngoogletagmanager.com\ngoogle-analytics.com\nanalytics.google.com' }, ((c.network && c.network.allowHosts) || []).join('\n')),
    stub: h('input', { type: 'checkbox', checked: c.stubNavigation !== false }),
    block: h('input', { type: 'checkbox', checked: c.blockSend !== false }),
    normalRuns: num(c.normalRuns || 1, 1, 10),
    concurrency: num(c.concurrency || 2, 1, 8),
    settle: num(c.settleMs ?? 2000, 0, 30000),
    wait: num(c.waitAfterClickMs ?? 2000, 0, 30000),
    flush: num(c.flushWaitMs ?? 1000, 0, 10000),
    ignore: h('input', { type: 'text', value: (c.ignoreEvents || ['page_view', 'user_engagement', 'session_start', 'first_visit', 'scroll']).join(', ') }),
    dl: h('input', { type: 'text', value: c.dataLayerName || 'dataLayer' }),
    device: h('select', {}, Object.entries(DEVICE).map(([v, l]) => h('option', { value: v, selected: (c.device || 'pc') === v ? 'selected' : null }, l))),
    ua: h('input', { type: 'text', value: c.userAgent || '', placeholder: '空なら端末に合わせたUA' }),
    vw: num((c.viewport && c.viewport.width) || 1280, 320, 3840),
    vh: num((c.viewport && c.viewport.height) || 800, 320, 3000),
    browser: h('select', {}, [['auto', '自動（同梱Chromium → Chrome → Edge）'], ['chrome', 'Google Chrome'], ['msedge', 'Microsoft Edge'], ['chromium', 'Chromium（Playwright同梱）']]
      .map(([v, l]) => h('option', { value: v, selected: (c.browser || 'auto') === v ? 'selected' : null }, l))),
  };
  const authBox = h('div', { class: 'cols' },
    field('ユーザー名', f.user), field('パスワード', f.pass),
    field('認証情報を送る先（任意）', f.origin, '例: https://stg.example.com 。対象ページと別ホストの画像等にも認証が要る場合だけ指定'));
  const syncAuth = () => { authBox.style.display = f.authOn.checked ? '' : 'none'; };
  f.authOn.addEventListener('change', syncAuth);
  syncAuth();

  const snapshot = () => JSON.stringify([...Object.values(f)].map((x) => (x.type === 'checkbox' ? x.checked : x.value)));
  const initial = snapshot();
  leaveGuard = () => snapshot() !== initial;

  const save = async () => {
    const config = {
      url: f.url.value.trim(),
      targets: { selector: f.selector.value.trim(), exclude: lines(f.exclude.value), max: Number(f.max.value) },
      network: { allowHosts: lines(f.allowHosts.value) },
      stubNavigation: f.stub.checked,
      blockSend: f.block.checked,
      normalRuns: Number(f.normalRuns.value),
      concurrency: Number(f.concurrency.value),
      settleMs: Number(f.settle.value),
      waitAfterClickMs: Number(f.wait.value),
      flushWaitMs: Number(f.flush.value),
      ignoreEvents: f.ignore.value.split(',').map((s) => s.trim()).filter(Boolean),
      dataLayerName: f.dl.value.trim() || 'dataLayer',
      viewport: { width: Number(f.vw.value), height: Number(f.vh.value) },
      browser: f.browser.value,
      device: f.device.value,
      login: (f.loginUrl.value.trim() || f.loginCheck.value.trim() || f.loginUrlPattern.value.trim())
        ? { url: f.loginUrl.value.trim() || undefined, checkSelector: f.loginCheck.value.trim() || undefined, loginUrlPattern: f.loginUrlPattern.value.trim() || undefined }
        : undefined,
      excludeLogout: f.excludeLogout.checked,
      userAgent: f.ua.value.trim() || undefined,
      auth: f.authOn.checked ? { basic: { username: f.user.value.trim(), password: f.pass.value, origin: f.origin.value.trim() || undefined } } : undefined,
    };
    if (f.authOn.checked && !config.auth.basic.username) return toast('Basic認証のユーザー名を入れてください', true);
    if (f.authOn.checked && !f.pass.value && !(p && p.passwordSet)) return toast('Basic認証のパスワードを入れてください', true);
    try {
      const saved = p
        ? await api('PUT', `/api/projects/${p.id}`, { name: f.name.value, config })
        : await api('POST', '/api/projects', { name: f.name.value, config });
      leaveGuard = null;
      toast('保存しました');
      location.hash = `#/p/${saved.id}/${p ? 'settings' : 'runs'}`;
      if (p) route();
    } catch (e) { toast(e.message, true); }
  };
  const del = async () => {
    if (!confirm(`「${p.name}」と、その実行履歴をすべて削除します。よろしいですか？`)) return;
    try { await api('DELETE', `/api/projects/${p.id}`); leaveGuard = null; location.hash = '#/'; } catch (e) { toast(e.message, true); }
  };

  root.append(
    h('div', { class: 'card' },
      h('h2', {}, '対象ページ'),
      field('設定の名前', f.name),
      field('URL', f.url, 'クリックを確認したいページ。1つの設定で1ページです'),
      field('端末', f.device, 'UA・画面サイズ・タッチ操作を切り替えます（iPhone も中身は Chrome のエンジンで、見え方を真似ています）。実行時にその回だけ切り替えることもできます'),
      h('label', { class: 'check', style: 'margin-bottom:8px' }, f.authOn, 'Basic認証を使う'),
      authBox,
      h('div', { class: 'muted small' }, 'パスワードはこのPCの data/ フォルダに保存されます（画面には表示しません）。data/ は共有しないでください。')),
    h('div', { class: 'card' },
      h('h2', {}, 'ログイン（ログインが必要なページだけ）'),
      p ? sessionPanel(p) : h('div', { class: 'notice' }, '設定を作成したあとで、ログイン状態を保存できます'),
      h('div', { class: 'cols', style: 'margin-top:12px' },
        field('ログイン中にだけ出る要素（推奨）', f.loginCheck, '実行前にこれがあるか確かめ、無ければ「ログインが切れています」と止めます（CSSセレクタ）'),
        field('ログイン画面のURL（任意）', f.loginUrlPattern, '対象URLを開いてこのURLに飛ばされたらログイン切れとみなします（正規表現）'),
        field('ログイン保存時に最初に開くページ（任意）', f.loginUrl)),
      h('label', { class: 'check' }, f.excludeLogout, 'ログアウト・サインアウトらしい要素はクリックしない（推奨）')),
    h('div', { class: 'card' },
      h('h2', {}, 'クリック対象'),
      field('対象セレクタ', f.selector, 'クリック対象として拾う要素（CSSセレクタ）'),
      field('除外セレクタ（1行に1つ）', f.exclude, '例: .cookie-banner *'),
      field('最大件数', f.max)),
    h('div', { class: 'card' },
      h('h2', {}, '本番サイトでの安全策'),
      field('通信を許可するホスト（1行に1つ。空なら制限なし）', f.allowHosts,
        '広告が載ったページでは必ず指定してください（自動操作での広告表示・クリックは不正トラフィックになります）。対象ページのホストは自動で許可します。GA4送信は宛先に関係なく記録します'),
      h('div', { class: 'row', style: 'gap:20px' },
        h('label', { class: 'check' }, f.block, 'GA4への送信を止める（本番データを汚さない）'),
        h('label', { class: 'check' }, f.stub, 'クリック後の遷移先を空ページに差し替える'))),
    h('details', { class: 'card adv' },
      h('summary', {}, '詳細設定'),
      h('div', { class: 'cols' },
        field('通常モードの回数', f.normalRuns, '遷移で欠損はたまにしか起きないので2〜3回推奨'),
        field('並列数', f.concurrency, '増やすと速くなるが、対象サイトへの負荷も増える'),
        field('読み込み後の待ち時間 (ms)', f.settle, 'GTMの読み込みを待つ'),
        field('クリック後の待ち時間 (ms)', f.wait),
        field('送信を吐き出させた後の待ち時間 (ms)', f.flush, 'GA4のまとめ送信を出させる。0で無効'),
        field('判定から外すイベント（カンマ区切り）', f.ignore),
        field('dataLayer の変数名', f.dl),
        field('使うブラウザ', f.browser),
        field('UAを直接指定（任意）', f.ua, 'アプリ内Webview等で特別なUAが要るとき。端末のUAを上書きします'),
        field('画面幅（PCのみ）', f.vw), field('画面の高さ（PCのみ）', f.vh))),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: save }, p ? '保存' : '作成'),
      p ? h('button', { class: 'danger', onclick: del }, 'この設定を削除') : null));
}

// ---------- ログイン状態の保存 ----------
let sessionPoll = null;
function sessionPanel(p) {
  const box = h('div');
  const render = (st) => {
    clearTimeout(sessionPoll);
    const s = st.session;
    const act = async (method, path, msg) => {
      try { const r = await api(method, `/api/projects/${p.id}/session${path}`, method === 'POST' ? {} : undefined); if (msg) toast(msg); render(r); }
      catch (e) { toast(e.message, true); }
    };
    if (st.capturing) {
      box.replaceChildren(h('div', { class: 'notice' },
        h('b', {}, 'ログイン用のブラウザを開きました。'),
        h('div', {}, '開いたブラウザでいつもどおりログインし（2段階認証もそのまま）、ログイン後の画面が出たら「保存」を押してください。ウィンドウを閉じてしまっても保存できます。30分で自動的に閉じます。'),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'primary', onclick: () => act('POST', '/save', 'ログイン状態を保存しました') }, '保存'),
          h('button', { onclick: () => act('POST', '/cancel', 'キャンセルしました') }, 'キャンセル'))));
      sessionPoll = setTimeout(async () => { if (box.isConnected) render(await api('GET', `/api/projects/${p.id}/session`)); }, 3000);
      return;
    }
    const info = s ? h('div', {},
      h('div', {}, h('span', { class: 'badge ok' }, '保存済み'), ' ', fmtDate(s.savedAt), ` ・ ${DEVICE[s.device] || s.device}で保存 ・ Cookie ${s.cookies} 件`),
      h('div', { class: 'muted small' }, 'ドメイン: ', s.domains.join(', ') || 'なし'),
      h('div', { class: 'muted small' },
        s.earliestExpiry ? `いちばん早く切れるCookieの期限: ${fmtDate(s.earliestExpiry)}` : '期限つきのCookieはありません',
        s.hasSessionCookies ? '（ブラウザを閉じると消える種類のCookieも含みます。サイト側の期限で切れることがあります）' : ''),
      s.device !== (p.config.device || 'pc') ? h('div', { class: 'small', style: 'color:var(--warn)' }, `※ 保存したときの端末（${DEVICE[s.device] || s.device}）と、設定の端末が違います。サイトによってはログインが切れます`) : null)
      : h('div', { class: 'muted' }, 'ログイン状態は保存されていません（ログイン不要のページならこのままでOK）');
    box.replaceChildren(info, h('div', { class: 'row', style: 'margin-top:8px' },
      h('button', { onclick: () => act('POST', '/start') }, s ? 'ブラウザでログインし直して保存' : 'ブラウザでログインして保存'),
      s ? h('button', { class: 'danger', onclick: () => { if (confirm('保存したログイン状態を削除しますか？')) act('DELETE', '', '削除しました'); } }, '削除') : null),
      h('div', { class: 'muted small', style: 'margin-top:6px' }, 'ログイン状態（Cookie等）はこのPCの data/ フォルダに保存されます。パスワードと同じく共有しないでください。ツールはパスワードを保存しません。'));
  };
  render({ session: p.session, capturing: p.capturing });
  return box;
}

// ---------- ホワイトリスト ----------
async function decodeFile(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* Excel の既定は Shift_JIS */ }
  return new TextDecoder('shift_jis').decode(buf);
}

async function whitelistTab(root, p) {
  const data = await api('GET', `/api/projects/${p.id}/whitelist`);
  const runs = (await api('GET', `/api/projects/${p.id}/runs`)).filter((r) => r.status === 'done');
  let rows = data.rows.map((r) => ({ ...r }));
  const enabled = h('input', { type: 'checkbox', checked: data.enabled });
  const allowUnlisted = h('input', { type: 'checkbox', checked: data.allowUnlistedParams });
  const filter = h('input', { type: 'text', placeholder: 'イベント名・パラメータで絞り込み' });
  const tbody = h('tbody');
  let initial = JSON.stringify([rows, data.enabled, data.allowUnlistedParams]);
  const current = () => JSON.stringify([rows, enabled.checked, allowUnlisted.checked]);
  leaveGuard = () => current() !== initial;

  const KIND = [['required', '必須'], ['optional', '任意'], ['global', '共通']];
  const render = () => {
    const q = filter.value.trim().toLowerCase();
    tbody.replaceChildren(...rows.map((r, i) => {
      if (q && !`${r.event} ${r.param}`.toLowerCase().includes(q)) return null;
      const inp = (key, ph) => h('input', { type: 'text', value: r[key], placeholder: ph, oninput: (e) => { r[key] = e.target.value; } });
      return h('tr', {},
        h('td', {}, inp('event', 'イベント名（共通は *）')),
        h('td', {}, inp('param', 'パラメータ名')),
        h('td', {}, h('select', { onchange: (e) => { r.kind = e.target.value; } }, KIND.map(([v, l]) => h('option', { value: v, selected: r.kind === v ? 'selected' : null }, l)))),
        h('td', {}, inp('values', '例: a|b  または  /^https:/')),
        h('td', {}, h('button', { class: 'link', title: '行を削除', onclick: () => { rows.splice(i, 1); render(); } }, '削除')));
    }).filter(Boolean));
    if (!rows.length) tbody.append(h('tr', {}, h('td', { colspan: 5, class: 'muted' }, '行がありません。CSVを取り込むか、実行結果の下書きを追加してください')));
    count.textContent = `${new Set(rows.map((r) => r.event).filter((e) => e && e !== '*')).size} イベント / ${rows.length} 行`;
  };
  const count = h('span', { class: 'muted small' });
  filter.addEventListener('input', render);

  const fileInput = h('input', { type: 'file', accept: '.csv,text/csv', style: 'display:none' });
  let importMode = 'replace';
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const csv = await decodeFile(file);
      const res = await api('POST', '/api/whitelist/csv-parse', { csv, base: rows, mode: importMode });
      rows = res.rows;
      render();
      toast(`CSVから ${res.imported} 行を${importMode === 'merge' ? '追加' : '読み込み'}ました（まだ保存していません）`);
    } catch (e) { toast(e.message, true); }
  });
  const importCsv = (mode) => { importMode = mode; fileInput.click(); };
  const exportCsv = async () => {
    try {
      const text = await api('POST', '/api/whitelist/csv-export', { rows });
      const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: `whitelist_${p.name}.csv` });
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) { toast(e.message, true); }
  };
  const runSel = h('select', {}, runs.map((r) => h('option', { value: r.id }, `${fmtDate(r.startedAt)}  ${DEVICE[devOf(r)]}  ${r.summary ? `（${r.summary.targets}要素）` : ''}`)));
  const addDraft = async () => {
    if (!runSel.value) return;
    try {
      const res = await api('GET', `/api/runs/${runSel.value}/draft-rows`);
      const key = (r) => `${r.event}\u0000${r.param}`;
      const have = new Set(rows.map(key));
      const add = res.rows.filter((r) => !have.has(key(r)));
      rows = rows.concat(add);
      render();
      toast(`下書きから ${add.length} 行を追加しました（まだ保存していません）`);
    } catch (e) { toast(e.message, true); }
  };
  const save = async () => {
    try {
      const res = await api('PUT', `/api/projects/${p.id}/whitelist`, { enabled: enabled.checked, allowUnlistedParams: allowUnlisted.checked, rows });
      rows = res.rows;
      initial = current();
      render();
      toast('保存しました。次回の実行から使われます');
    } catch (e) { toast(e.message, true); }
  };

  root.append(
    h('div', { class: 'card' },
      h('div', { class: 'spread' },
        h('div', {},
          h('label', { class: 'check' }, enabled, h('b', {}, 'ホワイトリストで照合する')),
          h('div', { class: 'muted small' }, 'オフにすると観測のみ（照合なし）。実行のたびに観測結果から下書きを作ります')),
        h('label', { class: 'check small' }, allowUnlisted, '登録外のパラメータをNGにしない')),
    ),
    h('div', { class: 'card' },
      h('div', { class: 'spread', style: 'margin-bottom:8px' },
        h('div', { class: 'row' }, h('div', { style: 'width:260px' }, filter), count),
        h('div', { class: 'row' },
          h('button', { onclick: () => importCsv('replace') }, 'CSVで置き換え'),
          h('button', { onclick: () => importCsv('merge') }, 'CSVを追加'),
          h('button', { onclick: exportCsv }, 'CSVをダウンロード'),
          fileInput)),
      runs.length ? h('div', { class: 'row small', style: 'margin-bottom:8px' }, '実行結果の下書きから追加:', h('div', { style: 'width:280px' }, runSel), h('button', { onclick: addDraft }, '追加')) : null,
      h('div', { class: 'table-wrap' },
        h('table', { class: 'wl-table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'イベント名'), h('th', {}, 'パラメータ'), h('th', { style: 'width:90px' }, '区分'), h('th', {}, '許可する値（任意）'), h('th', { style: 'width:50px' }))),
          tbody)),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { onclick: () => { rows.push({ event: '', param: '', kind: 'required', values: '' }); filter.value = ''; render(); } }, '＋ 行を追加'))),
    h('div', { class: 'muted small', style: 'margin-bottom:12px' },
      'CSVの列: event, param, kind（required/optional/global または 必須/任意/共通）, values。UTF-8 と Shift_JIS（Excelの既定）どちらも読めます。'),
    h('button', { class: 'primary', onclick: save }, '保存'));
  render();
}

// ---------- 実行・履歴 ----------
async function runsTab(root, p) {
  const headed = h('input', { type: 'checkbox' });
  const defaultDev = p.config.device || 'pc';
  const devSel = h('select', { style: 'width:auto' }, Object.entries(DEVICE).map(([v, l]) => h('option', { value: v, selected: v === defaultDev ? 'selected' : null }, v === defaultDev ? `${l}（設定どおり）` : l)));
  const only = h('input', { type: 'text', placeholder: '例: 1,3,5（空ならすべて）' });
  const runBtn = h('button', { class: 'primary' }, '▶ 監査を実行');
  const livePanel = h('div');
  const history = h('div');

  runBtn.addEventListener('click', async () => {
    const nums = only.value.split(/[,\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    runBtn.disabled = true;
    try {
      await api('POST', `/api/projects/${p.id}/runs`, { headed: headed.checked, only: nums.length ? nums : undefined, device: devSel.value });
      toast('監査を開始しました');
      await refresh();
    } catch (e) { toast(e.message, true); runBtn.disabled = false; }
  });

  const refresh = async () => {
    clearTimeout(pollTimer);
    const runs = await api('GET', `/api/projects/${p.id}/runs`);
    const running = runs.find((r) => r.status === 'running');
    runBtn.disabled = !!running;
    livePanel.replaceChildren(running ? liveView(running) : '');
    history.replaceChildren(historyView(runs, refresh));
    if (running) pollTimer = setTimeout(refresh, 1000);
  };

  root.append(
    h('div', { class: 'card' },
      h('div', { class: 'spread' },
        h('div', { class: 'row' }, runBtn,
          h('label', { class: 'row small' }, '端末', devSel),
          h('label', { class: 'check small' }, headed, 'ブラウザを表示して実行'),
          h('div', { class: 'row small' }, '番号で絞る', h('div', { style: 'width:200px' }, only))),
        h('a', { href: `#/p/${p.id}/settings`, class: 'small' }, '設定を変える')),
      livePanel),
    history);
  await refresh();
}

function liveView(r) {
  const pr = r.progress || { phase: 'starting', done: 0, total: 0 };
  const pct = pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
  const logBox = h('div', { class: 'log' }, (r.log || []).join('\n'));
  setTimeout(() => { logBox.scrollTop = logBox.scrollHeight; });
  return h('div', { style: 'margin-top:12px' },
    h('div', { class: 'spread' },
      h('b', {}, `${PHASE[pr.phase] || pr.phase}${pr.total ? `（${pr.done} / ${pr.total}）` : ''}`),
      h('button', { class: 'danger', onclick: async () => { await api('POST', `/api/runs/${r.id}/cancel`, {}); toast('中止を指示しました（今のクリックが終わったら止まります）'); } }, '中止')),
    h('div', { class: 'progress' }, h('div', { style: `width:${pr.phase === 'clicking' || pr.phase === 'report' ? pct : 3}%` })),
    logBox);
}

function historyView(runs, refresh) {
  if (!runs.length) return h('div', { class: 'card empty' }, 'まだ実行していません。「監査を実行」を押してください');
  const done = runs.filter((r) => r.status === 'done');
  return h('div', { class: 'card' },
    h('h2', {}, '実行履歴'),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['開始', '端末', '状態', '結果', '要素数', '所要時間', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, runs.map((r) => {
        const hasPrev = done.some((x) => x.startedAt < r.startedAt && devOf(x) === devOf(r));
        return [
          h('tr', {},
            h('td', {}, fmtDate(r.startedAt)),
            h('td', {}, DEVICE[devOf(r)]),
            h('td', {}, h('span', { class: `badge ${r.status}` }, STATUS[r.status]), r.usedWhitelist ? '' : h('span', { class: 'muted small' }, ' 観測のみ')),
            h('td', {}, counts(r.summary)),
            h('td', {}, r.summary ? r.summary.targets : ''),
            h('td', {}, fmtDur(r.startedAt, r.finishedAt)),
            h('td', { class: 'row', style: 'justify-content:flex-end' },
              r.status === 'done' ? h('a', { class: 'btn', href: `/runs/${r.id}/report`, target: '_blank', rel: 'noopener' }, 'レポート') : null,
              r.status === 'done' && hasPrev ? h('a', { class: 'btn', href: `#/run/${r.id}/diff` }, '前回と比較') : null,
              r.status !== 'running' ? h('button', { class: 'link danger', onclick: async () => {
                if (!confirm('この実行結果を削除しますか？')) return;
                try { await api('DELETE', `/api/runs/${r.id}`); refresh(); } catch (e) { toast(e.message, true); }
              } }, '削除') : null)),
          r.error ? h('tr', {}, h('td', { colspan: 7 }, h('div', { class: 'error-box' }, r.error))) : null,
        ];
      })))));
}

// ---------- 前回との比較 ----------
async function diffPage(runId) {
  const meta = await api('GET', `/api/runs/${runId}`);
  const res = await api('GET', `/api/runs/${runId}/diff`);
  $app.append(h('div', { class: 'small' }, h('a', { href: `#/p/${meta.projectId}/runs` }, `← ${meta.projectName}`)));
  $app.append(h('h1', {}, `前回との比較（${DEVICE[devOf(meta)]}）`));
  if (!res.diff) { $app.append(h('div', { class: 'card empty' }, res.message)); return; }
  const d = res.diff;
  $app.append(h('div', { class: 'card' },
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, '日時'), h('th', {}, '結果'), h('th', {}))),
      h('tbody', {},
        h('tr', {}, h('td', {}, '前回'), h('td', {}, fmtDate(d.before.startedAt)), h('td', {}, counts(d.before.summary)),
          h('td', {}, h('a', { href: `/runs/${res.baseId}/report`, target: '_blank', rel: 'noopener' }, 'レポート'))),
        h('tr', {}, h('td', {}, '今回'), h('td', {}, fmtDate(d.after.startedAt)), h('td', {}, counts(d.after.summary)),
          h('td', {}, h('a', { href: `/runs/${runId}/report`, target: '_blank', rel: 'noopener' }, 'レポート')))))));

  const CHG = { added: ['ok', '新しく出た'], removed: ['ng', '出なくなった'], changed: ['warn', 'パラメータが変化'] };
  $app.append(h('div', { class: 'card' },
    h('h2', {}, 'イベントの変化'),
    d.events.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['イベント', '変化', '増えたパラメータ', '消えたパラメータ', '出した要素数（前回→今回）'].map((t) => h('th', {}, t)))),
      h('tbody', {}, d.events.map((e) => h('tr', {},
        h('td', {}, h('code', {}, e.name)),
        h('td', {}, h('span', { class: `badge ${CHG[e.change][0]}` }, CHG[e.change][1])),
        h('td', {}, e.addedParams.map((x) => h('code', {}, x)).flatMap((x) => [x, ' '])),
        h('td', {}, e.removedParams.map((x) => h('code', {}, x)).flatMap((x) => [x, ' '])),
        h('td', {}, `${e.count[0]} → ${e.count[1]}`))))))
      : h('div', { class: 'muted' }, 'イベント名・パラメータの構成に変化はありません')));

  const SL = { ok: 'OK', warn: '要確認', ng: 'NG' };
  $app.append(h('div', { class: 'card' },
    h('h2', {}, '結果が変わった要素'),
    h('div', { class: 'muted small', style: 'margin-bottom:8px' },
      `要素は位置（セレクタ）で突き合わせています。前回だけにある要素 ${d.unmatched.onlyBefore} 件・今回だけにある要素 ${d.unmatched.onlyAfter} 件は比較の対象外です（記事の入れ替わり等）`),
    d.targets.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['#', '要素', '前回', '今回'].map((t) => h('th', {}, t)))),
      h('tbody', {}, d.targets.map((t) => h('tr', {},
        h('td', {}, t.index),
        h('td', {}, t.text || h('code', {}, t.selector)),
        h('td', {}, h('span', { class: `badge ${t.before.status}` }, SL[t.before.status]), ' ', t.before.events.join(', ') || h('span', { class: 'muted' }, '送信なし')),
        h('td', {}, h('span', { class: `badge ${t.after.status}` }, SL[t.after.status]), ' ', t.after.events.join(', ') || h('span', { class: 'muted' }, '送信なし')))))))
      : h('div', { class: 'muted' }, '結果が変わった要素はありません')));
}

route();
