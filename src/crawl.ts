/**
 * サイトを巡回して、監査すべきURLパターン（同じ作りのページのまとまり）と代表のURLを洗い出す。
 *
 * - 開始URLと同じホストのリンクだけをたどる（サイトマップがあればそれも使う）。
 *   対象ドメイン（domain）を入れたときは、そのドメインとサブドメインのリンクもたどる
 * - 同じ形のページ（/news/:num 等）は samplesPerPattern 件だけ開き、残りは「見つけた」だけにする
 *   （記事が数万件あっても、テンプレートの種類を早く出しきる）
 * - 本番で巡回しても困らないように:
 *     GA4送信・GTM/gtag・広告のホストへの通信は止める（ページビューを計測に入れない・広告を表示しない）
 *     GET/HEAD 以外の通信は止める / 画像・動画・フォントは読み込まない
 *     ログアウト・退会・削除・購入らしいURLは開かない（設定の excludeLogout / excludeDangerous に従う）
 */
import type { Browser, BrowserContext, Page } from 'playwright';
import type { AuditConfig } from './config.js';
import { contextBaseOptions } from './runner.js';
import { regexTest } from './safe-regex.js';
import { registrableDomain } from './session-filter.js';
import { extractPatterns, normalizeUrl, ShapeIndex, type PatternPage, type ShapeParts, type UrlPattern } from './url-patterns.js';

export interface CrawlOptions {
  /** 開くページ数の上限 */
  maxPages: number;
  /** 開始URLからのリンクの深さの上限 */
  maxDepth: number;
  /** 同じ形のページを何件まで開くか（残りは見つけただけにする） */
  samplesPerPattern: number;
  /** 同じ階層にこの数以上の同じ形の兄弟があれば * にまとめる */
  minVariants: number;
  /** 対象にするパス（正規表現。パス＋クエリに当てる）。空なら全部 */
  include: string[];
  /** 対象から外すパス（正規表現） */
  exclude: string[];
  /** true: クエリを無視する（?page=2 等も同じページ） */
  ignoreQuery: boolean;
  /** true: /sitemap.xml（と robots.txt の Sitemap:）からもURLを集める */
  sitemap: boolean;
  /** 同時に開くページ数 */
  concurrency: number;
  /** 1ページ開くごとに空ける時間(ms)。対象サイトへの負荷を抑える */
  delayMs: number;
  /** 対象ドメイン（例: example.com）。入れると、そのドメインとサブドメインのリンクもたどる。空なら開始URLと同じホストだけ */
  domain: string;
  /**
   * 開くページ数の上限で止まったあと、まだ1ページも開いていないパターンの代表を確かめるために、追加で開くページ数の上限。
   * サイトマップにあるだけのURL（もう無いページ）が代表のURLにならないようにする。0 で確かめない
   */
  verifyPages: number;
}

export const CRAWL_DEFAULTS: CrawlOptions = {
  maxPages: 100, maxDepth: 5, samplesPerPattern: 3, minVariants: 5,
  include: [], exclude: [], ignoreQuery: false, sitemap: true, concurrency: 2, delayMs: 300, domain: '', verifyPages: 50,
};
export const CRAWL_LIMITS = { verifyPages: 500, maxPages: 2000, maxDepth: 20, samplesPerPattern: 20, concurrency: 6, delayMs: 10_000, patterns: 20, pattern: 300 } as const;

/** 見つけたURLの上限（サイトマップが巨大でもメモリを食いつぶさない） */
const MAX_DISCOVERED = 20_000;
/** サイトマップから読むURLの上限 */
const MAX_SITEMAP_URLS = 10_000;

