import type { Browser, BrowserContext, Frame, Page, Route } from 'playwright';
import { stepLabel, type AuditConfig, type ScenarioStep } from './config.js';
import { CLICK_PROBE_JS, ENUMERATE_JS, FLUSH_JS, FRAME_PATH_JS, OVERLAY_JS, PAGE_SIZE_JS, UNFLUSH_JS, initScript } from './browser-scripts.js';
import { parseCollect } from './collect.js';
import { regexTest } from './safe-regex.js';
import { contextOptionsFor } from './devices.js';

export interface Box { x: number; y: number; width: number; height: number }

export interface Target {
  index: number;
  selector: string;
  tag: string;
  text: string;
  href?: string;
  linkTarget?: string;
  box: Box;
  /** ページの表示範囲の外にある（横スライドの先・開閉メニューの中など）。切り抜き画像は撮らない */
  offscreen?: boolean;
  /** シナリオ名（初期表示の要素には無い）。手順を行ってからクリックする */
  scenario?: string;
  /** cfg.scenarios の中の位置 */
  scenarioIndex?: number;
  /** ビューポート上の位置（列挙した時点。シナリオの撮影用） */
  vbox?: Box;
  /** 同じオリジンの iframe の中の要素なら、その iframe のCSSパス（selector は iframe の中のドキュメントでのパス） */
  frame?: string;
}

export type Mode = 'normal' | 'hold';
/** network: ブラウザの通信として観測 / page-hook: ページ内で送信関数が呼ばれたのを観測 */
export type HitSource = 'network' | 'page-hook';

export interface ObservedEvent {
  name: string;
  params: Record<string, string | number>;
  userProps: Record<string, string | number>;
  pageUrl?: string;
  /** クリックからの経過ms */
  t: number;
  sources: HitSource[];
  /** クリックしたページ上で送られたか（false=遷移先ページ由来） */
  onOrigin: boolean;
  /** ignoreEvents に該当 */
  ignored: boolean;
  /**
   * 遷移停止モードで、クリックから時間が経ってからの別のきっかけ（dataLayer の push）の後に送られ、
   * 通常モードでは見られなかったイベント。その「きっかけ」の説明（例: "trEventBe（1058ms）"）。判定には使わない
   */
  lateTrigger?: string;
  /** 要素を押し始める前に送られた（表示計測など。判定には使わない）。judge が判定外に入れるときに付ける */
  beforePress?: boolean;
}

export interface DataLayerEntry { t: number; entry: any }
export interface Navigation { url: string; popup: boolean }

export interface RawHitRecord { url: string; body: string | null; t: number; sources: HitSource[] }

export interface BlockedRequest { method: string; url: string }

/** クリックが届いた先。ok=false は、その要素ではなく on（例: "ul#splide01-list"）で click が起きた */
export interface ClickHit { ok: boolean; on?: string }

export interface RunResult {
  mode: Mode;
  /** 捕まえた送信そのもの（デバッグ用） */
  rawHits: RawHitRecord[];
  error?: string;
  navigations: Navigation[];
  events: ObservedEvent[];
  dataLayer: DataLayerEntry[];
  /** クリックがその要素に届いたか（click が起きなかった・調べられなかったときは無い） */
  clickHit?: ClickHit;
  /** 要素を押し始めた時刻（記録開始からのms。最初の pointerdown / mousedown / touchstart）。これより前の送信はクリック由来でない */
  pressT?: number;
  /** 押す直前に見た要素のリンク先が、一覧を作ったときと違った（新着一覧の入れ替わり等）。押したのは別の要素 */
  targetChanged?: { href: string | null };
  /** 記録中に遮断した GET/HEAD 以外のリクエスト（network.allowUnsafeRequests が false のとき） */
  blockedRequests?: BlockedRequest[];
  /** 遮断した総数（blockedRequests は先頭だけ保存する） */
  blockedCount?: number;
}

export interface RawHit {
  url: string; body: string | null; t: number; sources: Set<HitSource>;
  /** ページ内フックが報告した「クリックしたドキュメントからの送信か」（確実） */
  hookOrigin?: boolean;
  /** 通信から推定した同じ判定（フックで見えなかった送信用） */
  netOrigin?: boolean;
}

/**
 * 本文が読めなかった送信（null）を、同じURLで本文が読めた送信にまとめる。
 * Blob の本文は経路によって片方でしか読めない（route を通らない通信は postData が null、
 * ページ内フックは FormData を読まない）ので、本文の有無だけ違う同じ送信が別々に残り、
 * 「通信に出ていない」の誤検知やイベントの二重計上になるのを防ぐ。URLには連番(_s)が入るので同じURL＝同じ送信
 */
