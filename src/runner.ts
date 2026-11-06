import type { Browser, BrowserContext, Page, Route } from 'playwright';
import type { AuditConfig } from './config.js';
import { ENUMERATE_JS, FLUSH_JS, OVERLAY_JS, PAGE_SIZE_JS, UNFLUSH_JS, initScript } from './browser-scripts.js';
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
}

export interface DataLayerEntry { t: number; entry: any }
export interface Navigation { url: string; popup: boolean }

export interface RawHitRecord { url: string; body: string | null; t: number; sources: HitSource[] }

export interface BlockedRequest { method: string; url: string }

export interface RunResult {
  mode: Mode;
  /** 捕まえた送信そのもの（デバッグ用） */
  rawHits: RawHitRecord[];
  error?: string;
  navigations: Navigation[];
  events: ObservedEvent[];
  dataLayer: DataLayerEntry[];
  /** 記録中に遮断した GET/HEAD 以外のリクエスト（network.allowUnsafeRequests が false のとき） */
  blockedRequests?: BlockedRequest[];
  /** 遮断した総数（blockedRequests は先頭だけ保存する） */
  blockedCount?: number;
}

interface RawHit {
  url: string; body: string | null; t: number; sources: Set<HitSource>;
  /** ページ内フックが報告した「クリックしたドキュメントからの送信か」（確実） */
  hookOrigin?: boolean;
  /** 通信から推定した同じ判定（フックで見えなかった送信用） */
  netOrigin?: boolean;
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
    clickAt: 0,
    mainPage: null as Page | null,
    hits: new Map<string, RawHit>(),
    dataLayer: [] as DataLayerEntry[],
    navigations: [] as Navigation[],
    blocked: [] as BlockedRequest[],
    blockedCount: 0,
    held: [] as Route[],
    /** クリックしたドキュメントのID（初期スクリプトが振る）。SPAはURLが変わっても同じドキュメント */
    originDocId: null as string | null,
    /** クリック後にメインタブで新しいドキュメントが読み込まれた回数 */
    docEpoch: 0,
  };
  cfg.collect.pathPatterns.forEach((p) => new RegExp(p)); // 読めないパターンはここで止める
  // パスは監査対象側が決めるので、時間制限つきで当てる（ReDoS対策）。時間切れは「GA4送信ではない」扱い
  const isCollect = (u: string) => {
    try { const path = new URL(u).pathname.slice(0, 2048); return cfg.collect.pathPatterns.some((p) => regexTest(p, path, 50)); } catch { return false; }
  };
  const addHit = (url: string, body: string | null, source: HitSource, origin: boolean) => {
    if (!state.recording) return;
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
      if (!state.recording || !p || typeof p !== 'object') return;
      let isMain = false;
      try { isMain = src.frame === src.page.mainFrame(); } catch { /* ページが閉じた */ }
      if (p.kind === 'hit') {
        if (typeof p.url !== 'string' || !p.url) return;
        if (p.body != null && typeof p.body !== 'string') return;
        // サブフレーム（広告iframe等）の送信も記録はするが、必ず「クリック元以外」として扱う。
        // 捨てると、その送信が通信としてだけ見えたときにメインタブ由来と推定され、クリックのイベントとして判定されてしまう
        addHit(p.url, p.body ?? null, 'page-hook', isMain && typeof p.docId === 'string' && p.docId === state.originDocId);
      } else if (p.kind === 'dl') {
        if (!isMain) return;
        if (src.page !== state.mainPage || state.dataLayer.length >= MAX_DL_ENTRIES) return;
        let json: string | undefined;
        try { json = JSON.stringify(p.entry); } catch { /* 循環参照等 */ }
        const size = json?.length ?? 0;
        const entry = json === undefined ? { __truncated: true, size: 0 } : size > MAX_DL_JSON ? { __truncated: true, size } : p.entry;
        state.dataLayer.push({ t: Date.now() - state.clickAt, entry });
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
    if (state.recording && !cfg.network.allowUnsafeRequests && method !== 'GET' && method !== 'HEAD' && !isCollect(req.url())) {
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
  const res = await page.goto(cfg.url, { waitUntil: 'load', timeout: 30_000 });
  const status = res?.status() ?? 0;
  if (status === 401) {
    throw new PageLoadError(cfg.auth?.basic
      ? 'Basic認証に失敗しました（401）。ユーザー名・パスワード・送信先オリジンを確認してください'
      : 'このページはBasic認証が必要です（401）。設定で認証情報を入れてください');
  }
  if (status >= 400) throw new PageLoadError(`ページを開けませんでした（HTTP ${status}）: ${cfg.url}`);
  await page.waitForTimeout(cfg.settleMs);
  await checkLogin(page, cfg);
}

export interface Snapshot {
  targets: Target[];
  /** 全要素に番号を振った全体図(JPEG) */
  overview: Buffer;
  /** 要素ごとの切り抜き(JPEG) */
  crops: Map<number, Buffer>;
  pageSize: { width: number; height: number };
}

/** クリック対象を集め、印付きのキャプチャを撮る（クリック前の状態） */
export async function snapshot(browser: Browser, cfg: AuditConfig): Promise<Snapshot> {
  const s = await openSession(browser, cfg, 'hold');
  try {
    await gotoAndSettle(s.page, cfg);
    const raw: Omit<Target, 'index'>[] = await s.page.evaluate(`(${ENUMERATE_JS})(${JSON.stringify({ ...cfg.targets, excludeLogout: cfg.excludeLogout, excludeDangerous: cfg.excludeDangerous })})`);
    const targets: Target[] = raw.map((t, i) => ({ ...t, index: i + 1 }));
    const pageSize: { width: number; height: number } = await s.page.evaluate(`(${PAGE_SIZE_JS})()`);

    const mark = (t: Target) => ({ ...t.box, label: `#${t.index}`, color: MARK_COLOR });
    await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: targets.map(mark) })})`);
    const overview = await s.page.screenshot({ fullPage: true, type: 'jpeg', quality: 80, scale: 'css' });

    const crops = new Map<number, Buffer>();
    const pad = 160;
    for (const t of targets) {
      await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: [mark(t)] })})`);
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
      crops.set(t.index, await s.page.screenshot({ fullPage: true, clip, type: 'jpeg', quality: 85, scale: 'css' }));
    }
    await s.page.evaluate(`(${OVERLAY_JS})(null)`);
    return { targets, overview, crops, pageSize };
  } finally {
    await s.close();
  }
}