/** 入力を検証して既定値を埋める（管理画面・CLI共通） */
export function resolveCrawlOptions(raw: Partial<CrawlOptions> = {}): CrawlOptions {
  const o = { ...CRAWL_DEFAULTS, ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)) } as CrawlOptions;
  const L = CRAWL_LIMITS;
  const int = (v: unknown, min: number, max: number, name: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name}は ${min}〜${max} の整数で入れてください`);
    return n;
  };
  o.maxPages = int(o.maxPages, 1, L.maxPages, '開くページ数');
  o.maxDepth = int(o.maxDepth, 0, L.maxDepth, 'リンクの深さ');
  o.samplesPerPattern = int(o.samplesPerPattern, 1, L.samplesPerPattern, '1パターンあたり開くページ数');
  o.minVariants = int(o.minVariants, 2, 100, 'まとめる兄弟の数');
  o.concurrency = int(o.concurrency, 1, L.concurrency, '同時に開くページ数');
  o.delayMs = int(o.delayMs, 0, L.delayMs, 'ページごとの間隔');
  o.verifyPages = int(o.verifyPages, 0, L.verifyPages, '代表を確かめるページ数');
  for (const key of ['include', 'exclude'] as const) {
    const list = (Array.isArray(o[key]) ? o[key] : []).map((s) => String(s).trim()).filter(Boolean);
    if (list.length > L.patterns) throw new Error(`パスの条件は ${L.patterns} 件までです`);
    for (const re of list) {
      if (re.length > L.pattern) throw new Error(`パスの条件が長すぎます（${L.pattern}文字まで）: ${re.slice(0, 40)}…`);
      try { new RegExp(re); } catch { throw new Error(`正規表現として読めません: ${re}`); }
    }
    o[key] = list;
  }
  o.ignoreQuery = !!o.ignoreQuery;
  o.sitemap = !!o.sitemap;
  o.domain = normalizeDomain(o.domain);
  return o;
}

/** 対象ドメインの入力を example.com の形にする（https:// やパス・先頭の *. は取る）。空なら '' */
export function normalizeDomain(raw: unknown): string {
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^(\*\.|\.)+/, '').replace(/\.$/, '');
  let host = '';
  try { host = new URL(`http://${s}/`).hostname; } catch { /* 下で止める */ }
  if (!host || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) throw new Error(`対象ドメインの形式が正しくありません: ${String(raw).slice(0, 60)}`);
  // com・co.jp のような、誰でも登録できる部分だけは受け付けない（関係のない他社のサイトまでたどってしまう）
  if (registrableDomain(`a.b.${host}`).length > host.length) throw new Error(`対象ドメインが広すぎます: ${host}（example.com のように、サイトのドメインを入れてください）`);
  return host;
}