export function mergeBodilessHits(hits: RawHit[]): RawHit[] {
  const withBody = new Map<string, RawHit>();
  for (const h of hits) if (h.body !== null && !withBody.has(h.url)) withBody.set(h.url, h);
  const out: RawHit[] = [];
  for (const h of hits) {
    const to = h.body === null ? withBody.get(h.url) : undefined;
    if (!to) { out.push(h); continue; }
    for (const src of h.sources) to.sources.add(src);
    if (h.hookOrigin !== undefined) to.hookOrigin = !!to.hookOrigin || h.hookOrigin;
    if (to.netOrigin === undefined) to.netOrigin = h.netOrigin;
    to.t = Math.min(to.t, h.t);
  }
  return out;
}

const MARK_COLOR = '#e6194b';

/** ページ内フック（__gaAuditReport）から受け取るデータの上限。監査対象ページ（広告iframe含む）が自由に送れるので Node 側で抑える */
const MAX_STR = 64 * 1024;
const MAX_DL_JSON = 16 * 1024;
const MAX_DL_ENTRIES = 500;
const MAX_HITS = 500;

/**
 * GA4送信の監視・遷移の保留・dataLayerフックを仕込んだブラウザコンテキストを作る。
 * 監視は page ではなく context に付けるので、遷移や別タブをまたいでも記録が消えない。
 */