/** 1要素を1回クリックして、その間に出たGA4送信とdataLayerを集める */
export async function runOnce(browser: Browser, cfg: AuditConfig, target: Target, mode: Mode): Promise<RunResult> {
  const s = await openSession(browser, cfg, mode);
  let error: string | undefined;
  try {
    await gotoAndSettle(s.page, cfg);
    const loc = s.page.locator(target.selector).first();
    await loc.scrollIntoViewIfNeeded({ timeout: 5_000 });
    // クリック前にたまっている送信（読み込み時のイベント等）を先に吐き出させ、クリック由来と混ざらないようにする
    if (cfg.flushWaitMs > 0) {
      await s.page.evaluate(`(${FLUSH_JS})()`);
      await s.page.waitForTimeout(Math.min(cfg.flushWaitMs, 1_000));
      await s.page.evaluate(`(${UNFLUSH_JS})()`);
    }
    s.state.originDocId = await s.page.evaluate('window.__gaAuditDocId ?? null');
    s.state.recording = true;
    s.state.clickAt = Date.now();
    await loc.click({ timeout: 5_000, noWaitAfter: true });
    await s.page.waitForTimeout(cfg.waitAfterClickMs);
    // GA4(gtag)はイベントを数秒ためてからまとめて送る。ページが隠れた合図を出して、たまっている分を吐き出させる
    // （実際のユーザーがタブを閉じた・切り替えたときと同じ動き）
    if (cfg.flushWaitMs > 0) {
      // 遷移を保留中のページや開いたばかりの別タブでは evaluate が返らないことがあるので、上限を付けて並列に投げる
      const withTimeout = (pr: Promise<unknown>) => Promise.race([pr.catch(() => {}), new Promise((r) => setTimeout(r, 1_000))]);
      await Promise.all(s.ctx.pages().map((p) => withTimeout(p.evaluate(`(${FLUSH_JS})()`))));
      await s.page.waitForTimeout(cfg.flushWaitMs).catch(() => {});
    }
  } catch (e: any) {
    error = String(e?.message ?? e).split('\n')[0];
  } finally {
    s.state.recording = false;
    await s.close();
  }

  const events: ObservedEvent[] = [];
  // GA4は同じイベントを複数の宛先（analytics.google.com と stats.g.doubleclick.net 等）に送ることがある。
  // 測定ID・連番(_s)・内容が同じものは1件にまとめる
  const byKey = new Map<string, ObservedEvent>();
  for (const h of [...s.state.hits.values()].sort((a, b) => a.t - b.t)) {
    let parsed: ReturnType<typeof parseCollect> = [];
    try { parsed = parseCollect(h.url, h.body); } catch { /* 1件の不正な送信で全体を落とさない */ }
    for (const { hitSeq, ...ev } of parsed) {
      const key = hitSeq ? `${ev.measurementId}|${hitSeq}|${ev.name}|${JSON.stringify(ev.params)}` : null;
      const dup = key ? byKey.get(key) : undefined;
      if (dup) { dup.sources = [...new Set([...dup.sources, ...h.sources])].sort(); continue; }
      const oe: ObservedEvent = {
        ...ev,
        t: h.t,
        sources: [...h.sources].sort(),
        onOrigin: h.hookOrigin ?? h.netOrigin ?? true,
        ignored: cfg.ignoreEvents.includes(ev.name),
      };
      if (key) byKey.set(key, oe);
      events.push(oe);
    }
  }
  const rawHits = [...s.state.hits.values()].map((h) => ({ url: h.url, body: h.body, t: h.t, sources: [...h.sources].sort() }));
  return { mode, error, rawHits, navigations: s.state.navigations, events, dataLayer: s.state.dataLayer,
    ...(s.state.blockedCount ? { blockedRequests: s.state.blocked, blockedCount: s.state.blockedCount } : {}) };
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