/** 巡回でたどるホストか: 対象ドメインがあればそのドメインとサブドメイン、無ければ開始URLと同じホスト */
export function inCrawlScope(u: URL, start: URL, domain: string): boolean {
  if (!domain) return u.host === start.host;
  const h = u.hostname.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

export interface CrawledPage {
  url: string;
  depth: number;
  /** どこで見つけたか */
  from: 'start' | 'link' | 'sitemap';
  visited: boolean;
  status?: number;
  title?: string;
  /** クリック対象の数（設定の targets.selector に当たる要素数） */
  targets?: number;
  /** 開けなかった理由 */
  error?: string;
  /** 別のURLへ転送された（転送先を別のページとして数える） */
  redirectedTo?: string;
  /** 属するパターン（UrlPattern.pattern） */
  pattern?: string;
}

export interface CrawlResult {
  startUrl: string;
  options: CrawlOptions;
  patterns: UrlPattern[];
  pages: CrawledPage[];
  stats: {
    discovered: number; visited: number; errors: number; fromSitemap: number;
    /** 安全のため開かなかったURL（ログアウト・退会・削除・購入らしい） */
    skippedUnsafe: number;
    /** 別のサイトへのリンク（たどらない） */
    offsite: number;
    /** 遮断した GET/HEAD 以外の通信 */
    blockedRequests: number;
    /** 見つけたURLが上限に達して数えきれなかった */
    truncated: boolean;
  };
  /** 途中で止まった理由: done=全部たどった / maxPages=上限に達した */
  stoppedBy: 'done' | 'maxPages';
  warnings: string[];
}

export interface CrawlHooks {
  log?: (m: string) => void;
  signal?: AbortSignal;
  onProgress?: (p: { visited: number; discovered: number; total: number }) => void;
}

export class CrawlCancelled extends Error { constructor() { super('中止しました'); } }

/** ページ以外のファイル（たどらない） */
const NON_PAGE = /\.(pdf|zip|gz|tgz|rar|7z|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|mp[34]|m4[av]|mov|avi|wmv|webm|ogg|wav|flac|docx?|xlsx?|pptx?|csv|txt|xml|json|rss|atom|apk|ipa|dmg|exe|msi|css|js|mjs|map|woff2?|ttf|otf|eot)$/i;
// クリック対象から外すのと同じ語（browser-scripts.ts の LOGOUT / DANGER）。URLに出てくることが多い英語も足す
const LOGOUT = /log[-_ ]?out|sign[-_ ]?out|ログアウト|サインアウト/i;
const DANGER = /退会|解約|削除|購入|注文|確定|申し?込|delete|remove|purchase|checkout|unsubscribe|withdraw|cancel[-_ ]?(account|order|subscription|membership)/i;
/** 巡回中は、計測・広告のタグを読み込まない（ページビューや広告表示を発生させない） */
const TRACKER_HOSTS = ['googletagmanager.com', 'google-analytics.com', 'analytics.google.com', 'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com'];
const TRACKER_PATH = /\/(gtm|gtag\/js|analytics|ga)\.js$|\/gtag\/js$/;

/** ページの中で、リンク・題名・クリック対象の数・作りの指紋を集める（tsx の変換が入らないよう文字列で渡す） */
const EXTRACT_JS = `(sel) => {
  const links = [];
  for (const a of document.querySelectorAll('a[href], area[href]')) { if (links.length >= 3000) break; try { links.push(a.href); } catch (e) {} }
  let targets = 0;
  try { targets = document.querySelectorAll(sel).length; } catch (e) {}
  const tokens = new Set();
  let n = 0;
  const noisy = (s) => /\\d{3,}/.test(s) || s.length > 40;
  for (const el of (document.body ? document.body.querySelectorAll('*') : [])) {
    if (++n > 6000) break;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
    const cls = [...el.classList].filter((c) => !noisy(c)).sort().slice(0, 6).join('.');
    const id = el.id && !noisy(el.id) ? '#' + el.id : '';
    tokens.add(tag + id + (cls ? '.' + cls : ''));
    if (tokens.size >= 3000) break;
  }
  return { links, title: (document.title || '').trim().slice(0, 200), targets, fingerprint: [...tokens] };
}`;

interface Entry {
  url: string;
  depth: number;
  from: CrawledPage['from'];
  visited: boolean;
  queued: boolean;
  status?: number;
  title?: string;
  targets?: number;
  error?: string;
  redirectedTo?: string;
  fingerprint?: Set<string>;
  html?: boolean;
  shapeParts: ShapeParts;
}

export async function crawlSite(browser: Browser, cfg: AuditConfig, rawOpts: Partial<CrawlOptions>, hooks: CrawlHooks = {}): Promise<CrawlResult> {
  const opts = resolveCrawlOptions(rawOpts);
  const log = hooks.log ?? (() => {});
  const start = normalizeUrl(cfg.url, opts);
  if (!start) throw new Error(`URL の形式が正しくありません: ${cfg.url}`);
  const startU = new URL(start);
  const site = registrableDomain(startU.hostname);
  if (opts.domain && !inCrawlScope(startU, startU, opts.domain)) throw new Error(`開始URL（${startU.hostname}）が対象ドメイン ${opts.domain} に入っていません`);
  const inScope = (u: URL) => inCrawlScope(u, startU, opts.domain);
  const warnings: string[] = [];
  const stats: CrawlResult['stats'] = { discovered: 0, visited: 0, errors: 0, fromSitemap: 0, skippedUnsafe: 0, offsite: 0, blockedRequests: 0, truncated: false };

  const entries = new Map<string, Entry>();
  /** 安全のため開かなかったURL・別サイトのURL（数を出すだけ。同じURLを何度見ても1件） */
  const unsafeSeen = new Set<string>();
  const offsiteSeen = new Set<string>();
  const shapes = new ShapeIndex(opts.minVariants);
  /** 形ごとに開いた（開いている途中を含む）数 */
  const opened = new Map<string, number>();

  const pathOf = (u: URL) => u.pathname + u.search;
  const userFilter = (u: URL) => {
    const s = pathOf(u).slice(0, 2048);
    // 対象サイト側が決める文字列に当てるので時間制限つき（ReDoS対策）。時間切れは「当たらない」扱い
    const test = (re: string) => { try { return regexTest(re, s, 50); } catch { return false; } };
    if (opts.include.length && !opts.include.some(test)) return false;
    return !opts.exclude.some(test);
  };
  const unsafe = (u: URL) => {
    let s = pathOf(u);
    try { s = decodeURIComponent(s); } catch { /* そのまま */ }
    return (cfg.excludeLogout && LOGOUT.test(s)) || (cfg.excludeDangerous && DANGER.test(s));
  };

  /** 見つけたURLを登録する。たどる対象なら true */
  const discover = (raw: string, depth: number, from: Entry['from']): Entry | null => {
    let u: URL;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!inScope(u)) { if (offsiteSeen.size < MAX_DISCOVERED) offsiteSeen.add(u.origin + u.pathname); stats.offsite = offsiteSeen.size; return null; }
    if (NON_PAGE.test(u.pathname)) return null;
    const url = normalizeUrl(u.href, opts)!;
    const known = entries.get(url);
    if (known) { if (depth < known.depth) known.depth = depth; return known; }
    if (from !== 'start' && unsafe(u)) { unsafeSeen.add(url); stats.skippedUnsafe = unsafeSeen.size; return null; }
    if (from !== 'start' && !userFilter(u)) return null;
    if (entries.size >= MAX_DISCOVERED) { stats.truncated = true; return null; }
    const e: Entry = { url, depth, from, visited: false, queued: depth <= opts.maxDepth, shapeParts: shapes.partsOf(url) };
    entries.set(url, e);
    shapes.add(url);
    return e;
  };

  /** 次に開くページ: まだ開いていない形 → 浅い順。数字などで決まる形を samplesPerPattern 件開いたら、その形はもう開かない */
  const next = (): Entry | null => {
    let best: Entry | null = null;
    let bestScore: number[] = [];
    for (const e of entries.values()) {
      if (!e.queued) continue;
      const { shape, byCardinality } = shapes.shapeOf(e.shapeParts);
      const n = opened.get(shape) ?? 0;
      const over = n >= opts.samplesPerPattern;
      // 数字・ID で決まる形は確実に同じテンプレートなので、それ以上開かない。
      // 兄弟の数で * にした形は別の作りが混ざりうるので、後回しにするだけ
      if (over && !byCardinality) { e.queued = false; continue; }
      const score = [over ? 1 : 0, e.depth, n];
      if (!best || score[0] < bestScore[0] || (score[0] === bestScore[0] && (score[1] < bestScore[1] || (score[1] === bestScore[1] && score[2] < bestScore[2])))) {
        best = e; bestScore = score;
      }
    }
    if (best) {
      best.queued = false;
      const { shape } = shapes.shapeOf(best.shapeParts);
      opened.set(shape, (opened.get(shape) ?? 0) + 1);
    }
    return best;
  };

  const ctx: BrowserContext = await browser.newContext({ ...contextBaseOptions(cfg), acceptDownloads: false, serviceWorkers: 'block' });
  try {
    const extraHosts = (cfg.network.allowHosts ?? []).filter((h) => !TRACKER_HOSTS.some((t) => h === t || h.endsWith(`.${t}`)));
    const isCollect = (u: URL) => cfg.collect.pathPatterns.some((p) => { try { return regexTest(p, u.pathname.slice(0, 2048), 50); } catch { return false; } });
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      let u: URL;
      try { u = new URL(req.url()); } catch { await route.fallback(); return; }
      const host = u.hostname;
      if (isCollect(u)) { await route.fulfill({ status: 204, body: '' }); return; }
      if (TRACKER_HOSTS.some((t) => host === t || host.endsWith(`.${t}`)) || TRACKER_PATH.test(u.pathname)) { await route.abort('blockedbyclient'); return; }
      const method = req.method().toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') { stats.blockedRequests++; await route.fulfill({ status: 204, body: '' }); return; }
      const type = req.resourceType();
      if (type === 'image' || type === 'media' || type === 'font') { await route.abort('blockedbyclient'); return; }
      // 同じサイト（登録ドメイン）と、設定で許可したホストだけ読み込む（広告・外部のタグを読み込まない）
      const ok = registrableDomain(host) === site || extraHosts.some((h) => host === h || host.endsWith(`.${h}`));
      if (!ok) { await route.abort('blockedbyclient'); return; }
      await route.fallback();
    });
    ctx.on('page', (p) => { p.on('dialog', (d) => { d.dismiss().catch(() => {}); }); });

    discover(start, 0, 'start');
    if (opts.sitemap) await readSitemaps(ctx, startU, (u) => { if (discover(u, 1, 'sitemap')?.from === 'sitemap') stats.fromSitemap++; }, log, hooks.signal);

    // 代表を確かめる段階に入ったら、その分も全体に足す
    let total = opts.maxPages;
    const progress = () => hooks.onProgress?.({ visited: stats.visited, discovered: entries.size, total: Math.max(total, stats.visited) });
    progress();
    let firstChecked = false;
    let inFlight = 0;

    const visit = async (page: Page, e: Entry) => {
      try {
        const res = await page.goto(e.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
        await page.waitForTimeout(Math.min(cfg.settleMs, 1500));
        e.status = res?.status();
        const type = res?.headers()['content-type'] ?? '';
        if (e.status === 401 && e.from === 'start') {
          throw new Error(cfg.auth?.basic ? 'Basic認証に失敗しました（401）。ユーザー名・パスワードを確認してください' : 'このサイトはBasic認証が必要です（401）。設定で認証情報を入れてください');
        }
        const finalUrl = normalizeUrl(page.url(), opts);
        if (finalUrl && finalUrl !== e.url) {
          const fu = new URL(finalUrl);
          if (!inScope(fu)) { e.error = `別のサイトへ転送されました: ${fu.origin}`; return; }
          e.redirectedTo = finalUrl;
          e.visited = true;
          // 転送先を、開いたページとして記録する（同じ転送先を二度開かない）
          const target = entries.get(finalUrl) ?? discover(finalUrl, e.depth, 'link');
          if (!target || target.visited) return;
          target.queued = false;
          e = target;
          e.status = res?.status();
        }
        e.visited = true;
        if (e.status && e.status >= 400) { e.error = `HTTP ${e.status}`; return; }
        if (type && !/html/i.test(type)) { e.error = `ページではありません（${type.split(';')[0]}）`; return; }
        e.html = true;
        if (cfg.login?.loginUrlPattern) {
          try { if (regexTest(cfg.login.loginUrlPattern, page.url().slice(0, 2048))) warnings.push(`ログイン画面に移動しました: ${e.url}（ログインが必要なページは、巡回画面の「ログイン」でログイン状態を保存してから巡回してください）`); } catch { /* 読めないパターンは監査側で知らせる */ }
        }
        let data: { links: string[]; title: string; targets: number; fingerprint: string[] } | undefined;
        for (let i = 0; i < 2 && !data; i++) {
          // 読み込み直後の JavaScript による移動で失敗したら、落ち着いてからもう一度
          data = await page.evaluate(`(${EXTRACT_JS})(${JSON.stringify(cfg.targets.selector)})`).catch(async () => { await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {}); return undefined; }) as typeof data;
        }
        if (!data) { e.error = 'ページの中身を読めませんでした'; return; }
        e.title = data.title;
        e.targets = data.targets;
        e.fingerprint = new Set(data.fingerprint);
        if (!firstChecked && cfg.login?.checkSelector && cfg.storageState) {
          firstChecked = true;
          const ok = await page.locator(cfg.login.checkSelector).first().isVisible().catch(() => false);
          if (!ok) warnings.push(`ログイン中に出るはずの要素 ${cfg.login.checkSelector} がありません。ログインが切れている可能性があります（ログインしていないときのページを巡回しました）`);
        }
        // 深さの上限を超えたURLも、見つけたURLとしては数える（パターンには入る）が開かない
        for (const l of data.links) discover(l, e.depth + 1, 'link');
      } catch (err: any) {
        if (e.from === 'start') throw err;
        e.visited = true;
        e.error = String(err?.message ?? err).split('\n')[0].slice(0, 200);
      }
    };

    const worker = async () => {
      const page = await ctx.newPage();
      try {
        while (stats.visited < opts.maxPages) {
          if (hooks.signal?.aborted) throw new CrawlCancelled();
          const e = next();
          if (!e) {
            if (inFlight === 0) return;
            // 他のページを読み込み中なら、新しいリンクが見つかるのを待つ
            await new Promise((r) => setTimeout(r, 200));
            continue;
          }
          inFlight++;
          stats.visited++;
          try {
            await visit(page, e);
          } finally { inFlight--; }
          log(`${stats.visited}/${opts.maxPages} ${e.error ? `✗ ${e.error}: ` : ''}${e.url}`);
          progress();
          if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        }
      } finally {
        await page.close().catch(() => {});
      }
    };

    // 開始ページは1つで開いて、認証の失敗などをすぐ知らせる
    const first = next()!;
    const p0 = await ctx.newPage();
    stats.visited++;
    try { await visit(p0, first); } finally { await p0.close().catch(() => {}); }
    log(`1/${opts.maxPages} ${first.error ? `✗ ${first.error}: ` : ''}${first.url}`);
    if (first.error) warnings.push(`開始ページを開けませんでした: ${first.error}`);
    progress();
    await Promise.all(Array.from({ length: opts.concurrency }, worker));
    if (hooks.signal?.aborted) throw new CrawlCancelled();

    const stoppedBy: CrawlResult['stoppedBy'] = [...entries.values()].some((e) => e.queued) ? 'maxPages' : 'done';

    // ---- 代表を確かめる ----
    // 上限で止まると、開いていないURLだけのパターン（サイトマップにあるだけで、もう無いページなど）が残り、その代表は確かめていない。
    // そうしたパターンごとに、まだ開いていないURLを浅い順に1件ずつ開く（開けなかったら次のURL。1パターン3件まで）。
    // 開けなかったURLはパターンから外れるので、無いページが代表のURLにならない
    if (opts.verifyPages > 0) {
      const tries = new Map<string, number>();
      let extra = 0;
      let checked = 0;
      while (extra < opts.verifyPages) {
        if (hooks.signal?.aborted) throw new CrawlCancelled();
        const { patterns, keyOf } = currentPatterns(entries, opts);
        const unverified = new Set(patterns.filter((p) => p.visited === 0).map((p) => p.origin + p.pattern));
        const picks: Entry[] = [];
        const picked = new Set<string>();
        for (const e of [...entries.values()].sort((a, b) => a.depth - b.depth || a.url.localeCompare(b.url))) {
          if (e.visited || e.redirectedTo || e.error) continue;
          const k = keyOf(e.url);
          if (!k || !unverified.has(k) || picked.has(k) || (tries.get(k) ?? 0) >= 3) continue;
          picked.add(k);
          tries.set(k, (tries.get(k) ?? 0) + 1);
          picks.push(e);
          if (extra + picks.length >= opts.verifyPages) break;
        }
        if (!picks.length) break;
        if (extra === 0) {
          total = stats.visited + Math.min(opts.verifyPages, picks.length);
          log(`まだ開いていないパターン ${unverified.size} 件の代表を確かめます（最大 ${opts.verifyPages} ページ）`);
        } else total = Math.max(total, stats.visited + picks.length);
        extra += picks.length;
        let i = 0;
        await Promise.all(Array.from({ length: Math.min(opts.concurrency, picks.length) }, async () => {
          const page = await ctx.newPage();
          try {
            while (i < picks.length) {
              if (hooks.signal?.aborted) return;
              const e = picks[i++];
              e.queued = false;
              stats.visited++;
              const nth = ++checked;
              await visit(page, e);
              log(`代表の確認 ${nth} ${e.error ? `✗ ${e.error}: ` : ''}${e.url}`);
              progress();
              if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
            }
          } finally { await page.close().catch(() => {}); }
        }));
      }
    }
    if (hooks.signal?.aborted) throw new CrawlCancelled();
    return build(start, opts, entries, stats, stoppedBy, warnings);
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** 今わかっているページからパターンを作る。パターンに入れるのは、開けたページと、まだ開いていないページ（転送・エラー・ページ以外は除く） */
function currentPatterns(entries: Map<string, Entry>, opts: CrawlOptions) {
  const usable = [...entries.values()].filter((e) => !e.redirectedTo && !e.error && (!e.visited || e.html));
  const pp: PatternPage[] = usable.map((e) => ({ url: e.url, depth: e.depth, visited: e.visited, title: e.title, targets: e.targets, fingerprint: e.fingerprint }));
  const patternOf = new Map<string, string>();
  const patterns = extractPatterns(pp, { minVariants: opts.minVariants, assign: patternOf });
  /** URL が属するパターンの「オリジン＋パターン」（ホストが違えば同じパターンでも別） */
  const keyOf = (url: string) => { const pat = patternOf.get(url); if (!pat) return undefined; try { return new URL(url).origin + pat; } catch { return undefined; } };
  return { patterns, patternOf, keyOf };
}