async function openSession(browser: Browser, cfg: AuditConfig, mode: Mode) {
  const ctx: BrowserContext = await browser.newContext(contextBaseOptions(cfg));
  const state = {
    recording: false,
    /** ページを開くところから GA4 送信だけを記録する（ページを開いたときの送信のチェック用。遷移の保留などはしない） */
    loadCapture: false,
    clickAt: 0,
    mainPage: null as Page | null,
    hits: new Map<string, RawHit>(),
    dataLayer: [] as DataLayerEntry[],
    navigations: [] as Navigation[],
    blocked: [] as BlockedRequest[],
    blockedCount: 0,
    held: [] as Route[],
    /** シナリオの手順を実行中（記録はしないが、副作用のある通信は記録中と同じように遮断する） */
    inSteps: false,
    /** クリックしたドキュメントのID（初期スクリプトが振る）。SPAはURLが変わっても同じドキュメント */
    originDocId: null as string | null,
    /** クリックしたフレーム（iframe の中の要素ならその iframe。メインフレームのときは null） */
    originFrame: null as Frame | null,
    /** クリック元と認める「同じページ」のドキュメントID（クリックしたドキュメントと、iframe をクリックしたときのメインのドキュメント） */
    originDocIds: new Set<string>(),
    /** クリック後にメインタブで新しいドキュメントが読み込まれた回数 */
    docEpoch: 0,
    clickHit: undefined as ClickHit | undefined,
    pressT: undefined as number | undefined,
  };
  cfg.collect.pathPatterns.forEach((p) => new RegExp(p)); // 読めないパターンはここで止める
  // パスは監査対象側が決めるので、時間制限つきで当てる（ReDoS対策）。時間切れは「GA4送信ではない」扱い
  const isCollect = (u: string) => {
    try { const path = new URL(u).pathname.slice(0, 2048); return cfg.collect.pathPatterns.some((p) => regexTest(p, path, 50)); } catch { return false; }
  };
  const addHit = (url: string, body: string | null, source: HitSource, origin: boolean) => {
    if (!state.recording && !state.loadCapture) return;
    if (typeof url !== 'string' || url.length > MAX_STR || (body !== null && (typeof body !== 'string' || body.length > MAX_STR))) return;
    // gtag の送信には連番(_s)が入るので、本当の重複送信は別キーになる。同じキー＝同じ送信を別経路で見たもの
    const key = `${url}\n${body ?? ''}`;
    let h = state.hits.get(key);
    if (!h && state.hits.size >= MAX_HITS) return;
    if (!h) { h = { url, body, t: Date.now() - state.clickAt, sources: new Set() }; state.hits.set(key, h); }
    h.sources.add(source);
    if (source === 'page-hook') h.hookOrigin = !!h.hookOrigin || origin;
    else if (h.netOrigin === undefined) h.netOrigin = origin;
  };
  const netOrigin = (r: import('playwright').Request) => {
    // ページを開いたときの記録では、対象のページのメインフレームから出た送信だけを「このページの送信」とする（広告の iframe 等は除く）
    if (state.loadCapture && !state.recording) { try { return r.frame() === state.mainPage?.mainFrame(); } catch { return false; } }
    let pg: Page | null = null;
    try { pg = r.frame().page(); } catch { /* service worker 等 */ }
    return (pg ? pg === state.mainPage : true) && state.docEpoch === 0;
  };

  // binding は全フレーム（クロスオリジンの広告iframeも）に公開されるので、受け取る値は型・大きさ・件数を検査する。
  // 'hit' はサブフレームや別タブ（popup）からも受けるが、クリック元と同じと認めるのはメインフレームで docId が一致したときだけ
  // （それ以外は「遷移先・別フレーム由来」として扱われ、判定には使われない）。
  // 'dl'（dataLayer）は判定の材料になるので、クリック元のメインタブのメインフレームからだけ受ける。
  await ctx.exposeBinding('__gaAuditReport', (src, p: any) => {
    try {
      if (!p || typeof p !== 'object') return;
      // ページを開いたときの記録中は、送信（hit）だけを受ける。対象のページのメインフレームから出たものだけを「このページの送信」とする
      if (state.loadCapture && !state.recording) {
        if (p.kind !== 'hit' || typeof p.url !== 'string' || !p.url || (p.body != null && typeof p.body !== 'string')) return;
        let main = false;
        try { main = src.page === state.mainPage && src.frame === src.page.mainFrame(); } catch { /* ページが閉じた */ }
        addHit(p.url, p.body ?? null, 'page-hook', main);
        return;
      }
      if (!state.recording) return;
      let isMain = false;
      try { isMain = src.frame === src.page.mainFrame(); } catch { /* ページが閉じた */ }
      // クリックしたフレーム（iframe の中をクリックしたときはその iframe。それ以外はメインフレーム）
      const isClickFrame = state.originFrame ? src.frame === state.originFrame : isMain;
      if (p.kind === 'hit') {
        if (typeof p.url !== 'string' || !p.url) return;
        if (p.body != null && typeof p.body !== 'string') return;
        // 無関係なサブフレーム（広告iframe等）の送信も記録はするが、必ず「クリック元以外」として扱う。
        // 捨てると、その送信が通信としてだけ見えたときにメインタブ由来と推定され、クリックのイベントとして判定されてしまう。
        // クリック元と認めるのは、メインフレームかクリックしたフレームから、クリック時のドキュメントのまま出た送信だけ
        addHit(p.url, p.body ?? null, 'page-hook', (isMain || isClickFrame) && typeof p.docId === 'string' && state.originDocIds.has(p.docId));
      } else if (p.kind === 'dl') {
        if (!isMain && !isClickFrame) return;
        if (src.page !== state.mainPage || state.dataLayer.length >= MAX_DL_ENTRIES) return;
        let json: string | undefined;
        try { json = JSON.stringify(p.entry); } catch { /* 循環参照等 */ }
        const size = json?.length ?? 0;
        const entry = json === undefined ? { __truncated: true, size: 0 } : size > MAX_DL_JSON ? { __truncated: true, size } : p.entry;
        state.dataLayer.push({ t: Date.now() - state.clickAt, entry });
      } else if (p.kind === 'press') {
        // 押し始め（クリックしたタブのクリックしたドキュメントの最初の1件）。'hit' と同じ binding を通るので、順番は送信と前後しない
        if (!isClickFrame || src.page !== state.mainPage || state.pressT !== undefined || p.docId !== state.originDocId) return;
        state.pressT = Date.now() - state.clickAt;
      } else if (p.kind === 'clickHit') {
        // クリックしたタブのクリックしたドキュメントからの最初の1件だけ受ける
        if (!isClickFrame || src.page !== state.mainPage || state.clickHit || p.docId !== state.originDocId || typeof p.ok !== 'boolean') return;
        state.clickHit = { ok: p.ok, ...(!p.ok && typeof p.on === 'string' ? { on: p.on.slice(0, 120) } : {}) };
      }
    } catch { /* 不正な入力で監査全体を止めない */ }
  });
  await ctx.addInitScript({ content: initScript({ patterns: cfg.collect.pathPatterns, dataLayerName: cfg.dataLayerName }) });

  // 対象ページ自身のホストは常に許可する
  const allowHosts = cfg.network.allowHosts ? [...cfg.network.allowHosts, new URL(cfg.url).hostname] : undefined;
  const isAllowedHost = (u: string) => {
    if (!allowHosts) return true;
    let host: string;
    try { host = new URL(u).hostname; } catch { return true; }
    return allowHosts.some((h) => host === h || host.endsWith(`.${h}`));
  };

  // 遷移の保留: クリック後のトップレベル遷移を捕まえ、遷移停止モードでは止めたままにする。
  // 遷移先の応答が返らない限り元のページは生きているので、GTMのタグは最後まで動ける。
  // 通常モードでは stubNavigation で遷移先を空ページに差し替える（実サイトの記事・広告主サイトへ行かない）。
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    let isNav = false;
    let isTop = true;
    let page: Page | null = null;
    try { isNav = req.isNavigationRequest(); } catch { /* service worker 等 */ }
    if (isNav) {
      try { const f = req.frame(); isTop = f.parentFrame() === null; page = f.page(); } catch { /* 新しい別タブの最初の遷移はフレームがまだ無い */ }
    }
    if (state.recording && isNav && isTop) {
      const url = req.url();
      if (!state.navigations.some((n) => n.url === url)) state.navigations.push({ url, popup: page !== state.mainPage });
      if (mode === 'hold') { state.held.push(route); return; }
      if (cfg.stubNavigation) {
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>ga-click-audit stub</title>' });
        return;
      }
    }
    if (!isAllowedHost(req.url())) { await route.abort('blockedbyclient'); return; }
    // 記録中は GA4 送信以外の GET/HEAD 以外のリクエストを遮断する。
    // ログイン状態のまま fetch/XHR の POST 等で退会・削除・購入が実行されるのを防ぐ（遷移の差し替えでは防げない）
    const method = req.method().toUpperCase();
    if ((state.recording || state.inSteps) && !cfg.network.allowUnsafeRequests && method !== 'GET' && method !== 'HEAD' && !isCollect(req.url())) {
      state.blockedCount++;
      if (state.blocked.length < 50) state.blocked.push({ method, url: req.url().slice(0, 2048) });
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.fallback();
  });
  // GA4送信: 記録してから止める（blockSend）か通す
  await ctx.route((u) => isCollect(u.href), async (route) => {
    const r = route.request();
    addHit(r.url(), r.postData(), 'network', netOrigin(r));
    if (cfg.blockSend) await route.fulfill({ status: 204, body: '' });
    else await route.fallback();
  });
  // route をすり抜ける送信（ページ終了間際の beacon など）に備えて request イベントでも拾う
  ctx.on('request', (r) => { if (isCollect(r.url())) addHit(r.url(), r.postData(), 'network', netOrigin(r)); });
  // 別タブの最初の遷移は route を通らないことがあるので、タブが開いた時点で記録する
  // （別タブは元のページを閉じないので、保留しなくても送信は失われない）
  ctx.on('page', (p) => {
    if (!state.recording || p === state.mainPage) return;
    p.waitForURL((u) => u.href !== 'about:blank', { timeout: cfg.waitAfterClickMs, waitUntil: 'commit' })
      .catch(() => {})
      .then(() => {
        const url = p.url();
        if (!state.navigations.some((n) => n.url === url)) state.navigations.push({ url, popup: true });
      });
  });

  const page = await ctx.newPage();
  state.mainPage = page;
  page.on('domcontentloaded', () => { if (state.recording) state.docEpoch++; });

  const close = async () => {
    for (const r of state.held) await r.abort().catch(() => {});
    await ctx.close().catch(() => {});
  };
  return { ctx, page, state, close };
}

