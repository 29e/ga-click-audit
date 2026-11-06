// 動作確認: デモサイトで判定が想定どおりか / Basic認証の成功・失敗・未設定 / CSVの読み書き
//   npm test
import { createServer, type Server } from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { runAuditWith } from '../src/audit.js';
import { resolveConfig, type Whitelist } from '../src/config.js';
import { csvToRows, rowsToCsv, rowsToWhitelist, whitelistToRows } from '../src/whitelist-rows.js';
import { contextOptionsFor, DEVICES } from '../src/devices.js';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'demo', 'site');

function serve(port: number, auth?: { user: string; pass: string }): Promise<Server> {
  const s = createServer(async (req, res) => {
    if (auth) {
      const want = 'Basic ' + Buffer.from(`${auth.user}:${auth.pass}`).toString('base64');
      if (req.headers.authorization !== want) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end('auth required');
        return;
      }
    }
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    if (p.endsWith('/collect')) { res.writeHead(204).end(); return; }
    try {
      const f = path.join(site, path.normalize(p === '/' ? 'index.html' : p));
      res.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' }).end(await readFile(f));
    } catch { res.writeHead(404).end(); }
  });
  return new Promise((r) => s.listen(port, '127.0.0.1', () => r(s)));
}

const wl = YAML.parse(await readFile(path.join(root, 'demo', 'whitelist.yml'), 'utf8')) as Whitelist;
const out = path.join(tmpdir(), `ga-click-audit-test-${process.pid}`);
const quick = { normalRuns: 1, waitAfterClickMs: 800, flushWaitMs: 500, settleMs: 200, concurrency: 4 };
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e: any) { failed++; console.log(`✗ ${name}\n  ${e.message}`); }
}

