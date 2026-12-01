// サイトの巡回: リンクをたどってページを集め、監査すべきURLパターン（同じ作りのページのまとまり）を洗い出す
import { h, icon, api, toast, confirmDialog, every, onLeave, field, setFieldError, refreshProjects, runStatusChip, fmtDate, fmtDur, fmtSec, DEVICE, state, groupOf, projectsIn } from '../lib.js';
import { crumbs, checkCell, pickableRow } from './common.js';

const lines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

// ---------------- 巡回を始める（と履歴） ----------------

/** from.projectId: この設定を引き継いで巡回 / from.groupId: このプロジェクトに入れる設定を作るために巡回 */
export async function crawlListPage(root, { projectId: fromProjectId, groupId: fromGroupId } = {}) {
  const [crawls, projects] = await Promise.all([api('GET', '/api/crawls'), refreshProjects()]);
  const fromProject = projects.find((p) => p.id === fromProjectId);
  const destGroupId = fromGroupId || (fromProject && groupOf(fromProject)?.id) || '';
  const num = (v, min, max, step = 1) => h('input', { type: 'number', value: v, min, max, step });
  const f = {
    project: h('select', {}, h('option', { value: '' }, '引き継がない（URLだけで巡回）'),
      projects.map((p) => h('option', { value: p.id, selected: p.id === fromProjectId ? 'selected' : null }, `${p.name}（${p.config.url}）`))),
    url: h('input', { type: 'url', placeholder: 'https://example.com/' }),
    group: h('select', {}, h('option', { value: '' }, '未分類'),
      state.groups.map((g) => h('option', { value: g.id, selected: g.id === destGroupId ? 'selected' : null }, g.name))),
    maxPages: num(100, 1, 2000),
    maxDepth: num(5, 0, 20),
    samples: num(3, 1, 20),
    minVariants: num(5, 2, 100),
    include: h('textarea', { placeholder: '^/news/\n^/products/' }),
    exclude: h('textarea', { placeholder: '^/search\n^/api/' }),
    domain: h('input', { type: 'text', placeholder: '例: example.com', autocapitalize: 'off', spellcheck: 'false' }),
    sitemap: h('input', { type: 'checkbox', checked: true }),
    ignoreQuery: h('input', { type: 'checkbox' }),
    concurrency: num(2, 1, 6),
    delay: num(300, 0, 10000, 100),
    verify: num(50, 0, 500),
    loginCheck: h('input', { type: 'text', placeholder: '例: .user-name' }),
    loginUrlPattern: h('input', { type: 'text', placeholder: '例: /login' }),
    loginUrl: h('input', { type: 'url', placeholder: '省略時は開始URL' }),
    device: h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '端末' }),
  };
  // 端末: 引き継ぐ設定があればその端末を初期値にする（手で選んだらそのまま）
  let device = (projects.find((p) => p.id === fromProjectId)?.config.device) || 'pc';
  let deviceTouched = false;
  const drawDevice = () => f.device.replaceChildren(...Object.entries(DEVICE).map(([v, l]) =>
    h('button', { type: 'button', role: 'radio', 'aria-checked': String(device === v), class: device === v ? 'on' : '',
      onclick: () => { device = v; deviceTouched = true; drawDevice(); drawLogin(); } }, icon(v === 'pc' ? 'desktop' : 'phone'), l)));
  const projOf = (id) => projects.find((p) => p.id === id);
  let lastAutoUrl = '';
  const syncProject = () => {
    const p = projOf(f.project.value);
    // URLが空か、前に自動で入れたURLのままなら、引き継ぐ設定のURLに入れ替える
    if (p && (!f.url.value.trim() || f.url.value.trim() === lastAutoUrl)) { f.url.value = p.config.url; lastAutoUrl = p.config.url; }
    if (!deviceTouched) { device = (p && p.config.device) || 'pc'; drawDevice(); }
    inherit.replaceChildren(...(p ? [icon('key'), h('div', {},
      h('b', {}, `「${p.name}」から引き継ぎます: `),
      'クリック対象のセレクタ',
      p.config.auth && p.config.auth.basic ? '・Basic認証' : '',
      p.session ? '・保存したログイン状態' : '',
      p.config.network && p.config.network.allowHosts && p.config.network.allowHosts.length ? '・通信を許可するホスト' : '')] : []));
    inherit.style.display = p ? '' : 'none';
    // ログインの設定は、まだ手で変えていなければ引き継ぐ設定のものに入れ替える
    if (!loginTouched) {
      const l = (p && p.config.login) || {};
      f.loginCheck.value = l.checkSelector || '';
      f.loginUrlPattern.value = l.loginUrlPattern || '';
      f.loginUrl.value = l.url || '';
    }
    drawLogin();
  };
  let loginTouched = false;
  for (const k of ['loginCheck', 'loginUrlPattern', 'loginUrl']) f[k].addEventListener('input', () => { loginTouched = true; });

  // ---- ログイン（この巡回のために保存するログイン状態） ----
  /** { id, capturing, session } 。null ならこの画面ではまだログインしていない */
  let login = null;
  const loginBox = h('div');
  const loginBody = () => ({ url: f.loginUrl.value.trim(), checkSelector: f.loginCheck.value.trim(), loginUrlPattern: f.loginUrlPattern.value.trim() });
  const sessionLine = (s) => h('div', {},
    h('div', { class: 'small muted' }, `${fmtDate(s.savedAt, true)} 保存（${DEVICE[s.device] || s.device}） ・ Cookie ${s.cookies}件 ・ ${s.domains.join(', ') || 'ドメインなし'}`),
    (s.device || 'pc') !== device ? h('div', { class: 'small warn-note' }, icon('alert'), ` ${DEVICE[s.device] || s.device} で保存したログイン状態です。${DEVICE[device]} で巡回するとログインが切れるサイトがあります（ログインし直すと ${DEVICE[device]} で保存します）`) : null);
  async function startLogin() {
    if (!validate()) { toast('先に開始URLなどを直してください', 'error'); return; }
    try {
      if (login) await api('DELETE', `/api/crawl-logins/${login.id}`).catch(() => {});
      login = await api('POST', '/api/crawl-logins', { url: f.url.value.trim(), projectId: f.project.value || undefined, login: loginBody(), device });
    } catch (e) { toast(e.message, 'error'); login = null; }
    drawLogin();
  }
  async function loginAct(path, method = 'POST', msg) {
    try {
      const r = await api(method, `/api/crawl-logins/${login.id}${path}`, method === 'POST' ? {} : undefined);
      login = r.dropped || method === 'DELETE' ? null : r;
      if (msg) toast(msg);
    } catch (e) { toast(e.message, 'error'); if (/見つかりません/.test(e.message)) login = null; }
    drawLogin();
  }
  function drawLogin() {
    const inherited = projOf(f.project.value);
    if (login && login.capturing) {
      loginBox.replaceChildren(h('div', { class: 'info' }, icon('key'), h('div', {},
        h('b', {}, 'ログイン用のブラウザを開きました'),
        h('ol', { style: 'margin:6px 0 10px;padding-left:20px' },
          h('li', {}, '開いたブラウザで、いつもどおりログインする（2段階認証もそのまま）'),
          h('li', {}, 'ログイン後の画面が出たら、下の「保存」を押す')),
        h('div', { class: 'small muted' }, 'ウィンドウを閉じてしまっても保存できます。30分で自動的に閉じます。'),
        h('div', { class: 'row', style: 'margin-top:10px' },
          h('button', { class: 'btn primary', onclick: () => loginAct('/save', 'POST', 'ログイン状態を保存しました') }, icon('check'), '保存'),
          h('button', { class: 'btn', onclick: () => loginAct('/cancel', 'POST', 'キャンセルしました') }, 'キャンセル')))));
      return;
    }
    const btn = (label) => h('button', { class: 'btn', onclick: startLogin }, icon('key'), label);
    if (login && login.session) {
      loginBox.replaceChildren(h('div', { class: 'info' }, icon('key'), h('div', { style: 'flex:1' },
        h('b', {}, 'この巡回のためにログイン状態を保存しました'),
        sessionLine(login.session),
        h('div', { class: 'small muted' }, '巡回に使い、結果から作る監査の設定にも写します。'),
        h('div', { class: 'row', style: 'margin-top:10px' },
          btn('ログインし直して保存'),
          h('button', { class: 'btn ghost danger', onclick: () => loginAct('', 'DELETE', '削除しました') }, icon('trash'), '削除')))));
      return;
    }
    loginBox.replaceChildren(
      inherited && inherited.session
        ? h('div', { class: 'info' }, icon('key'), h('div', {}, h('b', {}, `「${inherited.name}」に保存したログイン状態を使います`), sessionLine(inherited.session)))
        : h('div', { class: 'small muted' }, 'ログイン状態はありません。ログインしないと見られないページは集まりません（ログイン不要のサイトならこのままで大丈夫です）。'),
      h('div', { class: 'row', style: 'margin-top:10px' }, btn(inherited && inherited.session ? '別にログインして保存' : 'ブラウザでログインして保存')));
  }
  // ログイン中は、ブラウザが閉じられたり時間切れになったりしていないか見る
  every(3000, async () => {
    if (!login || !login.capturing) return;
    try { login = await api('GET', `/api/crawl-logins/${login.id}`); } catch { login = null; }
    if (!login || !login.capturing) drawLogin();
  });
  // 巡回を始めずに離れたら、開いたブラウザと保存したログイン状態を捨てる
  onLeave(() => { if (login && !started) api('DELETE', `/api/crawl-logins/${login.id}`).catch(() => {}); });
  let started = false;
  const inherit = h('div', { class: 'info', style: 'display:none;margin-bottom:12px' });
  f.project.addEventListener('change', syncProject);

  const validRe = (s) => { try { new RegExp(s); return true; } catch { return false; } };
  const validate = () => {
    let ok = true;
    const err = (input, msg) => { setFieldError(input, msg); if (msg) ok = false; };
    const u = f.url.value.trim();
    err(f.url, !u ? '開始URLを入れてください' : !/^https?:\/\/[^/\s]+/.test(u) ? 'http:// か https:// で始まるURLを入れてください' : '');
    err(f.domain, domainError(f.domain.value, u));
    for (const t of [f.include, f.exclude]) {
      const bad = lines(t.value).find((s) => !validRe(s));
      err(t, bad ? `正規表現として読めません: ${bad}` : '');
    }
    const lp = f.loginUrlPattern.value.trim();
    err(f.loginUrlPattern, lp && !validRe(lp) ? '正規表現として読めません' : '');
    const lu = f.loginUrl.value.trim();
    err(f.loginUrl, lu && !/^https?:\/\/[^/\s]+/.test(lu) ? 'http:// か https:// で始まるURLを入れてください' : '');
    return ok;
  };

  const startBtn = h('button', { class: 'btn primary lg' }, icon('search'), '巡回を始める');
  startBtn.addEventListener('click', async () => {
    if (!validate()) { toast('入力を確かめてください', 'error'); return; }
    if (login && login.capturing) { toast('ログイン用のブラウザでログインし、「保存」を押してから巡回してください', 'error'); return; }
    startBtn.disabled = true;
    try {
      const m = await api('POST', '/api/crawls', {
        url: f.url.value.trim(),
        projectId: f.project.value || undefined,
        groupId: f.group.value || undefined,
        login: loginBody(),
        loginId: login && login.session ? login.id : undefined,
        device,
        options: {
          maxPages: Number(f.maxPages.value), maxDepth: Number(f.maxDepth.value), samplesPerPattern: Number(f.samples.value),
          minVariants: Number(f.minVariants.value), include: lines(f.include.value), exclude: lines(f.exclude.value),
          sitemap: f.sitemap.checked, ignoreQuery: f.ignoreQuery.checked, concurrency: Number(f.concurrency.value), delayMs: Number(f.delay.value), verifyPages: Number(f.verify.value),
          domain: f.domain.value.trim(),
        },
      });
      started = true;
      toast('巡回を始めました');
      location.hash = `#/crawl/${m.id}`;
    } catch (e) { toast(e.message, 'error'); startBtn.disabled = false; }
  });

  const history = crawls.length ? h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'これまでの巡回'))),
    h('div', { class: 'card-body flush table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['日時', '開始URL', '引き継いだ設定', '状態', h('span', { class: 'num' }, 'パターン'), ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, crawls.map((c) => h('tr', {},
        h('td', { class: 'nowrap' }, fmtDate(c.startedAt)),
        h('td', {}, h('code', {}, c.url)),
        h('td', {}, c.projectName || h('span', { class: 'muted' }, '—')),
        h('td', {}, runStatusChip(c.status)),
        h('td', { class: 'num' }, c.summary ? c.summary.patterns : '—'),
        h('td', { class: 'actions nowrap' },
          h('a', { class: 'btn sm', href: `#/crawl/${c.id}` }, c.status === 'running' ? '進み具合' : '結果を見る'),
          c.status === 'running' ? null : h('button', { class: 'btn sm ghost', title: '削除', 'aria-label': '削除', onclick: async () => {
            if (!(await confirmDialog({ title: 'この巡回の結果を削除しますか？', body: c.url, ok: '削除する', danger: true }))) return;
            try { await api('DELETE', `/api/crawls/${c.id}`); toast('削除しました'); window.dispatchEvent(new HashChangeEvent('hashchange')); } catch (e) { toast(e.message, 'error'); }
          } }, icon('trash'))))))))) : null;

  root.replaceChildren(
    crumbs({ label: 'サイトを巡回' }),
    h('div', { class: 'page-head' }, h('div', {},
      h('h1', {}, 'サイトを巡回'),
      h('div', { class: 'sub' }, 'リンクとサイトマップをたどってページを集め、同じ作りのページを1つのパターンにまとめます。パターンごとに代表のページを1つ監査すれば、サイト全体の抜けを減らせます'))),
    h('div', { class: 'card' },
      h('div', { class: 'card-body' },
        field('設定を引き継ぐ', f.project, 'Basic認証・ログイン状態・端末を、既存の監査の設定から使います', { badge: '任意' }),
        inherit,
        field('開始URL', f.url, 'このURLと同じホストのページをたどります（「巡回の範囲」の対象ドメインで、サブドメインにも広げられます）'),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '端末'), f.device,
          h('small', { class: 'field-hint' }, 'この端末の UA・画面サイズで開きます。スマホだけのページ・メニューを集めるときは iPhone / Android に。結果から作る監査の設定もこの端末になります')),
        field('作った設定を入れるプロジェクト', f.group, '結果から監査の設定を作るとき、このプロジェクトに入れます'))),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, 'ログイン'), h('div', { class: 'desc' }, 'ログインしないと見られないページも集めるときだけ'))),
      h('div', { class: 'card-body' },
        loginBox,
        h('div', { class: 'grid-2', style: 'margin-top:16px' },
          field('ログイン中にだけ出る要素', f.loginCheck, '開始URLを開いたときにこれが無ければ「ログインが切れている」と知らせます（CSSセレクタ）', { badge: '推奨' }),
          field('ログイン画面のURL', f.loginUrlPattern, 'ここに飛ばされたらログイン切れとして知らせます（正規表現）', { badge: '任意' })),
        field('ログイン保存時に最初に開くページ', f.loginUrl, null, { badge: '任意' }),
        h('div', { class: 'small muted' }, icon('lock'), ' ツールはパスワードを保存しません。ログイン後のCookie等だけを、このPCの data/ フォルダに保存します。結果から作る監査の設定にも、このログインの設定と状態を写します'))),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, '巡回の範囲'))),
      h('div', { class: 'card-body' },
        h('div', { class: 'grid-2' },
          field('開くページ数の上限', f.maxPages, '大きなサイトでも、同じ形のページは数件だけ開くので、100〜300で足りることが多いです'),
          field('リンクの深さの上限', f.maxDepth, '開始URLから何回リンクをたどるか'),
          field('1パターンあたり開くページ数', f.samples, '/news/123 のような同じ形のページを、何件まで開いて確かめるか'),
          field('まとめる兄弟の数', f.minVariants, '同じ階層に、同じ形で作りも似たページがこの数以上あれば * にまとめます（例: /blog/hello, /blog/world … → /blog/*）')),
        field('対象ドメイン', f.domain, '入れると、このドメインとサブドメイン（www.〜・shop.〜 など）のリンクもたどります。空なら開始URLと同じホストだけ', { badge: '任意' }),
        h('div', { class: 'grid-2' },
          field('対象にするパス', f.include, '1行に1つ、正規表現。空なら全部。例: ^/news/', { badge: '任意' }),
          field('対象から外すパス', f.exclude, '1行に1つ、正規表現。例: ^/search', { badge: '任意' })),
        h('div', { class: 'grid-2' },
          h('label', { class: 'check' }, f.sitemap, h('span', {}, 'サイトマップも使う', h('div', { class: 'small muted' }, 'robots.txt と /sitemap.xml に載ったURLも数えます（リンクの無いページも見つかる）'))),
          h('label', { class: 'check' }, f.ignoreQuery, h('span', {}, 'クエリ（?以降）を無視する', h('div', { class: 'small muted' }, '?page=2 や ?id=1 で中身が変わらないサイト向け。オフなら ?キー の組み合わせごとに別のパターン')))),
        h('details', { style: 'margin-top:12px' }, h('summary', { class: 'small muted', style: 'cursor:pointer' }, '詳細'),
          h('div', { class: 'grid-2', style: 'margin-top:8px' },
            field('同時に開くページ数', f.concurrency, '増やすと速くなるが、対象サイトへの負荷も増える'),
            field('ページごとの間隔 (ms)', f.delay, '対象サイトへの負荷を抑える'),
            field('代表を確かめるページ数', f.verify, '開くページ数の上限で止まったあと、まだ1ページも開いていないパターン（サイトマップにあるだけのURLなど）の代表を、追加でこの数まで開いて確かめます。もう無いページは代表になりません。0で確かめない'))),
        h('div', { class: 'info', style: 'margin-top:12px' }, icon('shield'), h('div', {},
          '巡回中は GA4 への送信・GTM・広告を読み込まず（ページビューや広告表示を発生させない）、GET 以外の通信も止めます。',
          'ログアウト・退会・削除・購入らしいURLは開きません。クリックはしません。')),
        h('div', { class: 'row', style: 'margin-top:16px;justify-content:flex-end' }, startBtn))),
    history);
  syncProject();
  // プロジェクトから来たときは、そのプロジェクトのURLのオリジンを開始URLの候補にする
  if (fromGroupId && !f.url.value) {
    const u = projectsIn(fromGroupId).map((p) => p.config.url).find(Boolean);
    try { if (u) f.url.value = `${new URL(u).origin}/`; } catch { /* 無視 */ }
  }
  root.addEventListener('input', validate);
}