function build(start: string, opts: CrawlOptions, entries: Map<string, Entry>, stats: CrawlResult['stats'], stoppedBy: CrawlResult['stoppedBy'], warnings: string[]): CrawlResult {
  const all = [...entries.values()];
  stats.discovered = all.length;
  stats.visited = all.filter((e) => e.visited).length;
  stats.errors = all.filter((e) => e.error).length;
  const { patterns, patternOf } = currentPatterns(entries, opts);
  const pages: CrawledPage[] = all
    .sort((a, b) => a.depth - b.depth || Number(b.visited) - Number(a.visited) || a.url.localeCompare(b.url))
    .map((e) => ({
      url: e.url, depth: e.depth, from: e.from, visited: e.visited, status: e.status, title: e.title, targets: e.targets,
      error: e.error, redirectedTo: e.redirectedTo, pattern: patternOf.get(e.url),
    }));
  const unverified = patterns.filter((p) => p.visited === 0).length;
  if (unverified) warnings.push(`まだ1ページも開いていないパターンが ${unverified} 件あります（「未確認」）。代表のURLが今もあるかは確かめていないので、開いて確かめてから設定を作ってください（開くページ数・代表を確かめるページ数を増やすと減ります）`);
  if (stats.truncated) warnings.push(`見つけたURLが ${MAX_DISCOVERED} 件を超えたので、それ以降は数えていません`);
  return { startUrl: start, options: opts, patterns, pages, stats, stoppedBy, warnings: [...new Set(warnings)] };
}