export class PageLoadError extends Error {}

/** 端末・Basic認証・ログイン状態をまとめたコンテキストの設定（監査とログイン保存で共通） */
export function contextBaseOptions(cfg: AuditConfig, opts: { withSession?: boolean } = {}) {
  const basic = cfg.auth?.basic;
  return {
    ...contextOptionsFor(cfg),
    locale: cfg.locale,
    // Basic認証: 対象URLのオリジン（または指定したオリジン）にだけ認証情報を送る
    httpCredentials: basic ? { username: basic.username, password: basic.password, origin: basic.origin || new URL(cfg.url).origin } : undefined,
    storageState: opts.withSession === false ? undefined : cfg.storageState,
  };
}

/** ログインが必要な設定なら、ログインできているかを確かめる */
async function checkLogin(page: Page, cfg: AuditConfig) {
  const login = cfg.login;
  if (!login?.checkSelector && !login?.loginUrlPattern) return;
  const fail = (why: string) => new PageLoadError(cfg.storageState
    ? `ログインが切れています（${why}）。設定画面の「ブラウザでログインして保存」をやり直してください`
    : `ログインしていません（${why}）。設定画面の「ブラウザでログインして保存」でログイン状態を保存してください`);
  if (login.loginUrlPattern) {
    try { new RegExp(login.loginUrlPattern); } catch { throw new PageLoadError(`「ログイン画面のURL」の正規表現が正しくありません: ${login.loginUrlPattern}`); }
    // URL は監査対象側（リダイレクト先）が決めるので時間制限つきで当てる（ReDoS対策）
    let hit: boolean;
    try { hit = regexTest(login.loginUrlPattern, page.url().slice(0, 2048)); } catch (e: any) { throw new PageLoadError(`「ログイン画面のURL」: ${e.message}`); }
    if (hit) throw fail(`ログイン画面 ${page.url()} に移動しました`);
  }
  if (login.checkSelector) {
    const ok = await page.locator(login.checkSelector).first().waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false);
    if (!ok) throw fail(`ログイン中に出るはずの要素 ${login.checkSelector} がありません`);
  }
}

async function gotoAndSettle(page: Page, cfg: AuditConfig) {
  const authError = () => new PageLoadError(cfg.auth?.basic
    ? 'Basic認証に失敗しました（401）。ユーザー名・パスワード・送信先オリジンを確認してください'
    : 'このページはBasic認証が必要です（401）。設定で認証情報を入れてください');
  let res;
  try {
    res = await page.goto(cfg.url, { waitUntil: 'load', timeout: 30_000 });
  } catch (e: any) {
    // Google Chrome / Edge（channel 指定）は、認証情報なしの 401 を応答として返さず、この例外にする（Playwright の Chromium は 401 を返す）
    if (/ERR_INVALID_AUTH_CREDENTIALS/.test(String(e?.message))) throw authError();
    throw e;
  }
  const status = res?.status() ?? 0;
  if (status === 401) throw authError();
  if (status >= 400) throw new PageLoadError(`ページを開けませんでした（HTTP ${status}）: ${cfg.url}`);
  await page.waitForTimeout(cfg.settleMs);
  await checkLogin(page, cfg);
}

