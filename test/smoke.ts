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

const plain = await serve(4791);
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
  authed.close();
  await rm(out, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\nすべて成功');