// ---------------- サイトマップ ----------------

async function readSitemaps(ctx: BrowserContext, startU: URL, add: (u: string) => void, log: (m: string) => void, signal?: AbortSignal) {
  const queue: string[] = [];
  try {
    const robots = await ctx.request.get(`${startU.origin}/robots.txt`, { timeout: 10_000, failOnStatusCode: false, maxRedirects: 3 });
    if (robots.ok()) {
      for (const m of (await robots.text()).slice(0, 200_000).matchAll(/^\s*sitemap:\s*(\S+)/gim)) queue.push(m[1]);
    }
  } catch { /* robots.txt が無い */ }
  if (!queue.length) queue.push(`${startU.origin}/sitemap.xml`);
  const seen = new Set<string>();
  let urls = 0;
  while (queue.length && seen.size < 30 && urls < MAX_SITEMAP_URLS) {
    if (signal?.aborted) return;
    const sm = queue.shift()!;
    if (seen.has(sm)) continue;
    seen.add(sm);
    let smU: URL;
    try { smU = new URL(sm); } catch { continue; }
    if (smU.host !== startU.host || /\.gz$/i.test(smU.pathname)) continue; // 別ホスト・圧縮版は読まない
    let text: string;
    try {
      const res = await ctx.request.get(sm, { timeout: 15_000, failOnStatusCode: false, maxRedirects: 3 });
      if (!res.ok()) continue;
      text = (await res.text()).slice(0, 20_000_000);
    } catch { continue; }
    const locs = [...text.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
    if (/<sitemapindex[\s>]/i.test(text)) { queue.push(...locs); continue; }
    for (const u of locs) { if (urls >= MAX_SITEMAP_URLS) break; add(u); urls++; }
    log(`サイトマップ ${sm} から ${locs.length} 件`);
  }
}
