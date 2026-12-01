// 巡回とURLパターンの抽出の動作確認（npm test から呼ぶ）
import assert from 'node:assert/strict';
import { launchBrowser } from '../src/browser.js';
import { resolveConfig } from '../src/config.js';
import { crawlSite, normalizeDomain, resolveCrawlOptions } from '../src/crawl.js';
import { createServer } from 'node:http';
import { startCrawlSite } from './fixtures/crawl-site.js';
import { classifySegment, extractPatterns, matchesPattern, normalizeUrl } from '../src/url-patterns.js';

let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e: any) { failed++; console.log(`✗ ${name}\n  ${e.stack ?? e.message}`); }
}

// ---------------- 部品 ----------------

await test('URLの正規化: # と計測用クエリを落とし、クエリをキー順に並べる', () => {
  assert.equal(normalizeUrl('https://ex.com/a?b=2&utm_source=x&a=1&gclid=z#top'), 'https://ex.com/a?a=1&b=2');
  assert.equal(normalizeUrl('https://ex.com/a?b=2', { ignoreQuery: true }), 'https://ex.com/a');
  assert.equal(normalizeUrl('mailto:a@ex.com'), null);
});

await test('パスの区切りの分類: 数字・日付・UUID・ハッシュ・ID は値、語は固定', () => {
  assert.equal(classifySegment('12345'), ':num');
  assert.equal(classifySegment('20240501'), ':date');
  assert.equal(classifySegment('2024-05'), ':date');
  assert.equal(classifySegment('123.html'), ':num.html');
  assert.equal(classifySegment('3f2504e0-4f89-11d3-9a0c-0305e82c3301'), ':uuid');
  assert.equal(classifySegment('a94a8fe5ccb19ba61c4c'), ':hash');
  assert.equal(classifySegment('p12345'), ':id');
  assert.equal(classifySegment('news'), null);
  assert.equal(classifySegment('top10'), null);
  assert.equal(classifySegment('index.html'), null);
});

await test('作りの違うページは、兄弟が多くてもまとめない', () => {
  const fp = (k: string) => new Set(['header', 'footer', 'nav', ...Array.from({ length: 8 }, (_, i) => `${k}-${i}`)]);
  const page = (path: string, kind: string) => ({ url: `https://ex.com${path}`, depth: 1, visited: true, targets: 3, fingerprint: fp(kind) });
  const statics = ['about', 'contact', 'privacy', 'terms', 'faq', 'help'].map((s) => page(`/${s}`, s));
  const blog = ['a', 'b', 'c', 'd', 'e'].map((s) => page(`/blog/${s}`, 'blog'));
  const pats = extractPatterns([page('/', 'top'), ...statics, ...blog]).map((p) => p.pattern);
  assert.ok(pats.includes('/blog/*'), pats.join(' '));
  for (const s of statics) assert.ok(pats.includes(new URL(s.url).pathname), `${s.url} がまとめられた: ${pats.join(' ')}`);
});

await test('パターンへの当てはめ（既存の設定がどのパターンか）', () => {
  const [p] = extractPatterns(['1', '2', '3'].map((n) => ({ url: `https://ex.com/news/${n}`, depth: 1, visited: false })));
  assert.equal(p.pattern, '/news/:num');
  assert.ok(matchesPattern(p, 'https://ex.com/news/999?utm_source=x'));
  assert.ok(!matchesPattern(p, 'https://ex.com/news/abc'));
  assert.ok(!matchesPattern(p, 'https://other.com/news/1'));
  assert.ok(!matchesPattern(p, 'https://ex.com/news/1?page=2'));
});

await test('巡回の設定の検証', () => {
  assert.equal(resolveCrawlOptions({}).maxPages, 100);
  assert.throws(() => resolveCrawlOptions({ maxPages: 0 }), /開くページ数/);
  assert.throws(() => resolveCrawlOptions({ include: ['('] }), /正規表現/);
});

