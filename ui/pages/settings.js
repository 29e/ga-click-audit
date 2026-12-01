// 「設定」タブ（新規作成も兼ねる）
import { h, icon, api, toast, confirmDialog, field, setFieldError, refreshProjects, state, DEVICE } from '../lib.js';
import { saveBar } from './savebar.js';
import { sessionPanel } from './session.js';
import { scenarioEditor } from './scenarios.js';
import { showPreview } from './common.js';

const lines = (s) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const DEFAULT_SELECTOR = 'a, button, [role=button], input[type=submit], input[type=button]';
const DEFAULT_IGNORE = ['page_view', 'user_engagement', 'session_start', 'first_visit', 'scroll'];

export function settingsTab(root, p, { groupId = null } = {}) {
  const c = (p && p.config) || {};
  const basic = (c.auth && c.auth.basic) || null;
  const num = (v, min, max, step = 1) => h('input', { type: 'number', value: v, min, max, step });
  const f = {
    name: h('input', { type: 'text', value: p ? p.name : '', placeholder: '例: ポータル トップページ' }),
    group: h('select', {}, h('option', { value: '' }, '未分類'),
      state.groups.map((g) => h('option', { value: g.id, selected: g.id === groupId ? 'selected' : null }, g.name))),
    url: h('input', { type: 'url', value: c.url || '', placeholder: 'https://example.com/' }),
    device: h('div', { class: 'seg', role: 'radiogroup' }),
    authOn: h('input', { type: 'checkbox', checked: !!basic }),
    user: h('input', { type: 'text', value: basic ? basic.username : '', autocomplete: 'off' }),
    pass: h('input', { type: 'password', value: '', autocomplete: 'new-password', placeholder: p && p.passwordSet ? '••••••••（保存済み。変えるときだけ入力）' : '' }),
    origin: h('input', { type: 'text', value: (basic && basic.origin) || '', placeholder: '省略時は対象URLのオリジン' }),
    loginCheck: h('input', { type: 'text', value: (c.login && c.login.checkSelector) || '', placeholder: '例: .user-name' }),
    loginUrlPattern: h('input', { type: 'text', value: (c.login && c.login.loginUrlPattern) || '', placeholder: '例: /login' }),
    loginUrl: h('input', { type: 'url', value: (c.login && c.login.url) || '', placeholder: '省略時は対象URL' }),
    excludeLogout: h('input', { type: 'checkbox', checked: c.excludeLogout !== false }),
    excludeDangerous: h('input', { type: 'checkbox', checked: c.excludeDangerous !== false }),
    iframes: h('input', { type: 'checkbox', checked: c.targets?.iframes !== false }),
    confirmRun: h('input', { type: 'checkbox', checked: c.confirmBeforeRun !== false }),
    allowUnsafe: h('input', { type: 'checkbox', checked: !!(c.network && c.network.allowUnsafeRequests) }),
    selector: h('input', { type: 'text', value: (c.targets && c.targets.selector) || DEFAULT_SELECTOR }),
    exclude: h('textarea', { placeholder: '.cookie-banner *' }, ((c.targets && c.targets.exclude) || []).join('\n')),
    max: num((c.targets && c.targets.max) || 100, 1, 1000),
    allowHosts: h('textarea', { placeholder: 'example.com\ngoogletagmanager.com\ngoogle-analytics.com\nanalytics.google.com' }, ((c.network && c.network.allowHosts) || []).join('\n')),
    block: h('input', { type: 'checkbox', checked: c.blockSend !== false }),
    stub: h('input', { type: 'checkbox', checked: c.stubNavigation !== false }),
    normalRuns: num(c.normalRuns || 1, 1, 10),
    concurrency: num(c.concurrency || 2, 1, 8),
    settle: num(c.settleMs ?? 2000, 0, 30000, 100),
    wait: num(c.waitAfterClickMs ?? 2000, 0, 30000, 100),
    flush: num(c.flushWaitMs ?? 1000, 0, 10000, 100),
    clickWindow: num(c.clickWindowMs ?? 500, 0, 30000, 100),
    ignore: h('input', { type: 'text', value: (c.ignoreEvents || DEFAULT_IGNORE).join(', ') }),
    pageLoad: h('input', { type: 'checkbox', checked: !!c.checkPageLoad }),
    dl: h('input', { type: 'text', value: c.dataLayerName || 'dataLayer' }),
    ua: h('input', { type: 'text', value: c.userAgent || '', placeholder: '空なら端末に合わせたUA' }),
    vw: num((c.viewport && c.viewport.width) || 1280, 320, 3840),
    vh: num((c.viewport && c.viewport.height) || 800, 320, 3000),
    browser: h('select', {}, [['auto', '自動（同梱Chromium → Chrome → Edge）'], ['chrome', 'Google Chrome'], ['msedge', 'Microsoft Edge'], ['chromium', 'Chromium（Playwright同梱）']]
      .map(([v, l]) => h('option', { value: v, selected: (c.browser || 'auto') === v ? 'selected' : null }, l))),
  };

  // 端末（セグメント）
  let device = c.device || 'pc';
  const drawDevice = () => f.device.replaceChildren(...Object.entries(DEVICE).map(([v, l]) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(device === v), class: device === v ? 'on' : '',
    onclick: () => { device = v; drawDevice(); vpBox.style.display = device === 'pc' ? '' : 'none'; bar.update(); } }, icon(v === 'pc' ? 'desktop' : 'phone'), l)));

  const authBox = h('div', { class: 'grid-2', style: 'margin-top:12px' },
    field('ユーザー名', f.user), field('パスワード', f.pass),
    field('認証情報を送る先', f.origin, '対象ページと別のホストにも認証が要るときだけ（例: https://stg.example.com）', { badge: '任意' }));
  const syncAuth = () => { authBox.style.display = f.authOn.checked ? '' : 'none'; };
  f.authOn.addEventListener('change', syncAuth);
  const vpBox = h('div', { class: 'grid-2' }, field('画面幅', f.vw, 'PCのときだけ使います'), field('画面の高さ', f.vh));

  // シナリオ（開閉メニュー・モーダル等を、手順を行ってから押す）
  const scn = scenarioEditor({
    initial: c.scenarios || [],
    canTry: !!p,
    onChange: () => { validate(); bar.update(); },
    onTry: () => {
      const errs = scn.errors();
      if (errs.length) { toast(`直してから試してください: ${errs[0]}`, 'error'); return; }
      showPreview(p, { override: collect().config, title: 'シナリオを試す（クリックはしません）' });
    },
  });
  const collect = () => ({
    name: f.name.value.trim(),
    groupId: f.group.value || null,
    config: {
      url: f.url.value.trim(),
      device,
      userAgent: f.ua.value.trim() || undefined,
      auth: f.authOn.checked ? { basic: { username: f.user.value.trim(), password: f.pass.value, origin: f.origin.value.trim() || undefined } } : undefined,
      login: (f.loginCheck.value.trim() || f.loginUrlPattern.value.trim() || f.loginUrl.value.trim())
        ? { checkSelector: f.loginCheck.value.trim() || undefined, loginUrlPattern: f.loginUrlPattern.value.trim() || undefined, url: f.loginUrl.value.trim() || undefined } : undefined,
      excludeLogout: f.excludeLogout.checked,
      excludeDangerous: f.excludeDangerous.checked,
      confirmBeforeRun: f.confirmRun.checked,
      scenarios: scn.get(),
      targets: { selector: f.selector.value.trim() || DEFAULT_SELECTOR, exclude: lines(f.exclude.value), max: Number(f.max.value), iframes: f.iframes.checked },
      network: { allowHosts: lines(f.allowHosts.value), allowUnsafeRequests: f.allowUnsafe.checked },
      blockSend: f.block.checked,
      stubNavigation: f.stub.checked,
      normalRuns: Number(f.normalRuns.value),
      concurrency: Number(f.concurrency.value),
      settleMs: Number(f.settle.value),
      waitAfterClickMs: Number(f.wait.value),
      flushWaitMs: Number(f.flush.value),
      clickWindowMs: Number(f.clickWindow.value),
      ignoreEvents: f.ignore.value.split(',').map((s) => s.trim()).filter(Boolean),
      checkPageLoad: f.pageLoad.checked,
      dataLayerName: f.dl.value.trim() || 'dataLayer',
      viewport: { width: Number(f.vw.value), height: Number(f.vh.value) },
      browser: f.browser.value,
    },
  });

  // 入力チェック（保存前とその場で）
  const validRe = (s) => { try { new RegExp(s); return true; } catch { return false; } };
  const validSel = (s) => { try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; } };
  const hostWarn = h('div', { class: 'notice', style: 'display:none;margin-bottom:12px' }, icon('alert'),
    h('div', {}, h('b', {}, '通信を許可するホストが空です。'), ' 広告が載ったページでは、自動操作で広告の表示・クリックが発生し、不正トラフィック扱いになるおそれがあります。自社ドメインとGTM/GAのホストだけを入れてください。'));
  const validate = () => {
    let ok = true;
    const err = (input, msg) => { setFieldError(input, msg); if (msg) ok = false; };
    const u = f.url.value.trim();
    err(f.url, !u ? 'URLを入れてください' : !/^https?:\/\/[^/\s]+/.test(u) ? 'http:// か https:// で始まるURLを入れてください' : '');
    err(f.selector, f.selector.value.trim() && !validSel(f.selector.value) ? 'CSSセレクタとして読めません' : '');
    err(f.exclude, lines(f.exclude.value).find((s) => !validSel(s)) ? `読めないセレクタがあります: ${lines(f.exclude.value).find((s) => !validSel(s))}` : '');
    err(f.loginCheck, f.loginCheck.value.trim() && !validSel(f.loginCheck.value) ? 'CSSセレクタとして読めません' : '');
    err(f.loginUrlPattern, f.loginUrlPattern.value.trim() && !validRe(f.loginUrlPattern.value) ? '正規表現として読めません' : '');
    err(f.user, f.authOn.checked && !f.user.value.trim() ? 'ユーザー名を入れてください' : '');
    // 保存済みのパスワードを引き継げるのは、認証の送信先（オリジン）とユーザー名が変わっていないときだけ（サーバー側でも同じ検査をする）
    const destOf = (url, origin) => { try { return new URL(origin || url).origin; } catch { return null; } };
    const saved = !!(p && p.passwordSet && basic);
    const reusable = saved && destOf(u, f.origin.value.trim()) !== null && destOf(u, f.origin.value.trim()) === destOf(c.url, basic.origin) && f.user.value.trim() === basic.username;
    err(f.pass, f.authOn.checked && !f.pass.value && !reusable
      ? (saved ? '対象URL・認証の送信先・ユーザー名を変えたので、パスワードを入れ直してください（保存済みのパスワードは別のホストに送りません）' : 'パスワードを入れてください') : '');
    if (scn.errors().length) ok = false;
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(u);
    hostWarn.style.display = u && !local && !lines(f.allowHosts.value).length ? '' : 'none';
    return ok;
  };
  root.addEventListener('input', validate);

  const snapshot = () => JSON.stringify(collect()) + f.pass.value;
  let initial = snapshot();
  const bar = saveBar({
    isDirty: () => !p || snapshot() !== initial,
    label: p ? '保存' : '作成',
    onReset: p ? () => { initial = snapshot(); window.dispatchEvent(new HashChangeEvent('hashchange')); } : null,
    onSave: async () => {
      if (!validate()) { toast('入力を確かめてください', 'error'); root.querySelector('.field.invalid input, .field.invalid textarea')?.focus(); return; }
      const body = collect();
      try {
        const saved = p ? await api('PUT', `/api/projects/${p.id}`, body) : await api('POST', '/api/projects', body);
        initial = snapshot();
        await refreshProjects();
        toast(p ? '保存しました' : '作成しました');
        for (const w of saved.warnings || []) toast(`注意（${w.field}）: ${w.message}`, 'error');
        if (!p) { location.hash = `#/p/${saved.id}`; } else { location.hash = `#/p/${saved.id}/settings`; window.dispatchEvent(new HashChangeEvent('hashchange')); }
      } catch (e) { toast(e.message, 'error'); }
    },
  });

  const section = (id, title, desc, ...children) => h('section', { class: 'card form-section', id: `sec-${id}` },
    h('div', { class: 'card-head' }, h('div', {}, h('h2', {}, title), desc ? h('div', { class: 'desc' }, desc) : null)),
    h('div', { class: 'card-body' }, children));
  const nav = [['target', '対象ページ'], ['login', 'ログイン'], ['clicks', 'クリック対象'], ['scenario', 'シナリオ'], ['safety', '本番での安全策'], ['advanced', '詳細']];

  root.replaceChildren(h('div', { class: 'form-layout' },
    h('nav', { class: 'form-nav' }, nav.map(([id, l]) => h('a', { href: `#sec-${id}`, onclick: (e) => { e.preventDefault(); document.getElementById(`sec-${id}`).scrollIntoView({ behavior: 'smooth' }); } }, l))),
    h('div', {},
      section('target', '対象ページ', '1つの設定で1ページを監査します',
        h('div', { class: 'grid-2' },
          field('設定の名前', f.name, 'プロジェクトのURL一覧に出る名前'),
          field('プロジェクト', f.group, 'この設定を入れるまとまり（サイトや案件ごと）')),
        field('URL', f.url),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '端末'), f.device,
          h('small', { class: 'field-hint' }, 'UA・画面サイズ・タッチ操作を切り替えます。iPhone も中身は Chrome のエンジンで、見え方を真似ています。実行するときにその回だけ切り替えることもできます')),
        h('label', { class: 'switch', style: 'margin-top:4px' }, f.authOn, 'Basic認証を使う'),
        authBox,
        h('div', { class: 'small muted', style: 'margin-top:8px' }, icon('lock'), ' パスワードはこのPCの data/ フォルダにだけ保存され、画面には表示しません')),
      section('login', 'ログイン', 'ログインが必要なページだけ設定します',
        p ? sessionPanel(p) : h('div', { class: 'info' }, icon('key'), '設定を作成したあとで、ログイン状態を保存できます'),
        h('div', { class: 'grid-2', style: 'margin-top:16px' },
          field('ログイン中にだけ出る要素', f.loginCheck, '実行前にこれがあるか確かめ、無ければ「ログインが切れています」と止めます（CSSセレクタ）', { badge: '推奨' }),
          field('ログイン画面のURL', f.loginUrlPattern, '対象ページを開いてここに飛ばされたらログイン切れとみなします（正規表現）', { badge: '任意' })),
        field('ログイン保存時に最初に開くページ', f.loginUrl, null, { badge: '任意' }),
        h('label', { class: 'check' }, f.excludeLogout, h('span', {}, 'ログアウト・サインアウトらしい要素はクリックしない', h('div', { class: 'small muted' }, '押すとサーバー側でログイン状態が無効になるため（推奨）'))),
        h('label', { class: 'check', style: 'margin-top:10px' }, f.confirmRun, h('span', {}, '実行の前に、クリックする要素の一覧を確認する', h('div', { class: 'small muted' }, 'ログイン状態を保存してあるときだけ。何を押すかを見てから実行できます（推奨）')))),
      section('clicks', 'クリック対象', 'ページ上のどの要素を順にクリックするか',
        field('対象セレクタ', f.selector, 'CSSセレクタ。既定はリンク・ボタン類'),
        field('除外セレクタ', f.exclude, '1行に1つ。例: .cookie-banner *'),
        field('最大件数', f.max),
        h('label', { class: 'check' }, f.iframes, h('span', {}, '同じサイトの iframe の中のリンク・ボタンも対象にする', h('div', { class: 'small muted' }, 'ページの本文が iframe に入っているサイト向け。広告など別のサイトの iframe は対象にしません（既定でオン）'))),
        h('label', { class: 'check' }, f.excludeDangerous, h('span', {}, '退会・解約・削除・購入・注文確定などらしい要素はクリックしない', h('div', { class: 'small muted' }, 'ログイン状態のまま本番のデータを変えてしまわないため（推奨）')))),
      section('scenario', 'シナリオ', '開閉メニュー・モーダル・スクロールで出る要素を、手順を行ってから押す',
        scn.el),
      section('safety', '本番での安全策', '本番サイトのデータや広告に影響を出さないための設定',
        hostWarn,
        field('通信を許可するホスト', f.allowHosts, '1行に1つ。空なら制限なし。対象ページのホストは自動で許可し、GA4送信は宛先に関係なく記録します'),
        h('div', { class: 'grid-2' },
          h('label', { class: 'check' }, f.block, h('span', {}, 'GA4への送信を止める', h('div', { class: 'small muted' }, '捕まえた後に止めるので、本番データを汚しません'))),
          h('label', { class: 'check' }, f.allowUnsafe, h('span', {}, 'GET以外の通信（POST等）も通す', h('div', { class: 'small muted' }, '既定はオフ。クリック後のPOST/PUT/DELETEは遮断し、退会・削除・購入などが実行されるのを防ぎます（GA4送信は対象外）'))),
          h('label', { class: 'check' }, f.stub, h('span', {}, '遷移先を空ページに差し替える', h('div', { class: 'small muted' }, '記事ページや広告主サイトへ実際には移動しません'))))),
      section('advanced', '詳細', null,
        h('div', { class: 'grid-2' },
          field('通常モードの回数', f.normalRuns, '遷移で欠損はたまにしか起きないので2〜3回推奨'),
          field('並列数', f.concurrency, '増やすと速くなるが、対象サイトへの負荷も増える'),
          field('読み込み後の待ち時間 (ms)', f.settle, 'GTMの読み込みを待つ'),
          field('クリック後の待ち時間 (ms)', f.wait),
          field('送信を吐き出させた後の待ち時間 (ms)', f.flush, 'GA4のまとめ送信を出させる。0で無効'),
          field('クリック由来とみなす時間 (ms)', f.clickWindow, 'これより後のカルーセル・タイマー等で送られたイベントは判定外。0で無効'),
          field('使うブラウザ', f.browser)),
        field('判定から外すイベント', f.ignore, 'カンマ区切り'),
        h('label', { class: 'check' }, f.pageLoad, h('span', {}, 'ページを開いたときの送信（page_view など）もチェックする',
          h('div', { class: 'small muted' }, 'クリックとは別に「ページを開いたとき」として、ホワイトリストと GA4 の上限で判定します。page_view は上の「判定から外すイベント」に入っていても判定します。ホワイトリストに page_view が無いと「未登録のイベント」になるので、実行後の下書きから取り込んでください'))),
        h('div', { class: 'small muted' }, 'GA4 360 かどうか（パラメータ値 500 文字・1イベント100個・ユーザープロパティ100個まで）は、プロジェクトのページで選びます。未分類の設定は標準（100 文字・25個・25個）で判定します'),
        h('div', { class: 'grid-2' }, field('dataLayer の変数名', f.dl), field('UAを直接指定', f.ua, 'アプリ内Webview等で特別なUAが要るとき', { badge: '任意' })),
        vpBox),
      p ? h('section', { class: 'card' }, h('div', { class: 'card-body spread' },
        h('div', {}, h('h2', {}, 'この設定を削除'), h('div', { class: 'small muted' }, '実行履歴・ホワイトリスト・保存したログイン状態もすべて消えます')),
        h('button', { class: 'btn danger', onclick: async () => {
          if (!(await confirmDialog({ title: `「${p.name}」を削除しますか？`, body: '実行履歴・ホワイトリスト・保存したログイン状態もすべて削除されます。元に戻せません。', ok: '削除する', danger: true }))) return;
          try { await api('DELETE', `/api/projects/${p.id}`); initial = snapshot(); await refreshProjects(); toast('削除しました'); location.hash = groupId ? `#/g/${groupId}` : '#/g/none'; } catch (e) { toast(e.message, 'error'); }
        } }, icon('trash'), '削除'))) : null)));
  drawDevice();
  syncAuth();
  vpBox.style.display = device === 'pc' ? '' : 'none';
  validate();
  bar.update();
}