export interface SkippedElement { reason: string; tag: string; text: string; href?: string }

export interface ScenarioInfo {
  name: string;
  /** cfg.scenarios の中の位置 */
  index: number;
  /** この手順のあとに対象になった要素の数 */
  targets: number;
  /** 手順を行ったあとの画面（ビューポート。番号つき） */
  overview?: Buffer;
  /** 手順が失敗したときの理由（この場合そのシナリオの要素は対象にならない） */
  error?: string;
  skipped: SkippedElement[];
}

export interface Snapshot {
  targets: Target[];
  /** 全要素に番号を振った全体図(JPEG)。初期表示 */
  overview: Buffer;
  /** 要素ごとの切り抜き(JPEG) */
  crops: Map<number, Buffer>;
  /** ページを開いてから落ち着くまでに出た GA4 送信（pageLoad を指定したときだけ） */
  pageLoad?: { events: ObservedEvent[]; rawHits: RawHitRecord[] };
  pageSize: { width: number; height: number };
  /** 初期表示で、安全のためクリックしないことにした要素 */
  skipped: SkippedElement[];
  scenarios: ScenarioInfo[];
}

class ScenarioStepError extends Error {}

/** シナリオの手順を順に行う。失敗したら「手順◯（種類 セレクタ）に失敗」と分かる例外にする */
export async function runSteps(page: Page, steps: ScenarioStep[]) {
  for (const [i, st] of steps.entries()) {
    const where = `手順${i + 1}（${stepLabel(st.type)}${st.selector ? ` ${st.selector}` : ''}）`;
    try {
      const loc = st.selector ? page.locator(st.selector).first() : null;
      switch (st.type) {
        case 'click': await loc!.click({ timeout: 8_000, noWaitAfter: true }); break;
        case 'hover': await loc!.hover({ timeout: 8_000 }); break;
        case 'fill': await loc!.fill(st.value ?? '', { timeout: 8_000 }); break;
        case 'press': if (loc) await loc.press(st.value!, { timeout: 8_000 }); else await page.keyboard.press(st.value!); break;
        case 'scroll':
          if (loc) await loc.scrollIntoViewIfNeeded({ timeout: 8_000 });
          else await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
          break;
        case 'wait': await page.waitForTimeout(st.ms ?? 500); break;
        case 'waitFor': await loc!.waitFor({ state: 'visible', timeout: 8_000 }); break;
      }
    } catch (e: any) {
      throw new ScenarioStepError(`${where}に失敗しました: ${String(e?.message ?? e).split('\n')[0]}`);
    }
    // 開閉・アニメーションが落ち着くのを少し待つ（待つ手順以外）
    if (st.type !== 'wait') await page.waitForTimeout(300);
  }
}

/** 同じオリジンの iframe（直下のものだけ。about:blank・srcdoc・広告など別オリジンは除く） */
function sameOriginFrames(page: Page): Frame[] {
  let origin: string;
  try { origin = new URL(page.url()).origin; } catch { return []; }
  return page.mainFrame().childFrames().filter((f) => { try { return new URL(f.url()).origin === origin; } catch { return false; } });
}

/** 取り込む iframe の数の上限 */
const MAX_FRAMES = 10;

async function enumerate(page: Page, cfg: AuditConfig, extra: { scope?: string; known?: string[] } = {}) {
  const args = { ...cfg.targets, excludeLogout: cfg.excludeLogout, excludeDangerous: cfg.excludeDangerous, ...extra };
  const res: { targets: Omit<Target, 'index'>[]; skipped: SkippedElement[] } = await page.evaluate(`(${ENUMERATE_JS})(${JSON.stringify(args)})`);
  // 初期表示だけ、同じオリジンの iframe の中も対象にする（シナリオは手順を行ったあとのメインのページだけ）
  if (cfg.targets.iframes && !extra.scope && !extra.known) {
    for (const f of sameOriginFrames(page).slice(0, MAX_FRAMES)) {
      const remaining = cfg.targets.max - res.targets.length;
      if (remaining <= 0) break;
      try {
        const el = await f.frameElement();
        // iframe 自身の、ページ上の位置・CSSパス・見えているか（見えない iframe の中は押せない）
        // （ブラウザ内のコードは文字列で持つ方針なので、要素はいったん window に置いてから渡す）
        await el.evaluate((e) => { (window as any).__gaAuditFrameEl = e; }).catch(() => {});
        const info: { path: string; visible: boolean; x: number; y: number; vx: number; vy: number } = await page.evaluate(`((el) => {
          delete window.__gaAuditFrameEl;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          const cx = r.left + el.clientLeft, cy = r.top + el.clientTop;
          return { path: (${FRAME_PATH_JS})(el), visible: r.width >= 1 && r.height >= 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0,
            x: cx + scrollX, y: cy + scrollY, vx: cx, vy: cy };
        })(window.__gaAuditFrameEl)`);
        if (!info.visible) continue;
        const inner: typeof res = await f.evaluate(`(${ENUMERATE_JS})(${JSON.stringify({ ...args, max: remaining })})`);
        for (const t of inner.targets) {
          // 位置は iframe の中の座標なので、ページの座標に直す（全体図・切り抜きはページ上の位置で描く）
          const vb = t.vbox ?? { x: 0, y: 0, width: t.box.width, height: t.box.height };
          res.targets.push({ ...t, frame: info.path,
            box: { x: info.x + vb.x, y: info.y + vb.y, width: vb.width, height: vb.height },
            vbox: { x: info.vx + vb.x, y: info.vy + vb.y, width: vb.width, height: vb.height } });
        }
        res.skipped.push(...inner.skipped.slice(0, Math.max(0, 100 - res.skipped.length)));
      } catch { /* 読み込み中に消えた iframe などは飛ばす */ }
    }
  }
  return res;
}