await test('対象ドメインの入力: https:// やパス・*. を取り、com・co.jp だけは受け付けない', () => {
  assert.equal(normalizeDomain(''), '');
  assert.equal(normalizeDomain(' https://Example.com/path?q=1 '), 'example.com');
  assert.equal(normalizeDomain('*.example.co.jp'), 'example.co.jp');
  assert.equal(normalizeDomain('shop.example.com:8080'), 'shop.example.com');
  assert.throws(() => normalizeDomain('com'), /形式/);
  assert.throws(() => normalizeDomain('co.jp'), /広すぎ/);
  assert.throws(() => normalizeDomain('a b.com'), /形式/);
});

// ---------------- 実際に巡回する ----------------

const site = await startCrawlSite();
const { hits, visited, port, SLUGS } = site;

const { browser } = await launchBrowser('auto', true);
try {
  const cfg = resolveConfig({ url: `http://127.0.0.1:${port}/`, settleMs: 0 });
  const result = await crawlSite(browser, cfg, { maxPages: 100, delayMs: 0, concurrency: 3 });
  const byPat = new Map(result.patterns.map((p) => [p.pattern, p]));
  const pats = [...byPat.keys()];

  await test('巡回: テンプレートごとのパターンにまとまる', () => {
    for (const want of ['/', '/news', '/news?page=*', '/news/:num', '/products', '/products/*', '/products/*/:id', '/blog/*', '/about', '/contact', '/privacy', '/terms', '/faq']) {
      assert.ok(byPat.has(want), `${want} がありません: ${pats.join(' ')}`);
    }
    assert.equal(pats.length, 13, pats.join(' '));
  });
  await test('巡回: 数字で決まる形は数件だけ開き、残り（サイトマップの分も）は見つけただけにする', () => {
    const news = byPat.get('/news/:num')!;
    assert.equal(news.visited, 3);
    assert.ok(news.pages >= 21 + 10, `pages=${news.pages}`);
    assert.ok(result.stats.fromSitemap >= 21);
    assert.equal(byPat.get('/blog/*')!.pages, SLUGS.length);
  });
  await test('巡回: 代表のURLは開いたページで、クリック対象の数を持つ', () => {
    const p = byPat.get('/products/*/:id')!;
    assert.match(p.representative, /\/products\/[a-z]+\/p\d+$/);
    assert.ok((p.targets ?? 0) > 0);
    assert.ok(!result.patterns.some((x) => x.mixed), result.patterns.filter((x) => x.mixed).map((x) => x.pattern).join(' '));
  });
  await test('巡回: 転送・404・ページ以外・別サイトはパターンに入れない', () => {
    assert.ok(!pats.includes('/old') && !pats.includes('/missing'), pats.join(' '));
    assert.ok(result.pages.find((p) => p.url.endsWith('/old'))?.redirectedTo?.endsWith('/about'));
    assert.equal(result.pages.find((p) => p.url.endsWith('/missing'))?.error, 'HTTP 404');
    assert.ok(!visited.includes('/files/doc.pdf'));
    assert.ok(result.stats.offsite > 0);
  });
  await test('巡回: ログアウト・削除らしいURLは開かない', () => {
    assert.ok(!visited.includes('/logout') && !visited.includes('/account/delete'), visited.join(' '));
    assert.ok(result.stats.skippedUnsafe >= 2);
  });
  await test('巡回: GA4送信・POST は対象サイトに届かない', () => {
    assert.deepEqual(hits, []);
    assert.ok(result.stats.blockedRequests > 0);
  });
  await test('巡回: 画像は読み込まない', () => {
    assert.ok(!visited.includes('/x.png'));
  });
  await test('巡回: 対象ドメインを入れると、サブドメインのリンク・転送もたどる（他のドメインはたどらない）', async () => {
    // Host ヘッダーでサイトを分ける（*.localhost はブラウザが自分のPCとして扱う）
    const seen: string[] = [];
    const multi = createServer((req, res) => {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      seen.push(`${host}${path}`);
      const P = (multi.address() as { port: number }).port;
      if (path === '/go') { res.writeHead(302, { location: `http://shop.site.localhost:${P}/` }).end(); return; }
      if (path !== '/' || host === 'other.localhost') { res.writeHead(404).end(); return; }
      const links = host === 'www.site.localhost'
        ? ['/go', `http://shop.site.localhost:${P}/item/1`, `http://other.localhost:${P}/`]
        : ['/item/2'];
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>${host}</title>${links.map((l) => `<a href="${l}">${l}</a>`).join('')}`);
    });
    await new Promise<void>((r) => multi.listen(0, '127.0.0.1', r));
    const P = (multi.address() as { port: number }).port;
    try {
      const mcfg = resolveConfig({ url: `http://www.site.localhost:${P}/`, settleMs: 0 });
      const only = await crawlSite(browser, mcfg, { maxPages: 20, delayMs: 0, sitemap: false });
      // 転送はブラウザがたどるので転送先には一度届くが、そこからリンクはたどらない
      assert.ok(!seen.some((s) => s.startsWith('shop.') && s.includes('/item')), seen.join(' '));
      assert.match(only.pages.find((p) => p.url.endsWith('/go'))?.error ?? '', /別のサイト/);
      seen.length = 0;
      const wide = await crawlSite(browser, mcfg, { maxPages: 20, delayMs: 0, sitemap: false, domain: 'site.localhost' });
      assert.ok(seen.includes('shop.site.localhost/'), seen.join(' '));
      assert.ok(!seen.some((s) => s.startsWith('other.')), seen.join(' '));
      assert.ok(wide.pages.find((p) => p.url.endsWith('/go'))?.redirectedTo?.startsWith(`http://shop.site.localhost:${P}/`));
      // ホストごとにパターンが分かれる（同じ / でも別のパターン）
      const roots = wide.patterns.filter((p) => p.pattern === '/').map((p) => new URL(p.origin).hostname).sort();
      assert.deepEqual(roots, ['shop.site.localhost', 'www.site.localhost']);
      await assert.rejects(crawlSite(browser, mcfg, { maxPages: 1, domain: 'example.com' }), /入っていません/);
    } finally { multi.close(); }
  });
  await test('巡回: 上限で止まる（開くページ数）', async () => {
    const r = await crawlSite(browser, cfg, { maxPages: 5, delayMs: 0, sitemap: false, verifyPages: 0 });
    assert.equal(r.stats.visited, 5);
    assert.equal(r.stoppedBy, 'maxPages');
    // 確かめないと、開いていないURLだけのパターン（未確認）が残り、知らせる
    assert.ok(r.patterns.some((p) => p.visited === 0));
    assert.ok(r.warnings.some((w) => w.includes('未確認')), r.warnings.join('\n'));
  });
  await test('巡回: 上限で止まったら、開いていないパターンの代表を確かめる（サイトマップにだけ残る無いページは代表にならない）', async () => {
    const r = await crawlSite(browser, cfg, { maxPages: 5, delayMs: 0, concurrency: 3 });
    assert.equal(r.stoppedBy, 'maxPages');
    assert.ok(r.stats.visited > 5);
    assert.ok(r.stats.visited <= 5 + 50, `visited=${r.stats.visited}`);
    const left = r.patterns.filter((p) => p.visited === 0).map((p) => p.pattern);
    assert.deepEqual(left, []);
    assert.ok(!r.patterns.some((p) => p.representative.includes('/campaign/')), r.patterns.map((p) => p.representative).join(' '));
    assert.equal(r.pages.find((p) => p.url.endsWith('/campaign/old-sale'))?.error, 'HTTP 404');
    assert.ok(!r.warnings.some((w) => w.includes('未確認')), r.warnings.join('\n'));
  });
  await test('巡回: 対象にするパス・外すパス', async () => {
    const r = await crawlSite(browser, cfg, { maxPages: 30, delayMs: 0, sitemap: false, include: ['^/$', '^/products'], exclude: ['shirts'] });
    assert.ok(r.pages.every((p) => /\/$|\/products/.test(new URL(p.url).pathname)), r.pages.map((p) => p.url).join(' '));
    assert.ok(!r.pages.some((p) => p.url.includes('shirts')));
  });
  await test('巡回: 中止できる', async () => {
    const ctrl = new AbortController();
    const pr = crawlSite(browser, cfg, { maxPages: 100, delayMs: 200 }, { signal: ctrl.signal, onProgress: (p) => { if (p.visited >= 2) ctrl.abort(); } });
    await assert.rejects(pr, /中止/);
  });
} finally {
  await browser.close();
  site.server.close();
}

if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\n巡回: すべて成功');