// ---------------- 巡回の進み具合と結果 ----------------

export async function crawlPage(root, id) {
  let c = await api('GET', `/api/crawls/${id}`);
  const view = h('div');
  root.replaceChildren(view);
  // replaceChildren に null を渡すと「null」という文字が入ってしまうので、取り除く
  const draw = () => view.replaceChildren(...(c.status === 'running' ? running() : c.status === 'done' ? done() : failed()).filter(Boolean));

  const head = (extra) => [
    crumbs({ label: 'サイトを巡回', href: '#/crawl' }, { label: fmtDate(c.startedAt) }),
    h('div', { class: 'page-head' },
      h('div', { style: 'min-width:0' },
        h('h1', {}, '巡回の結果'),
        h('div', { class: 'sub' }, h('code', {}, c.url), ' ・ ', fmtDate(c.startedAt, true), c.finishedAt ? ` ・ 所要 ${fmtDur(c.startedAt, c.finishedAt)}` : ''),
        h('div', { class: 'tags' },
          h('span', { class: 'tag' }, DEVICE[c.device || 'pc']),
          c.projectName ? h('span', { class: 'tag' }, icon('key'), `「${c.projectName}」から引き継ぎ`) : null,
          destTag(),
          c.loginSource ? h('span', { class: 'tag' }, icon('key'), c.loginSource === 'crawl' ? 'ログインして巡回（この巡回で保存）' : 'ログインして巡回（引き継いだ設定の状態）') : null,
          runStatusChip(c.status))),
      h('div', { class: 'head-actions' }, extra, h('a', { class: 'btn', href: '#/crawl' }, icon('chevron', 'flip'), '巡回の一覧')))];

  // 結果から作る設定を入れるプロジェクト（巡回で選んだもの → 引き継いだ設定のプロジェクト → 未分類。サーバーと同じ順）
  const dest = () => state.groups.find((g) => g.id === c.groupId) || groupOf(state.projects.find((p) => p.id === c.projectId)) || null;
  const destName = () => (dest() ? `「${dest().name}」` : '未分類');
  const destTag = () => { const g = dest(); return h('a', { class: 'tag', href: g ? `#/g/${g.id}` : '#/g/none' }, icon('list'), `入れる先: ${g ? g.name : '未分類'}`); };

  const logBox = () => {
    const log = h('pre', { class: 'log' }, (c.log || []).join('\n'));
    setTimeout(() => { log.scrollTop = log.scrollHeight; });
    return log;
  };

  function running() {
    const pr = c.progress || { done: 0, total: c.options.maxPages, discovered: 0 };
    const pct = pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
    return [...head(null), h('div', { class: 'card live' },
      h('div', { class: 'card-head' },
        h('div', {}, h('h2', { class: 'row' }, icon('refresh', 'spin'), '巡回中'), h('div', { class: 'desc' }, `経過 ${fmtSec((Date.now() - new Date(c.startedAt)) / 1000)} ・ 見つけたURL ${pr.discovered}件`)),
        h('button', { class: 'btn danger', onclick: async () => {
          if (!(await confirmDialog({ title: '巡回を中止しますか？', body: '途中までの結果は残りません。', ok: '中止する', danger: true }))) return;
          await api('POST', `/api/crawls/${c.id}/cancel`, {});
          toast('中止を指示しました');
        } }, icon('stop'), '中止')),
      h('div', { class: 'card-body' },
        h('div', { class: 'spread small', style: 'margin-bottom:6px' }, h('span', {}, `${pr.done} / ${pr.total} ページを開きました（上限まで開かずに終わることもあります）`), h('b', {}, `${pct}%`)),
        h('div', { class: 'progress' }, h('div', { style: `width:${pct}%` })),
        h('details', { style: 'margin-top:12px', open: '' }, h('summary', { class: 'small muted', style: 'cursor:pointer' }, 'ログ'), logBox())))];
  }

  function failed() {
    return [...head(null), h('div', { class: 'card' }, h('div', { class: 'card-body' },
      c.error ? h('div', { class: 'error-box', style: 'margin-bottom:12px' }, icon('alert'), c.error) : h('div', { class: 'info', style: 'margin-bottom:12px' }, icon('alert'), '中止しました'),
      h('pre', { class: 'log tall' }, (c.log || []).join('\n') || 'ログはありません')))];
  }

  function done() {
    const r = c.result;
    const pats = r.patterns;
    // サブドメインもたどると、別のホストに同じパターンがありうるので、オリジン＋パターンで選ぶ。ホストが2つ以上なら表示にも出す
    const keyOf = (p) => p.origin + p.pattern;
    const manyHosts = new Set(pats.map((p) => p.origin)).size > 1;
    const labelOf = (p) => (manyHosts ? hostOf(p.origin) : '') + p.pattern;
    const uncovered = pats.filter((p) => !p.projects.length);
    // 既定で選ぶのは、まだ監査の設定が無いパターン
    // まだ1ページも開いていないパターン（代表のURLを確かめていない）は、最初は選ばない
    const picked = new Set(uncovered.filter((p) => p.visited > 0).map(keyOf));
    let onlyUncovered = false;
    const csv = h('div', { class: 'menu' });
    const closeMenu = (e) => { if (!csv.contains(e.target)) csv.classList.remove('open'); };
    document.addEventListener('click', closeMenu);
    onLeave(() => document.removeEventListener('click', closeMenu));
    csv.append(
      h('button', { class: 'btn', onclick: (e) => { e.preventDefault(); csv.classList.toggle('open'); } }, icon('download'), 'CSV'),
      h('div', { class: 'menu-pop' },
        h('a', { class: 'menu-item', href: `/crawls/${c.id}/patterns.csv`, download: '' }, icon('download'), h('span', {}, 'パターンの一覧', h('div', { class: 'small muted' }, '代表のURL・ページ数'))),
        h('a', { class: 'menu-item', href: `/crawls/${c.id}/pages.csv`, download: '' }, icon('download'), h('span', {}, '見つけたURLの一覧', h('div', { class: 'small muted' }, 'URLごとのパターン・HTTPの結果')))));

    const tile = (k, label, ic, n, note) => h('div', { class: `stat ${k}` }, h('div', { class: 'label' }, icon(ic), label), h('div', { class: 'value' }, n), h('div', { class: 'delta' }, note));
    const s = r.stats;
    const countLabel = h('span');
    const createBtn = h('button', { class: 'btn primary' }, icon('plus'), countLabel);
    const tbody = h('tbody');
    const all = h('input', { type: 'checkbox', 'aria-label': 'すべて選ぶ' });
    const sync = () => {
      countLabel.textContent = `選んだ ${picked.size} 件の監査設定を作る`;
      createBtn.disabled = picked.size === 0;
      const shown = pats.filter((p) => !onlyUncovered || !p.projects.length);
      all.checked = shown.length > 0 && shown.every((p) => picked.has(keyOf(p)));
    };
    const rows = () => tbody.replaceChildren(...pats.filter((p) => !onlyUncovered || !p.projects.length).map((p) => {
      const cb = h('input', { type: 'checkbox', checked: picked.has(keyOf(p)), 'aria-label': labelOf(p) });
      cb.addEventListener('change', () => { if (cb.checked) picked.add(keyOf(p)); else picked.delete(keyOf(p)); cb.closest('tr')?.classList.toggle('picked', cb.checked); sync(); });
      return pickableRow(h('tr', { class: picked.has(keyOf(p)) ? 'picked' : '' },
        checkCell(cb),
        h('td', { class: 'pat-cell' },
          h('code', {}, labelOf(p)),
          p.mixed ? h('div', {}, h('span', { class: 'chip st-warn', title: '開いたページどうしの作りが違います。別のテンプレートが混ざっているかもしれません' }, icon('alert'), '作りがばらつく')) : null,
          p.samples.length > 1 ? h('details', { class: 'small' }, h('summary', { class: 'muted', style: 'cursor:pointer' }, '例'),
            h('ul', { style: 'margin:4px 0;padding-left:18px' }, p.samples.map((u) => h('li', {}, h('a', { href: u, target: '_blank', rel: 'noopener' }, u))))) : null),
        h('td', { class: 'num nowrap' }, p.pages, h('div', { class: 'small muted' }, `開いた ${p.visited}`)),
        h('td', { class: 'url-col' },
          p.visited === 0 ? h('div', {}, h('span', { class: 'chip st-warn', title: '巡回でこのパターンのページを1つも開いていません。代表のURLが今もあるか（404 でないか）は確かめていません' }, icon('alert'), '未確認（開いていない）')) : null,
          h('a', { href: p.representative, target: '_blank', rel: 'noopener' }, p.representative),
          p.title ? h('div', { class: 'small muted' }, p.title) : null),
        h('td', { class: 'num' }, p.targets ?? h('span', { class: 'muted', title: 'このパターンのページは開いていません' }, '—')),
        h('td', {}, p.projects.length
          ? p.projects.map((pr) => h('div', {}, h('a', { href: `#/p/${pr.id}` }, icon('check'), ' ', pr.name)))
          : h('span', { class: 'chip st-warn' }, '設定なし'))), cb);
    }));
    all.addEventListener('change', () => {
      for (const p of pats.filter((x) => !onlyUncovered || !x.projects.length)) { if (all.checked) picked.add(keyOf(p)); else picked.delete(keyOf(p)); }
      rows(); sync();
    });
    const filter = h('input', { type: 'checkbox' });
    filter.addEventListener('change', () => { onlyUncovered = filter.checked; rows(); sync(); });

    createBtn.addEventListener('click', async () => {
      const n = picked.size;
      const ok = await confirmDialog({
        title: `${n} 件の監査設定を作りますか？`,
        body: c.projectName
          ? `各パターンの代表のURLで設定を作ります。「${c.projectName}」の設定・ホワイトリスト・保存したログイン状態を写します。`
          : '各パターンの代表のURLで設定を作ります（ほかは既定値。あとで設定画面で変えられます）。広告の載ったサイトでは「通信を許可するホスト」を入れてから実行してください。',
        ok: '作る',
      });
      if (!ok) return;
      createBtn.disabled = true;
      try {
        const res = await api('POST', `/api/crawls/${c.id}/projects`, { patterns: [...picked] });
        await refreshProjects();
        const dg = res.groupId && state.groups.find((g) => g.id === res.groupId);
        const dest = dg ? dg.name : '未分類';
        const sk = res.skipped || [];
        toast(res.created.length
          ? `${res.created.length} 件の設定を「${dest}」に作りました${sk.length ? `（同じURLの設定がすでにある ${sk.length} 件は作りませんでした）` : ''}`
          : `選んだ ${sk.length} 件は、どれも「${dest}」に同じURLの設定がすでにあるので、作りませんでした`, res.created.length ? 'info' : 'error');
        if (sk.length) toast(`作らなかったURL: ${sk.slice(0, 5).map((x) => x.existing === x.pattern ? x.pattern : `${x.pattern}（既存の「${x.existing}」と同じ）`).join('、')}${sk.length > 5 ? ` ほか ${sk.length - 5} 件` : ''}`, 'error');
        for (const note of res.notes || []) toast(note, 'error');
        c = await api('GET', `/api/crawls/${c.id}`);
        draw();
      } catch (e) { toast(e.message, 'error'); createBtn.disabled = false; }
    });

    rows();
    sync();
    return [...head(csv),
      ...r.warnings.map((w) => h('div', { class: 'notice', style: 'margin-bottom:12px' }, icon('alert'), h('div', {}, w))),
      r.stoppedBy === 'maxPages' ? h('div', { class: 'info', style: 'margin-bottom:12px' }, icon('alert'),
        h('div', {}, '開くページ数の上限で止めました。まだ開いていないページがあります（上限を増やして巡回し直すと、パターンが増えることがあります）。')) : null,
      h('div', { class: 'grid-4', style: 'margin-bottom:20px' },
        tile('', 'パターン', 'list', pats.length, '同じ作りのページのまとまり'),
        tile(uncovered.length ? 'warn' : 'ok', '監査の設定が無いパターン', uncovered.length ? 'alert' : 'check', uncovered.length, uncovered.length ? '監査の抜けの候補' : 'すべて設定済み'),
        tile('', '見つけたURL', 'search', s.discovered, s.fromSitemap ? `うちサイトマップ ${s.fromSitemap}件` : 'リンクから'),
        tile('', '開いたページ', 'doc', s.visited, `エラー ${s.errors}件 ・ 安全のため開かなかった ${s.skippedUnsafe}件`)),
      h('div', { class: 'card' },
        h('div', { class: 'card-head' },
          h('div', {}, h('h2', {}, '監査すべきURLパターン'),
            h('div', { class: 'desc' }, ':num は数字、:id は数字を含むID、* は同じ形の別々の語（記事の名前など）。代表のURLは、開いたページのうちクリック対象が最も多いものです')),
          h('label', { class: 'check' }, filter, '設定の無いものだけ表示')),
        h('div', { class: 'card-body flush table-wrap' }, h('table', { class: 'pick-table pattern-table' },
          h('thead', {}, h('tr', {}, checkCell(all, 'th'), h('th', {}, 'パターン'), h('th', { class: 'num nowrap' }, 'ページ'), h('th', { class: 'url-col' }, '代表のURL'), h('th', { class: 'num nowrap', title: 'クリック対象の数' }, '要素'), h('th', { class: 'nowrap' }, '監査の設定'))),
          tbody)),
        h('div', { class: 'card-body spread' },
          h('div', { class: 'small muted' }, c.projectName ? `「${c.projectName}」の設定・ホワイトリスト・ログイン状態を写して作ります` : c.loginSource ? 'URLと、巡回に使ったログインの設定・状態を入れた設定を作ります（ほかは既定値）' : 'URLだけを入れた設定を作ります（あとで設定画面で変えられます）',
            `。入れる先: ${destName()}`),
          createBtn)),
      h('details', { class: 'card' }, h('summary', { class: 'card-body small muted', style: 'cursor:pointer' }, 'ログ'), h('div', { class: 'card-body' }, logBox()))];
  }

  // 巡回中は進み具合を取り直す
  every(1500, async () => {
    if (c.status !== 'running') return;
    try {
      c = await api('GET', `/api/crawls/${id}`);
      draw();
      if (c.status !== 'running') toast(c.status === 'done' ? `巡回が終わりました（パターン ${c.summary.patterns}件）` : c.status === 'error' ? '巡回がエラーで終わりました' : '巡回を中止しました', c.status === 'error' ? 'error' : 'info');
    } catch { /* 一時的な失敗は無視 */ }
  });
  draw();
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

/** 対象ドメインの入力を確かめる（サーバーの normalizeDomain と同じ考え方。広すぎる指定はサーバーが止める） */
function domainError(raw, startUrl) {
  const d = raw.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^(\*\.|\.)+/, '').replace(/\.$/, '');
  if (!d) return '';
  if (!/^[^.\s]+(\.[^.\s]+)+$/.test(d)) return 'example.com のようなドメインを入れてください';
  let host = '';
  try { host = new URL(startUrl).hostname.toLowerCase(); } catch { return ''; }
  return host === d || host.endsWith(`.${d}`) ? '' : `開始URL（${host}）がこのドメインに入っていません`;
}