/** ビューポートの中で、要素の周りを切り抜く（固定表示・スクロール後の要素でも位置がずれない）。画面の外ならそう伝える */
async function cropInViewport(page: Page, t: Target): Promise<Buffer | null> {
  const vp = page.viewportSize();
  if (!vp) return null;
  try {
    const loc = page.locator(t.selector).first();
    await loc.scrollIntoViewIfNeeded({ timeout: 3_000 });
    const r: Box = await loc.evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; });
    if (r.x + r.width <= 0 || r.y + r.height <= 0 || r.x >= vp.width || r.y >= vp.height) return null;
    await page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ fixed: true, marks: [{ ...r, label: `#${t.index}`, color: MARK_COLOR }] })})`);
    const pad = 160;
    const x = Math.max(0, Math.floor(r.x - pad));
    const y = Math.max(0, Math.floor(r.y - pad));
    const clip = { x, y, width: Math.min(vp.width - x, Math.ceil(r.width + pad * 2)), height: Math.min(vp.height - y, Math.ceil(r.height + pad * 2)) };
    if (clip.width < 1 || clip.height < 1) return null;
    return await page.screenshot({ clip, type: 'jpeg', quality: 85, scale: 'css' });
  } catch { return null; }
}

/**
 * クリック対象を集め、印付きのキャプチャを撮る（クリック前の状態）。
 * 初期表示に加えて、シナリオごとに「手順を行ったあとの画面」からも集める。
 * crops=false なら切り抜きは撮らない（実行前の確認用。速い）。
 */
export async function snapshot(browser: Browser, cfg: AuditConfig, opts: { crops?: boolean; pageLoad?: boolean } = {}): Promise<Snapshot> {
  const withCrops = opts.crops !== false;
  const s = await openSession(browser, cfg, 'hold');
  let pageLoad: Snapshot['pageLoad'];
  let targets: Target[];
  let overview: Buffer;
  const crops = new Map<number, Buffer>();
  let pageSize: { width: number; height: number };
  let skipped: SkippedElement[];
  try {
    if (opts.pageLoad) { s.state.loadCapture = true; s.state.clickAt = Date.now(); }
    await gotoAndSettle(s.page, cfg);
    if (opts.pageLoad) {
      // gtag は送信をためてからまとめて送るので、ページが隠れた合図で吐き出させてから締める（クリックの前と同じ手順）
      if (cfg.flushWaitMs > 0) {
        await s.page.evaluate(`(${FLUSH_JS})()`).catch(() => {});
        await s.page.waitForTimeout(cfg.flushWaitMs);
        await s.page.evaluate(`(${UNFLUSH_JS})()`).catch(() => {});
      }
      s.state.loadCapture = false;
      // page_view を見るための記録なので、判定から外すイベントに入っていても page_view は判定する
      // page_view には、ページのURL・題名・参照元（page_location / page_title / page_referrer）も足して判定する
      pageLoad = buildEvents(s.state.hits, cfg, { isIgnored: (n) => n !== 'page_view' && cfg.ignoreEvents.includes(n), pageFields: true });
      s.state.hits.clear();
    }
    const found = await enumerate(s.page, cfg);
    skipped = found.skipped;
    targets = found.targets.map((t, i) => ({ ...t, index: i + 1 }));
    pageSize = await s.page.evaluate(`(${PAGE_SIZE_JS})()`);

    const mark = (t: Target) => ({ ...t.box, label: `#${t.index}`, color: MARK_COLOR });
    await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: targets.map(mark) })})`);
    overview = await s.page.screenshot({ fullPage: true, type: 'jpeg', quality: 80, scale: 'css' });

    const pad = 160;
    for (const t of targets) {
      // 要素がページの表示範囲の外にあると切り抜けない（スマホ幅の横スライド等）。そのときは画像なしで続ける
      const inside = t.box.x < pageSize.width && t.box.y < pageSize.height && t.box.x + t.box.width > 0 && t.box.y + t.box.height > 0;
      const x = Math.max(0, Math.floor(t.box.x - pad));
      const y = Math.max(0, Math.floor(t.box.y - pad));
      const clip = {
        x, y,
        width: Math.min(pageSize.width - x, Math.ceil(t.box.width + pad * 2)),
        height: Math.min(pageSize.height - y, Math.ceil(t.box.height + pad * 2)),
      };
      if (!inside || clip.width < 1 || clip.height < 1) { t.offscreen = true; continue; }
      if (!withCrops) continue;
      await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: [mark(t)] })})`);
      crops.set(t.index, await s.page.screenshot({ fullPage: true, clip, type: 'jpeg', quality: 85, scale: 'css' }));
    }
    await s.page.evaluate(`(${OVERLAY_JS})(null)`);
  } finally {
    await s.close();
  }

  // ---- シナリオ ----
  const scenarios: ScenarioInfo[] = [];
  const known = targets.map((t) => t.selector);
  for (const [si, sc] of (cfg.scenarios ?? []).entries()) {
    const info: ScenarioInfo = { name: sc.name, index: si, targets: 0, skipped: [] };
    scenarios.push(info);
    const ss = await openSession(browser, cfg, 'hold');
    try {
      await gotoAndSettle(ss.page, cfg);
      ss.state.inSteps = true;
      try { await runSteps(ss.page, sc.steps); } finally { ss.state.inSteps = false; }
      const found = await enumerate(ss.page, cfg, { scope: sc.scope, known });
      info.skipped = found.skipped;
      const mine: Target[] = found.targets.map((t, i) => ({ ...t, index: targets.length + 1 + i, scenario: sc.name, scenarioIndex: si }));
      // 画面（ビューポート）に番号つきで撮る。固定表示の要素（モーダル等）でも位置がずれない
      const vp = ss.page.viewportSize();
      const inView = mine.filter((t) => t.vbox && vp && t.vbox.x < vp.width && t.vbox.y < vp.height && t.vbox.x + t.vbox.width > 0 && t.vbox.y + t.vbox.height > 0);
      await ss.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ fixed: true, marks: inView.map((t) => ({ ...t.vbox, label: `#${t.index}`, color: MARK_COLOR })) })})`);
      info.overview = await ss.page.screenshot({ type: 'jpeg', quality: 80, scale: 'css' });
      await ss.page.evaluate(`(${OVERLAY_JS})(null)`);
      for (const t of mine) {
        if (!withCrops) continue;
        const c = await cropInViewport(ss.page, t);
        if (c) crops.set(t.index, c); else t.offscreen = true;
      }
      info.targets = mine.length;
      targets = targets.concat(mine);
    } catch (e: any) {
      info.error = String(e?.message ?? e).split('\n')[0];
    } finally {
      await ss.close();
    }
  }
  return { targets, overview, crops, pageSize, skipped, scenarios, ...(pageLoad ? { pageLoad } : {}) };
}

/** 1要素を1回クリックして、その間に出たGA4送信とdataLayerを集める */
export async function runOnce(browser: Browser, cfg: AuditConfig, target: Target, mode: Mode): Promise<RunResult> {
  const s = await openSession(browser, cfg, mode);
  let error: string | undefined;
  let targetChanged: RunResult['targetChanged'];
  try {
    await gotoAndSettle(s.page, cfg);
    if (target.scenarioIndex !== undefined) {
      // シナリオの要素は、手順を行って画面を同じ状態にしてからクリックする
      const sc = cfg.scenarios?.[target.scenarioIndex];
      if (!sc) throw new Error('シナリオが見つかりません（設定が変わった可能性があります）');
      s.state.inSteps = true;
      try { await runSteps(s.page, sc.steps); } finally { s.state.inSteps = false; }
    }
    // iframe の中の要素は、その iframe の中でたどる（クリックもフックもそのフレームで行う）
    let clickFrame: Frame = s.page.mainFrame();
    let loc = s.page.locator(target.selector).first();
    if (target.frame) {
      const fh = await s.page.locator(target.frame).first().elementHandle({ timeout: 5_000 });
      const cf = await fh?.contentFrame();
      if (!cf) throw new Error('iframe が見つかりません（ページが変わった可能性があります）');
      if (!sameOriginFrames(s.page).includes(cf)) throw new Error('iframe が別のオリジンになっています（ページが変わった可能性があります）');
      clickFrame = cf;
      s.state.originFrame = cf;
      loc = cf.locator(target.selector).first();
    }
    await loc.scrollIntoViewIfNeeded({ timeout: 5_000 });
    // 一覧を作ったときと同じ要素か（新着一覧などは読み込むたびに中身が入れ替わり、同じセレクタで別の記事を押してしまう）
    if (target.href !== undefined) {
      const href = await loc.getAttribute('href', { timeout: 1_000 }).catch(() => undefined);
      if (href !== undefined && (href ?? undefined) !== target.href) targetChanged = { href };
    }
    // クリック前にたまっている送信（読み込み時のイベント等）を先に吐き出させ、クリック由来と混ざらないようにする
    if (cfg.flushWaitMs > 0) {
      const here = clickFrame === s.page.mainFrame() ? [clickFrame] : [s.page.mainFrame(), clickFrame];
      await Promise.all(here.map((f) => f.evaluate(`(${FLUSH_JS})()`)));
      await s.page.waitForTimeout(Math.min(cfg.flushWaitMs, 1_000));
      await Promise.all(here.map((f) => f.evaluate(`(${UNFLUSH_JS})()`)));
    }
    s.state.originDocId = await clickFrame.evaluate('window.__gaAuditDocId ?? null');
    // iframe をクリックしたときは、同じページのメインのドキュメントからの送信（親が代わりに送る場合）もクリック元と認める
    const mainDocId: string | null = clickFrame === s.page.mainFrame() ? s.state.originDocId : await s.page.evaluate('window.__gaAuditDocId ?? null');
    for (const id of [s.state.originDocId, mainDocId]) if (typeof id === 'string') s.state.originDocIds.add(id);
    // ブラウザ内のコードは文字列で持つ方針なので、要素はいったん window に置いてから渡す
    await loc.evaluate((el) => { (window as any).__gaAuditClickTarget = el; });
    await clickFrame.evaluate(`(${CLICK_PROBE_JS})(window.__gaAuditClickTarget)`);
    s.state.recording = true;
    s.state.clickAt = Date.now();
    await loc.click({ timeout: 5_000, noWaitAfter: true });
    await s.page.waitForTimeout(cfg.waitAfterClickMs);
    // GA4(gtag)はイベントを数秒ためてからまとめて送る。ページが隠れた合図を出して、たまっている分を吐き出させる
    // （実際のユーザーがタブを閉じた・切り替えたときと同じ動き）
    if (cfg.flushWaitMs > 0) {
      // 遷移を保留中のページや開いたばかりの別タブでは evaluate が返らないことがあるので、上限を付けて並列に投げる
      const withTimeout = (pr: Promise<unknown>) => Promise.race([pr.catch(() => {}), new Promise((r) => setTimeout(r, 1_000))]);
      // 各タブのメインフレームと、クリックしたタブの同じオリジンの iframe（iframe の中の gtag もためている）
      const frames = s.ctx.pages().flatMap((p) => [p.mainFrame(), ...(p === s.page ? sameOriginFrames(p) : [])]);
      await Promise.all(frames.map((f) => withTimeout(f.evaluate(`(${FLUSH_JS})()`))));
      await s.page.waitForTimeout(cfg.flushWaitMs).catch(() => {});
    }
  } catch (e: any) {
    error = String(e?.message ?? e).split('\n')[0];
  } finally {
    s.state.recording = false;
    await s.close();
  }

  const { events, rawHits } = buildEvents(s.state.hits, cfg);
  return { mode, error, rawHits, navigations: s.state.navigations, events, dataLayer: s.state.dataLayer,
    ...(s.state.clickHit ? { clickHit: s.state.clickHit } : {}),
    ...(s.state.pressT !== undefined ? { pressT: s.state.pressT } : {}),
    ...(targetChanged ? { targetChanged } : {}),
    ...(s.state.blockedCount ? { blockedRequests: s.state.blocked, blockedCount: s.state.blockedCount } : {}) };
}

/** 捕まえた送信をイベントに分ける。同じ送信を別の経路で見たもの・別の宛先に送った同じイベントは1件にまとめる */
function buildEvents(raw: Map<string, RawHit>, cfg: AuditConfig, opts: { isIgnored?: (name: string) => boolean; pageFields?: boolean } = {}) {
  const isIgnored = opts.isIgnored ?? ((n: string) => cfg.ignoreEvents.includes(n));
  const events: ObservedEvent[] = [];
  // GA4は同じイベントを複数の宛先（analytics.google.com と stats.g.doubleclick.net 等）に送ることがある。
  // 測定ID・連番(_s)・内容が同じものは1件にまとめる
  const byKey = new Map<string, ObservedEvent>();
  const hits = mergeBodilessHits([...raw.values()]);
  for (const h of [...hits].sort((a, b) => a.t - b.t)) {
    let parsed: ReturnType<typeof parseCollect> = [];
    try { parsed = parseCollect(h.url, h.body, { pageFields: opts.pageFields }); } catch { /* 1件の不正な送信で全体を落とさない */ }
    for (const { hitSeq, ...ev } of parsed) {
      const key = hitSeq ? `${ev.measurementId}|${hitSeq}|${ev.name}|${JSON.stringify(ev.params)}` : null;
      const dup = key ? byKey.get(key) : undefined;
      if (dup) { dup.sources = [...new Set([...dup.sources, ...h.sources])].sort(); continue; }
      const oe: ObservedEvent = {
        ...ev,
        t: h.t,
        sources: [...h.sources].sort(),
        onOrigin: h.hookOrigin ?? h.netOrigin ?? true,
        ignored: isIgnored(ev.name),
      };
      if (key) byKey.set(key, oe);
      events.push(oe);
    }
  }
  const rawHits: RawHitRecord[] = hits.map((h) => ({ url: h.url, body: h.body, t: h.t, sources: [...h.sources].sort() }));
  return { events, rawHits };
}

/** 簡易ワーカープール */
export async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}