/** 副作用のあるボタン（fetch の POST）を持つページ。届いた POST の数を数える */
const posts: string[] = [];
function servePosts(port: number): Promise<Server> {
  const s = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.method === 'POST') { posts.push(p); res.writeHead(200).end('ok'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>t</title>
<button id="u" onclick="fetch('/api/update',{method:'POST'})">更新する</button>
<button id="d" onclick="fetch('/api/delete-account',{method:'POST'})">退会する</button>
<button id="c" onclick="fetch('/api/x',{method:'DELETE'})">Delete item</button>`);
  });
  return new Promise((r) => s.listen(port, '127.0.0.1', () => r(s)));
}

const plain = await serve(4791);
const unsafe = await servePosts(4793);
const authed = await serve(4792, { user: 'demo', pass: 's3cret' });
try {
  await test('デモサイトの判定（NG4 / 要確認2 / OK3）', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/index.html', ...quick, normalRuns: 2 }), whitelist: wl, outputDir: path.join(out, 'demo') }, { log: () => {} });
    assert.deepEqual([r.summary.ng, r.summary.warn, r.summary.ok], [4, 2, 3]);
    const byText = Object.fromEntries(r.results.map((x) => [x.target.text, x.issues.map((i) => i.code).sort().join(',')]));
    assert.equal(byText['キャンペーンへ'], 'lost_on_navigation');
    assert.equal(byText['シェア'], 'missing_required');
    assert.equal(byText['お気に入り'], 'unlisted_param');
    assert.equal(byText['旧ボタン'], 'unknown_event');
    assert.equal(byText['もっと見る'], 'duplicate');
    assert.equal(byText['閉じる'], 'no_hit_gtm_click');
  });
  await test('Basic認証: 正しい認証情報で通る', async () => {
    const r = await runAuditWith({
      config: resolveConfig({ url: 'http://127.0.0.1:4792/index.html', ...quick, auth: { basic: { username: 'demo', password: 's3cret' } } }),
      whitelist: wl, outputDir: path.join(out, 'auth-ok'),
    }, { log: () => {}, only: [2] });
    assert.equal(r.summary.ok, 1);
  });
  await test('Basic認証: パスワード違いは「認証に失敗」で止まる', async () => {
    await assert.rejects(runAuditWith({
      config: resolveConfig({ url: 'http://127.0.0.1:4792/index.html', ...quick, auth: { basic: { username: 'demo', password: 'wrong' } } }),
      whitelist: wl, outputDir: path.join(out, 'auth-ng'),
    }, { log: () => {} }), /Basic認証に失敗/);
  });
  await test('Basic認証: 未設定なら「認証が必要」で止まる', async () => {
    await assert.rejects(runAuditWith({
      config: resolveConfig({ url: 'http://127.0.0.1:4792/index.html', ...quick }), whitelist: wl, outputDir: path.join(out, 'auth-none'),
    }, { log: () => {} }), /Basic認証が必要/);
  });
  await test('端末: PC / iPhone / Android で UA・画面幅・タッチが切り替わる', async () => {
    const browser = await chromium.launch();
    try {
      const seen: Record<string, { ua: string; w: number; touch: number }> = {};
      for (const d of DEVICES) {
        const ctx = await browser.newContext(contextOptionsFor(resolveConfig({ url: 'http://127.0.0.1:4791/', device: d })));
        const page = await ctx.newPage();
        await page.goto('http://127.0.0.1:4791/index.html');
        seen[d] = await page.evaluate('({ ua: navigator.userAgent, w: innerWidth, touch: navigator.maxTouchPoints })');
        await ctx.close();
      }
      assert.match(seen.pc.ua, /Windows NT/); assert.doesNotMatch(seen.pc.ua, /Headless/); assert.equal(seen.pc.w, 1280); assert.equal(seen.pc.touch, 0);
      assert.match(seen.iphone.ua, /iPhone/); assert.equal(seen.iphone.w, 393); assert.ok(seen.iphone.touch > 0);
      assert.match(seen.android.ua, /Android/); assert.equal(seen.android.w, 412); assert.ok(seen.android.touch > 0);
      const custom = contextOptionsFor(resolveConfig({ url: 'http://x/', device: 'iphone', userAgent: 'MyApp/1.0' }));
      assert.equal(custom.userAgent, 'MyApp/1.0');
    } finally { await browser.close(); }
  });
  for (const device of ['iphone', 'android'] as const) {
    await test(`端末: ${device} でもクリックと判定が動く`, async () => {
      const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/index.html', ...quick, device }), whitelist: wl, outputDir: path.join(out, device) }, { log: () => {} });
      const byText = Object.fromEntries(r.results.map((x) => [x.target.text, x.status]));
      assert.equal(byText['資料をダウンロード'], 'ok');
      assert.equal(byText['シェア'], 'ng');
      assert.equal(byText['詳細を見る'], 'ok');
    });
  }
  const member = { url: 'http://127.0.0.1:4791/member.html', ...quick, login: { checkSelector: '.user-name', loginUrlPattern: 'login\\.html' } };
  const session = { cookies: [{ name: 'demo_login', value: '1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const }], origins: [] };
  await test('ログイン: 保存したログイン状態で会員ページを監査でき、ログアウトは押さない', async () => {
    const cfg = resolveConfig(member);
    cfg.storageState = session;
    const r = await runAuditWith({ config: cfg, whitelist: null, outputDir: path.join(out, 'member') }, { log: () => {} });
    const texts = r.results.map((x) => x.target.text);
    assert.deepEqual(texts.sort(), ['クーポン', 'ポイント履歴']);
    assert.ok(r.results.every((x) => x.checks.some((c) => c.event.name === 'member_menu')));
  });
  await test('ログイン: ログイン状態が無ければ「ログインしていません」で止まる', async () => {
    await assert.rejects(runAuditWith({ config: resolveConfig(member), whitelist: null, outputDir: path.join(out, 'member-ng') }, { log: () => {} }), /ログインしていません.*ログイン画面/);
  });
  await test('ログイン: 期限切れ（要素が無い）は「ログインが切れています」で止まる', async () => {
    const cfg = resolveConfig({ ...member, login: { checkSelector: '.not-exist' } });
    cfg.storageState = session;
    await assert.rejects(runAuditWith({ config: cfg, whitelist: null, outputDir: path.join(out, 'member-exp') }, { log: () => {} }), /ログインが切れています/);
  });
  await test('ログイン: ログアウト除外をオフにすると対象に入る', async () => {
    const cfg = resolveConfig({ ...member, excludeLogout: false });
    cfg.storageState = session;
    const r = await runAuditWith({ config: cfg, whitelist: null, outputDir: path.join(out, 'member-lo') }, { log: () => {}, only: [1] });
    assert.equal(r.results[0].target.text, 'ログアウト');
  });
  await test('スマホ幅で画面の外にある要素（横スライド）があっても止まらない', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/carousel.html', ...quick, device: 'iphone' }), whitelist: null, outputDir: path.join(out, 'carousel') }, { log: () => {} });
    assert.equal(r.results.length, 3);
    assert.equal(r.results.filter((x) => x.target.offscreen).length, 2);
    assert.ok(!r.results[0].target.offscreen);
  });
  await test('H1: 記録中の POST は既定で遮断し、退会・削除らしいボタンは押さない', async () => {
    posts.length = 0;
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4793/', ...quick }), whitelist: null, outputDir: path.join(out, 'unsafe-default') }, { log: () => {} });
    assert.deepEqual(r.results.map((x) => x.target.text), ['更新する']);
    assert.equal(posts.length, 0, `届いたPOST: ${posts}`);
    assert.ok(r.results[0].runs.some((x) => (x.blockedCount ?? 0) > 0), '遮断した記録がある');
  });
  await test('H1: allowUnsafeRequests と excludeDangerous=false で従来どおり通る', async () => {
    posts.length = 0;
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4793/', ...quick, normalRuns: 1, excludeDangerous: false, network: { allowUnsafeRequests: true } }), whitelist: null, outputDir: path.join(out, 'unsafe-on') }, { log: () => {} });
    assert.equal(r.results.length, 3);
    assert.ok(posts.includes('/api/update') && posts.includes('/api/delete-account'));
  });
  await test('CSV: 書き出し→読み込みでホワイトリストが一致（日本語の区分・BOMも可）', async () => {
    const rows = whitelistToRows(wl);
    assert.deepEqual(rowsToWhitelist(csvToRows(rowsToCsv(rows))).events, rowsToWhitelist(rows).events);
    const jp = csvToRows('﻿イベント名,パラメータ,区分,許可値\r\nclick_cta,cta_name,必須,"a|b"\r\nclick_cta,section,任意,\r\n*,page_type,共通,\r\n');
    const w = rowsToWhitelist(jp);
    assert.deepEqual(w.events.click_cta, { required: ['cta_name'], optional: ['section'], values: { cta_name: ['a', 'b'] } });
    assert.deepEqual(w.globalParams, ['page_type']);
  });
} finally {
  plain.close();
  unsafe.close();
  authed.close();
  await rm(out, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\nすべて成功');
