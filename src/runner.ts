import type { Browser, BrowserContext, Page, Route } from 'playwright';
import type { AuditConfig } from './config.js';
import { ENUMERATE_JS, OVERLAY_JS, PAGE_SIZE_JS, initScript } from './browser-scripts.js';
import { parseCollect } from './collect.js';

export interface Box { x: number; y: number; width: number; height: number }

export interface Target {
  index: number;
  selector: string;
  tag: string;
  text: string;
  href?: string;
  linkTarget?: string;
  box: Box;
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

export interface RunResult {
  mode: Mode;
  error?: string;
  navigations: Navigation[];
  events: ObservedEvent[];
  dataLayer: DataLayerEntry[];
}

interface RawHit { url: string; body: string | null; t: number; sources: Set<HitSource> }

const MARK_COLOR = '#e6194b';

function stripHash(u: string): string {
  try { const x = new URL(u); x.hash = ''; return x.href; } catch { return u; }
}

/**
 * GA4送信の監視・遷移の保留・dataLayerフックを仕込んだブラウザコンテキストを作る。
 * 監視は page ではなく context に付けるので、遷移や別タブをまたいでも記録が消えない。
 */
async function openSession(browser: Browser, cfg: AuditConfig, mode: Mode) {
  const ctx: BrowserContext = await browser.newContext({ viewport: cfg.viewport, locale: cfg.locale });
  const state = {
    recording: false,
    clickAt: 0,
    mainPage: null as Page | null,
    hits: new Map<string, RawHit>(),
    dataLayer: [] as DataLayerEntry[],
    navigations: [] as Navigation[],
    held: [] as Route[],
  };
  const matchers = cfg.collect.pathPatterns.map((p) => new RegExp(p));
  const isCollect = (u: string) => {
    try { return matchers.some((r) => r.test(new URL(u).pathname)); } catch { return false; }
  };
  const addHit = (url: string, body: string | null, source: HitSource) => {
    if (!state.recording) return;
    // gtag の送信には連番(_s)が入るので、本当の重複送信は別キーになる。同じキー＝同じ送信を別経路で見たもの
    const key = `${url}\n${body ?? ''}`;
    let h = state.hits.get(key);
    if (!h) { h = { url, body, t: Date.now() - state.clickAt, sources: new Set() }; state.hits.set(key, h); }
    h.sources.add(source);
  };

  await ctx.exposeBinding('__gaAuditReport', (_src, p: any) => {
    if (!state.recording || !p) return;
    if (p.kind === 'hit' && p.url) addHit(p.url, p.body ?? null, 'page-hook');
    else if (p.kind === 'dl') state.dataLayer.push({ t: Date.now() - state.clickAt, entry: p.entry });
  });
  await ctx.addInitScript({ content: initScript({ patterns: cfg.collect.pathPatterns, dataLayerName: cfg.dataLayerName }) });

  // 遷移の保留: クリック後のトップレベル遷移を捕まえ、遷移停止モードでは止めたままにする。
  // 遷移先の応答が返らない限り元のページは生きているので、GTMのタグは最後まで動ける。
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    let isTopNav = false;
    try { isTopNav = req.isNavigationRequest() && req.frame().parentFrame() === null; } catch { /* service worker 等 */ }
    if (state.recording && isTopNav) {
      const page = req.frame().page();
      state.navigations.push({ url: req.url(), popup: page !== state.mainPage });
      if (mode === 'hold') { state.held.push(route); return; }
    }
    await route.fallback();
  });
  // GA4送信: 記録してから止める（blockSend）か通す
  await ctx.route((u) => isCollect(u.href), async (route) => {
    const r = route.request();
    addHit(r.url(), r.postData(), 'network');
    if (cfg.blockSend) await route.fulfill({ status: 204, body: '' });
    else await route.fallback();
  });
  // route をすり抜ける送信（ページ終了間際の beacon など）に備えて request イベントでも拾う
  ctx.on('request', (r) => { if (isCollect(r.url())) addHit(r.url(), r.postData(), 'network'); });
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

  const close = async () => {
    for (const r of state.held) await r.abort().catch(() => {});
    await ctx.close().catch(() => {});
  };
  return { ctx, page, state, close };
}

async function gotoAndSettle(page: Page, cfg: AuditConfig) {
  await page.goto(cfg.url, { waitUntil: 'load', timeout: 30_000 });
  await page.waitForTimeout(cfg.settleMs);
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
    const raw: Omit<Target, 'index'>[] = await s.page.evaluate(`(${ENUMERATE_JS})(${JSON.stringify(cfg.targets)})`);
    const targets: Target[] = raw.map((t, i) => ({ ...t, index: i + 1 }));
    const pageSize: { width: number; height: number } = await s.page.evaluate(`(${PAGE_SIZE_JS})()`);

    const mark = (t: Target) => ({ ...t.box, label: `#${t.index}`, color: MARK_COLOR });
    await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: targets.map(mark) })})`);
    const overview = await s.page.screenshot({ fullPage: true, type: 'jpeg', quality: 80 });

    const crops = new Map<number, Buffer>();
    const pad = 160;
    for (const t of targets) {
      await s.page.evaluate(`(${OVERLAY_JS})(${JSON.stringify({ marks: [mark(t)] })})`);
      const x = Math.max(0, Math.floor(t.box.x - pad));
      const y = Math.max(0, Math.floor(t.box.y - pad));
      const clip = {
        x, y,
        width: Math.min(pageSize.width - x, Math.ceil(t.box.width + pad * 2)),
        height: Math.min(pageSize.height - y, Math.ceil(t.box.height + pad * 2)),
      };
      crops.set(t.index, await s.page.screenshot({ fullPage: true, clip, type: 'jpeg', quality: 85 }));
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
    s.state.recording = true;
    s.state.clickAt = Date.now();
    await loc.click({ timeout: 5_000, noWaitAfter: true });
    await s.page.waitForTimeout(cfg.waitAfterClickMs);
  } catch (e: any) {
    error = String(e?.message ?? e).split('\n')[0];
  } finally {
    s.state.recording = false;
    await s.close();
  }

  const origin = stripHash(cfg.url);
  const events: ObservedEvent[] = [];
  for (const h of [...s.state.hits.values()].sort((a, b) => a.t - b.t)) {
    for (const ev of parseCollect(h.url, h.body)) {
      events.push({
        ...ev,
        t: h.t,
        sources: [...h.sources].sort(),
        onOrigin: !ev.pageUrl || stripHash(ev.pageUrl) === origin,
        ignored: cfg.ignoreEvents.includes(ev.name),
      });
    }
  }
  return { mode, error, navigations: s.state.navigations, events, dataLayer: s.state.dataLayer };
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
