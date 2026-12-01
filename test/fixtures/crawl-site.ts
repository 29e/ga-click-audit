// 巡回の動作確認用のサイト（テンプレートが何種類もあるサイトを真似る）
//   トップ / ニュース一覧(?page=) / 記事 /news/:num / 商品カテゴリ /products/* / 商品 /products/*/:id / ブログ /blog/* / 固定ページ5つ
//   どのページも読み込み時に GA4 送信（sendBeacon）と POST をする（巡回では対象サイトに届かないことを確かめる）
import { createServer, type Server } from 'node:http';

export const CATS = ['shoes', 'bags', 'hats', 'caps', 'socks', 'shirts'];
export const SLUGS = ['hello-world', 'second-post', 'why-ga4', 'gtm-tips', 'release-notes', 'summer-sale', 'faq-update', 'new-office'];

const layout = (body: string, title: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<script>navigator.sendBeacon('/g/collect?v=2&en=page_view'); fetch('/api/track', { method: 'POST', body: 'x' }).catch(() => {});</script>
<script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script></head>
<body><header class="site-header"><a class="logo" href="/">TOP</a><nav class="gnav"><a href="/news">ニュース</a><a href="/products">商品</a><a href="/about">会社概要</a><a href="/logout">ログアウト</a></nav></header>
<main>${body}</main><footer class="site-footer"><a href="/privacy">プライバシー</a><a href="/terms">利用規約</a><a href="https://other.example/">外部</a></footer></body></html>`;

function page(path: string, search: URLSearchParams): [number, string] | null {
  if (path === '/') {
    return [200, layout(`<section class="hero"><h1 class="hero-title">トップ</h1></section><ul class="top-links">${[
      '/contact', '/faq', '/old', '/missing', '/account/delete', '/files/doc.pdf', '/?utm_source=mail', '/news/1#c', 'mailto:a@ex.com',
      ...SLUGS.slice(0, 4).map((s) => `/blog/${s}`)].map((h) => `<li><a href="${h}">${h}</a></li>`).join('')}</ul><button class="cta">見る</button>`, 'トップ')];
  }
  if (path === '/news') {
    const pg = Number(search.get('page') ?? 1);
    const items = Array.from({ length: 10 }, (_, i) => (pg - 1) * 10 + i + 1);
    return [200, layout(`<h1 class="list-title">ニュース</h1><ul class="list">${items.map((n) => `<li class="list-item"><a class="list-link" href="/news/${n}">記事${n}</a></li>`).join('')}</ul>
      <nav class="pager">${[1, 2, 3].map((p) => `<a class="pager-link" href="/news?page=${p}">${p}</a>`).join('')}</nav>`, 'ニュース')];
  }
  let m = path.match(/^\/news\/(\d+)$/);
  if (m) return [200, layout(`<article class="article"><h1 class="article-title">記事${m[1]}</h1><div class="article-body"><p>本文</p></div><aside class="related"><a class="related-link" href="/news/${Number(m[1]) + 1}">次</a></aside></article>`, `記事${m[1]}`)];
  if (path === '/products') return [200, layout(`<div class="cats">${CATS.map((c) => `<a class="cat-card" href="/products/${c}">${c}</a>`).join('')}</div>`, '商品')];
  m = path.match(/^\/products\/([a-z]+)$/);
  if (m && CATS.includes(m[1])) return [200, layout(`<h1 class="cat-title">${m[1]}</h1><div class="grid">${[1, 2, 3].map((i) => `<a class="product-card" href="/products/${m![1]}/p${m![1].length}00${i}">商品${i}</a>`).join('')}</div>`, m[1])];
  m = path.match(/^\/products\/([a-z]+)\/(p\d+)$/);
  if (m) return [200, layout(`<div class="pdp"><h1 class="pdp-title">${m[2]}</h1><button class="add-fav">お気に入り</button><div class="pdp-gallery"><img class="pdp-img" src="/x.png"></div></div>`, m[2])];
  m = path.match(/^\/blog\/([a-z0-9-]+)$/);
  if (m) return [200, layout(`<article class="post"><h1 class="post-title">${m[1]}</h1><div class="post-body"><p>…</p></div><div class="post-more">${SLUGS.map((s) => `<a class="post-link" href="/blog/${s}">${s}</a>`).join('')}</div></article>`, m[1])];
  const statics: Record<string, string> = {
    '/about': '<section class="about-hero"><div class="about-lead">会社概要</div><table class="about-table"><tr><td>a</td></tr></table></section>',
    '/contact': '<form class="contact-form"><input class="contact-name"><textarea class="contact-body"></textarea><button class="contact-send">送信</button></form>',
    '/privacy': '<div class="legal"><h1 class="legal-title">プライバシー</h1><ol class="legal-list"><li>…</li></ol></div>',
    '/terms': '<div class="terms"><h2 class="terms-head">規約</h2><dl class="terms-dl"><dt>1</dt><dd>…</dd></dl></div>',
    '/faq': '<div class="faq"><details class="faq-item"><summary class="faq-q">Q</summary><p class="faq-a">A</p></details></div>',
  };
  if (statics[path]) return [200, layout(statics[path], path)];
  return null;
}

const SITEMAP = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
  ...Array.from({ length: 21 }, (_, i) => `/news/${100 + i}`), ...SLUGS.slice(4).map((s) => `/blog/${s}`),
  // サイトマップにだけ残っている、もう無いページ（終わったキャンペーン）
  '/campaign/old-sale'].map((p) => `<url><loc>http://127.0.0.1:PORT${p}</loc></url>`).join('')}</urlset>`;

export async function startCrawlSite(port = 0) {
  const hits: string[] = [];   // GA4送信・POST が届いたら記録（巡回では届かないはず）
  const visited: string[] = [];
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname.endsWith('/collect') || req.method !== 'GET') { hits.push(`${req.method} ${u.pathname}`); res.writeHead(204).end(); return; }
    visited.push(u.pathname);
    if (u.pathname === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }).end(`User-agent: *\nSitemap: http://127.0.0.1:${port}/sitemap.xml\n`); return; }
    if (u.pathname === '/sitemap.xml') { res.writeHead(200, { 'content-type': 'application/xml' }).end(SITEMAP.replaceAll('PORT', String(port))); return; }
    if (u.pathname === '/old') { res.writeHead(301, { location: '/about' }).end(); return; }
    const r = page(u.pathname, u.searchParams);
    if (!r) { res.writeHead(404, { 'content-type': 'text/html' }).end('<!doctype html><title>404</title><p>not found'); return; }
    res.writeHead(r[0], { 'content-type': 'text/html; charset=utf-8' }).end(r[1]);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  return { server, port, hits, visited, SLUGS };
}

