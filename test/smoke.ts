// 動作確認: デモサイトで判定が想定どおりか / Basic認証の成功・失敗・未設定 / CSVの読み書き
//   npm test
import { createServer, type Server } from 'node:http';
import { readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { runAuditWith } from '../src/audit.js';
import { resolveConfig, type Whitelist } from '../src/config.js';
import { filterStorageState, registrableDomain } from '../src/session-filter.js';
import { checkEvent, ga4Limits, judge } from '../src/judge.js';
import { parseCollect } from '../src/collect.js';
import { initScript } from '../src/browser-scripts.js';
import { mergeBodilessHits } from '../src/runner.js';
import { regexRisk, regexTest, RegexTimeoutError } from '../src/safe-regex.js';
import { csvToRows, rowsToCsv, rowsToWhitelist, whitelistToRows } from '../src/whitelist-rows.js';
import { contextOptionsFor, DEVICES } from '../src/devices.js';
import { chromium } from 'playwright';
import ExcelJS from 'exceljs';
import { buildXlsx, jpegSize, xlsxFileName } from '../src/export-xlsx.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'demo', 'site');

/** デモサーバーが受けた POST（GA4の送信以外）。H1: 監査中に本番へ POST が届かないことの確認に使う */
const demoPosts: string[] = [];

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
    if (req.method === 'POST') demoPosts.push(p);
    try {
      const f = path.join(site, path.normalize(p === '/' ? 'index.html' : p));
      const body = await readFile(f); // 先に読む（無いファイルで 200 を書いた後に 404 を書こうとして落ちないように）
      res.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' }).end(body);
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

/** binding に不正・巨大な値を送ってくるページ（メインフレームとサブフレームの両方から） */
function serveHostile(port: number): Promise<Server> {
  const s = createServer((req, res) => {
    // 読み込まれた iframe（広告枠の代わり）が自分で本物の GA4 送信をする
    if (req.url?.startsWith('/frame')) {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><script>
fetch('/g/collect?v=2&tid=G-AD&_s=1&en=real_from_iframe', { method: 'POST', body: '' });
</script>`);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>t</title>
<button id="g" onclick="go()">go</button>
<script>
function go() {
  const r = window.__gaAuditReport;
  r({ kind: 'hit', url: 'https://x.example/g/collect?en=fake_main', body: {} });
  r({ kind: 'hit', url: 5, body: null });
  r({ kind: 'dl', entry: (() => { const a = {}; a.self = a; return a; })() });
  r(null); r('x');
  const big = 'x'.repeat(100000);
  for (let i = 0; i < 600; i++) r({ kind: 'dl', entry: { big } });
  const f = document.createElement('iframe');
  f.srcdoc = '<script>window.__gaAuditReport({kind:"hit",url:"https://x.example/g/collect?en=fake_from_iframe",body:""});window.__gaAuditReport({kind:"dl",entry:{event:"fake_dl"}})<\\/script>';
  document.body.append(f);
  const f2 = document.createElement('iframe');
  f2.src = '/frame';
  document.body.append(f2);
}
</script>`);
  });
  return new Promise((r) => s.listen(port, '127.0.0.1', () => r(s)));
}

const plain = await serve(4791);
const hostile = await serveHostile(4794);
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
  await test('ページを開いたときの送信: page_view も判定し、下書き・Excel にも入る（オフなら記録しない）', async () => {
    const cfg = { url: 'http://127.0.0.1:4791/index.html', ...quick, checkPageLoad: true };
    const r = await runAuditWith({ config: resolveConfig(cfg), whitelist: wl, outputDir: path.join(out, 'pageload') }, { log: () => {}, only: [1] });
    assert.ok(r.pageLoad, 'pageLoad がありません');
    assert.equal(r.pageLoad!.status, 'ng');
    assert.deepEqual(r.pageLoad!.checks.map((c) => c.event.name), ['page_view']);
    // ページのURL・題名も page_view のパラメータとして判定する
    assert.equal(r.pageLoad!.checks[0].event.params.page_location, 'http://127.0.0.1:4791/index.html');
    assert.ok(r.pageLoad!.checks[0].event.params.page_title);
    assert.ok(r.pageLoad!.issues.some((i) => i.code === 'unknown_event' && i.event === 'page_view'), JSON.stringify(r.pageLoad!.issues));
    // 判定の数に「ページを開いたとき」も入る
    assert.equal(r.summary.ng + r.summary.warn + r.summary.ok, r.summary.targets + 1);
    assert.ok(r.draft.events.page_view, '下書きに page_view がありません');
    const saved = JSON.parse(await readFile(path.join(out, 'pageload', 'results.json'), 'utf8'));
    assert.equal(saved.pageLoad.status, 'ng');
    assert.match(await readFile(path.join(out, 'pageload', 'index.html'), 'utf8'), /ページを開いたとき/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.join(out, 'pageload', 'results.xlsx'));
    const pmText = wb.getWorksheet('パラメータ明細')!.getSheetValues().flat().map(String).join('\n');
    assert.match(pmText, /ページを開いたとき/);
    // ホワイトリストに page_view を足せば OK になる
    const pvParams = Object.keys(r.pageLoad!.checks[0].event.params);
    const wl2 = { ...wl!, events: { ...wl!.events, page_view: { optional: pvParams } } };
    const r2 = await runAuditWith({ config: resolveConfig(cfg), whitelist: wl2, outputDir: path.join(out, 'pageload2') }, { log: () => {}, only: [1] });
    assert.equal(r2.pageLoad!.status, 'ok', JSON.stringify(r2.pageLoad!.issues));
    // オフ（既定）なら記録しない
    const r3 = await runAuditWith({ config: resolveConfig({ ...cfg, checkPageLoad: false }), whitelist: wl, outputDir: path.join(out, 'pageload3') }, { log: () => {}, only: [1] });
    assert.equal(r3.pageLoad, null);
    assert.equal(r3.summary.ng + r3.summary.warn + r3.summary.ok, r3.summary.targets);
  });
  await test('Excel: Claudeへの指示を先頭に、要素・判定・パラメータ・問題・実行明細・ホワイトリストが入る（画像つきも作れる）', async () => {
    const dir = path.join(out, 'demo');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.join(dir, 'results.xlsx'));
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['Claudeへの指示', '概要', '要素一覧', 'パラメータ明細', '問題一覧', '実行明細', 'dataLayer', 'ホワイトリスト']);
    const guideText = wb.getWorksheet('Claudeへの指示')!.getSheetValues().flat().map(String).join('\n');
    assert.match(guideText, /検証してほしいこと/);
    assert.match(guideText, /lost_on_navigation/);
    // 実行明細: 通常・遷移停止の各回が入り、遷移停止の観測が判定の基準になる
    const rs = wb.getWorksheet('実行明細')!;
    const rsHead = (rs.getRow(1).values as string[]).filter(Boolean);
    const rsRows = Array.from({ length: rs.rowCount - 1 }, (_, i) => rs.getRow(i + 2));
    const rsCol = (name: string) => rsHead.indexOf(name) + 1;
    assert.ok(rsRows.some((r) => r.getCell(rsCol('モード')).value === '遷移停止' && r.getCell(rsCol('扱い')).value === '判定の基準'));
    assert.ok(rsRows.some((r) => r.getCell(rsCol('モード')).value === '通常'));
    // ホワイトリスト: 観測数つき。設定は概要に入る（パスワードは入らない）
    const wlRows = wb.getWorksheet('ホワイトリスト')!.getSheetValues().flat().map(String);
    assert.ok(wlRows.includes('click_cta'));
    const ovText = wb.getWorksheet('概要')!.getSheetValues().flat().map(String).join('\n');
    assert.match(ovText, /通常モードの回数/);
    assert.equal(wb.getWorksheet('問題一覧')!.getRow(1).values instanceof Array && (wb.getWorksheet('問題一覧')!.getRow(1).values as string[]).includes('問題コード'), true);
    const el = wb.getWorksheet('要素一覧')!;
    assert.equal(el.rowCount, 1 + 9);
    const head = (el.getRow(1).values as string[]).filter(Boolean);
    const col = (name: string) => head.indexOf(name) + 1;
    const statuses = Array.from({ length: 9 }, (_, i) => String(el.getRow(i + 2).getCell(col('判定')).value));
    assert.deepEqual([statuses.filter((x) => x === 'NG').length, statuses.filter((x) => x === '要確認').length, statuses.filter((x) => x === 'OK').length], [4, 2, 3]);
    const share = Array.from({ length: 9 }, (_, i) => el.getRow(i + 2)).find((r) => r.getCell(col('要素の文字')).value === 'シェア')!;
    assert.match(String(share.getCell(col('問題点')).value), /content_type/);
    const pm = wb.getWorksheet('パラメータ明細')!;
    const rows = Array.from({ length: pm.rowCount - 1 }, (_, i) => (pm.getRow(i + 2).values as unknown[]).map(String));
    assert.ok(rows.some((r) => r.includes('click_cta') && r.includes('cta_name') && r.includes('download')));
    assert.ok(rows.some((r) => r.includes('debug_flag') && r.includes('登録外') && r.includes('NG')));
    const is = wb.getWorksheet('問題一覧')!;
    assert.ok(is.rowCount - 1 >= 6);
    // 画像つき
    const file = JSON.parse(await readFile(path.join(dir, 'results.json'), 'utf8'));
    const crops = new Map<number, Buffer>();
    for (const r of file.results) crops.set(r.target.index, await readFile(path.join(dir, 'crops', `${r.target.index}.jpg`)));
    assert.ok(jpegSize(crops.get(1)!)?.width);
    const withImg = new ExcelJS.Workbook();
    await withImg.xlsx.load(await buildXlsx(file, { crops }) as any);
    assert.equal(withImg.getWorksheet('要素一覧')!.getImages().length, 9);
    assert.equal(xlsxFileName({ name: 'a/b:c', startedAt: '2026-11-06T01:02:00Z', device: 'iphone' }).replace(/_\d{8}_\d{4}_/, '_X_'), 'a_b_c_X_iPhone.xlsx');
  });
  await test('シナリオ: メニュー・モーダル・スクロールで出る要素も、手順を行ってからクリックできる', async () => {
    demoPosts.length = 0;
    const config = resolveConfig({
      url: 'http://127.0.0.1:4791/scenario.html', ...quick,
      scenarios: [
        { name: 'メニューを開く', steps: [{ type: 'click', selector: '#menu-btn' }, { type: 'waitFor', selector: '#menu a' }] },
        { name: 'モーダルを開く', scope: '.modal', steps: [{ type: 'click', selector: '#open-modal' }] },
        { name: '一番下まで', steps: [{ type: 'scroll' }, { type: 'wait', ms: 800 }] },
        { name: '手順が失敗する', steps: [{ type: 'click', selector: '#nope' }] },
      ],
    });
    const dir = path.join(out, 'scn');
    const r = await runAuditWith({ config, whitelist: null, outputDir: dir }, { log: () => {} });
    const by = Object.fromEntries(r.results.map((x) => [x.target.text, x]));
    const events = (t: string) => [...new Set(by[t].checks.map((c) => c.event.name))];
    // 初期表示の要素
    for (const t of ['メニュー', 'モーダルを開く', 'ヒーローのボタン']) { assert.ok(by[t], t); assert.equal(by[t].target.scenario, undefined, t); }
    assert.deepEqual(events('ヒーローのボタン'), ['hero_click']);
    // シナリオ: メニューの中（初期表示では見えない）
    assert.equal(by['ニュース'].target.scenario, 'メニューを開く');
    assert.deepEqual(events('ニュース'), ['menu_click']);
    assert.deepEqual(events('設定'), ['menu_click']);
    assert.equal(by['メニュー'].target.scenario, undefined, '初期表示にある要素は、シナリオで重ねて対象にしない');
    // モーダル（固定表示。scope 内の要素すべて）
    for (const t of ['OK', 'キャンセル', '閉じる']) assert.equal(by[t].target.scenario, 'モーダルを開く', t);
    assert.deepEqual(events('OK'), ['modal_click']);
    // スクロールで遅れて出る要素
    assert.equal(by['遅れて出るボタン'].target.scenario, '一番下まで');
    assert.deepEqual(events('遅れて出るボタン'), ['lazy_click']);
    // 手順が失敗したシナリオは理由つきで記録され、ほかは続く
    const file = JSON.parse(await readFile(path.join(dir, 'results.json'), 'utf8'));
    const failed = file.scenarios.find((x: any) => x.name === '手順が失敗する');
    assert.match(failed.error, /手順1.*クリック.*#nope/);
    assert.equal(failed.targets, 0);
    assert.equal(file.scenarios.find((x: any) => x.name === 'メニューを開く').targets, 4 - 1); // 退会する は押さない
    // 退会らしい要素は押さず、理由つきで残す
    assert.ok(file.scenarios[0].skipped.some((x: any) => x.text === '退会する'));
    assert.equal(by['退会する'], undefined);
    // レポートにも、シナリオの中で除外した要素まで含めて載る
    const html = await readFile(path.join(dir, 'index.html'), 'utf8');
    assert.match(html, /安全のためクリックしなかった要素（1件）/);
    assert.match(html, /シナリオ: メニューを開く/);
    assert.match(html, /手順が失敗したシナリオがあります/);
    // 固定表示のモーダルの要素も、切り抜き画像が撮れている
    assert.ok((await stat(path.join(dir, 'crops', `${by['OK'].target.index}.jpg`))).size > 500);
    // H1: 「サーバーに送信」ボタン（fetch の POST）を押しても、デモサーバーには届かない
    assert.ok(by['サーバーに送信']);
    assert.deepEqual(demoPosts, [], `POST が届いた: ${demoPosts.join(',')}`);
    // Excel にもシナリオ名が入る
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.join(dir, 'results.xlsx'));
    const el = wb.getWorksheet('要素一覧')!;
    const head = (el.getRow(1).values as string[]).filter(Boolean);
    const col = head.indexOf('シナリオ') + 1;
    assert.ok(col > 0);
    const names = Array.from({ length: el.rowCount - 1 }, (_, i) => String(el.getRow(i + 2).getCell(col).value));
    assert.ok(names.includes('初期表示') && names.includes('モーダルを開く'));
  });
  await test('シナリオ: 手順の途中の POST も遮断する（H1）', async () => {
    demoPosts.length = 0;
    const config = resolveConfig({
      url: 'http://127.0.0.1:4791/scenario.html', ...quick,
      scenarios: [{ name: '送信ボタンを押してから', steps: [{ type: 'click', selector: '#menu-btn' }, { type: 'click', selector: '#post-btn' }] }],
    });
    await runAuditWith({ config, whitelist: null, outputDir: path.join(out, 'scn-post') }, { log: () => {}, only: [1] });
    const file = JSON.parse(await readFile(path.join(out, 'scn-post', 'results.json'), 'utf8'));
    assert.deepEqual(demoPosts, [], `手順の POST が届いた: ${demoPosts.join(',')}`);
    assert.ok(file.scenarios[0].targets >= 1);
  });
  await test('シナリオ: 設定の検証（手順の不足・不正な値・上限）', async () => {
    const bad = (scenarios: unknown) => assert.throws(() => resolveConfig({ url: 'http://x/', scenarios } as any), /シナリオ/);
    bad([{ name: '', steps: [{ type: 'click', selector: '#a' }] }]);
    bad([{ name: 'a', steps: [{ type: 'click' }] }]);
    bad([{ name: 'a', steps: [{ type: 'wait', ms: 999999 }] }]);
    bad([{ name: 'a', steps: [{ type: 'press', value: 'bad key!' }] }]);
    bad([{ name: 'a', steps: [{ type: 'zzz' }] }]);
    bad([{ name: 'a', steps: [] }]);
    bad(Array.from({ length: 21 }, (_, i) => ({ name: `n${i}`, steps: [{ type: 'wait', ms: 1 }] })));
    assert.equal(resolveConfig({ url: 'http://x/', scenarios: [{ name: '', steps: [] }] }).scenarios, undefined);
    const ok = resolveConfig({ url: 'http://x/', scenarios: [{ name: ' a ', scope: ' .m ', steps: [{ type: 'fill', selector: ' #q ', value: 'x' }, { type: 'press', value: 'Enter' }, { type: 'scroll' }] }] }).scenarios!;
    assert.deepEqual(ok, [{ name: 'a', scope: '.m', steps: [{ type: 'fill', selector: '#q', value: 'x' }, { type: 'press', value: 'Enter' }, { type: 'scroll' }] }]);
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
  await test('Basic認証: Google Chrome でも「認証が必要」「認証に失敗」で止まる（Chrome は 401 を例外にする）', async () => {
    const hasChrome = await chromium.launch({ channel: 'chrome' }).then((b) => b.close().then(() => true), () => false);
    if (!hasChrome) { console.log('  （Google Chrome が無いので省略）'); return; }
    await assert.rejects(runAuditWith({
      config: resolveConfig({ url: 'http://127.0.0.1:4792/index.html', ...quick, browser: 'chrome' }), whitelist: wl, outputDir: path.join(out, 'auth-none-chrome'),
    }, { log: () => {} }), /Basic認証が必要/);
    await assert.rejects(runAuditWith({
      config: resolveConfig({ url: 'http://127.0.0.1:4792/index.html', ...quick, browser: 'chrome', auth: { basic: { username: 'x', password: 'wrong' } } }), whitelist: wl, outputDir: path.join(out, 'auth-bad-chrome'),
    }, { log: () => {} }), /Basic認証に失敗/);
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
  await test('押した瞬間に動くカルーセルで、クリックが別の要素に当たったことを見つける', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/peek.html', ...quick }), whitelist: null, outputDir: path.join(out, 'peek') }, { log: () => {} });
    const byText = Object.fromEntries(r.results.map((x) => [x.target.text, x]));
    // 表示中のスライドは普通にクリックできる
    assert.deepEqual(byText['バナー1'].issues.map((i) => i.code), []);
    assert.ok(byText['バナー1'].runs.every((x) => x.clickHit?.ok === true));
    // 隣のスライドは押すと動くので click は並び全体（ul）で起きる。「GA4送信なし」ではなく「別の要素に当たった」にする
    assert.deepEqual(byText['バナー2'].issues.map((i) => i.code), ['click_missed']);
    assert.match(byText['バナー2'].issues[0].message, /ul#peek-list/);
    assert.deepEqual(byText['バナー2'].navigations, []);
  });
  await test('クリックが外れた回だけ見えた送信は判定に使わない', async () => {
    const ev = { name: 'select_content', params: { item_id: 'list' }, userProps: {}, t: 50, sources: ['network' as const], onOrigin: true, ignored: false };
    const run = (mode: 'normal' | 'hold', ok: boolean) => ({ mode, rawHits: [], navigations: [], events: [ev], dataLayer: [], clickHit: ok ? { ok } : { ok, on: 'ul#list' } });
    const target = { index: 1, selector: 'a', text: 'x' } as any;
    const all = judge(target, [run('normal', false), run('hold', false)], null);
    assert.deepEqual(all.issues.map((i) => i.code), ['click_missed']);
    assert.equal(all.checks.length, 0);
    assert.equal(all.otherEvents.length, 1, '見えた送信は判定外に残す');
    // 一部の回だけ外れたときは、届いた回の結果で判定を続ける
    const some = judge(target, [run('normal', true), run('normal', false), run('hold', true)], null);
    assert.deepEqual(some.issues.map((i) => i.code), ['click_missed']);
    assert.match(some.issues[0].message, /1\/3 回/);
    assert.equal(some.checks.length, 1);
  });
  await test('クリックと関係なく時間で送られるイベント（カルーセルの表示計測）を欠損・重複と判定しない', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/autoplay.html', ...quick }), whitelist: null, outputDir: path.join(out, 'autoplay') }, { log: () => {} });
    const byText = Object.fromEntries(r.results.map((x) => [x.target.text, x]));
    assert.deepEqual(byText['記事へ'].issues.map((i) => i.code), []);
    const late = byText['記事へ'].otherEvents.find((e) => e.lateTrigger);
    assert.ok(late && late.params.content_type === 'banner_impression' && /carousel\.impression/.test(late.lateTrigger!), '表示計測は判定外に入る');
    // 本当の欠損（タグの発火が遅れて遷移に負ける）は今までどおり見つける
    assert.deepEqual(byText['遅いキャンペーン'].issues.map((i) => i.code), ['lost_on_navigation']);
    // clickWindowMs: 0 で除外をやめると、従来どおり誤って欠損・重複になる
    const off = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/autoplay.html', ...quick, clickWindowMs: 0 }), whitelist: null, outputDir: path.join(out, 'autoplay-off') }, { log: () => {}, only: [byText['記事へ'].target.index] });
    assert.deepEqual(off.results[0].issues.map((i) => i.code).sort(), ['duplicate', 'lost_on_navigation']);
  });
  await test('同じサイトの iframe の中のボタンもクリックして判定する（別オリジンの iframe は対象にしない・設定でオフにできる）', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/frame.html', ...quick }), whitelist: null, outputDir: path.join(out, 'frame') }, { log: () => {} });
    assert.deepEqual(r.results.map((x) => x.target.text).sort(), ['中のボタン', '外のボタン']);
    const inner = r.results.find((x) => x.target.text === '中のボタン')!;
    assert.equal(inner.target.frame, '#widget');
    assert.deepEqual(inner.issues.map((i) => i.code), []);
    assert.deepEqual(inner.checks.map((c) => [c.event.name, c.event.params.cta_name]), [['click_cta', 'inner']]);
    const outer = r.results.find((x) => x.target.text === '外のボタン')!;
    assert.ok(inner.target.box.y > outer.target.box.y + outer.target.box.height, '位置は iframe の分だけずれてページ上の座標になる');
    const off = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/frame.html', ...quick, targets: { iframes: false } as any }), whitelist: null, outputDir: path.join(out, 'frame-off') }, { log: () => {} });
    assert.deepEqual(off.results.map((x) => x.target.text), ['外のボタン']);
  });
  await test('要素を押す前に送られたイベント（表示計測）は判定に使わない', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/shelf.html', ...quick }), whitelist: null, outputDir: path.join(out, 'shelf') }, { log: () => {} });
    const d = r.results.find((x) => x.target.text === 'ドラマ1')!;
    assert.deepEqual(d.issues.map((i) => i.code), []);
    assert.deepEqual(d.checks.map((c) => c.event.name), ['select_content']);
    assert.ok(d.runs.every((x) => typeof x.pressT === 'number'), '押し始めの時刻を記録している');
    assert.ok(d.otherEvents.some((e) => e.name === 'view_item_list' && e.beforePress), '表示計測は「押す前」として判定外に入る');
  });
  await test('押す前の送信が回によって出たり出なかったりしても、遷移で欠損にしない', async () => {
    const ev = (name: string, t: number) => ({ name, params: {}, userProps: {}, t, sources: ['network' as const], onOrigin: true, ignored: false });
    const run = (mode: 'normal' | 'hold', events: ReturnType<typeof ev>[], pressT?: number) => ({ mode, rawHits: [], navigations: [], events, dataLayer: [], ...(pressT === undefined ? {} : { pressT }) });
    const target = { index: 1, selector: 'a', text: 'x' } as any;
    // 遷移停止モードでだけ、押す前（26ms）に表示計測が出た。押し始めは40ms
    const r = judge(target, [run('normal', [ev('click', 60)], 40), run('hold', [ev('imp', 26), ev('click', 60)], 40)], null);
    assert.deepEqual(r.issues.map((i) => i.code), []);
    assert.deepEqual(r.checks.map((c) => c.event.name), ['click']);
    assert.deepEqual(r.otherEvents.map((e) => [e.name, e.beforePress]), [['imp', true]]);
    // 押し始めが分からない回（古い結果など）は今までどおり
    const old = judge(target, [run('normal', [ev('click', 60)]), run('hold', [ev('imp', 26), ev('click', 60)])], null);
    assert.deepEqual(old.issues.map((i) => i.code), ['lost_on_navigation']);
  });
  await test('一覧を作ったときと押したときで要素が入れ替わっていたら、その送信を判定に使わない', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4791/latest.html', ...quick }), whitelist: null, outputDir: path.join(out, 'latest') }, { log: () => {} });
    const byText = Object.fromEntries(r.results.map((x) => [x.target.text, x]));
    const changed = byText['新着記事'];
    assert.deepEqual(changed.issues.map((i) => i.code), ['target_changed']);
    assert.equal(changed.status, 'warn');
    assert.equal(changed.checks.length, 0, '押したのは別の記事なので判定に使わない');
    assert.ok(changed.runs.every((x) => x.targetChanged && x.targetChanged.href !== changed.target.href));
    assert.deepEqual(byText['いつもの記事'].issues.map((i) => i.code), []);
    assert.ok(byText['いつもの記事'].runs.every((x) => !x.targetChanged));
  });
  await test('GA4 360 ではパラメータ値の上限を500文字にする', async () => {
    const w: Whitelist = { events: { e: { required: ['p'], values: { p: { pattern: '^x+$' } } } } };
    const ev = (n: number) => ({ name: 'e', params: { p: 'x'.repeat(n) }, userProps: {}, t: 0, sources: ['network' as const], onOrigin: true, ignored: false });
    assert.deepEqual(checkEvent(ev(135), w).issues.map((i) => i.code), ['over_limit']);
    assert.match(checkEvent(ev(135), w).issues[0].message, /上限は100文字/);
    assert.deepEqual(checkEvent(ev(135), w, ga4Limits(true)).issues, []);
    assert.match(checkEvent(ev(501), w, ga4Limits(true)).issues[0].message, /上限は500文字/);
    assert.equal(resolveConfig({ url: 'https://example.com/' }).ga360, false);
  });
  await test('GA4 の上限（パラメータ数・名前の長さ・ユーザープロパティ）は標準と 360 で切り替え、ホワイトリストが無くても判定する', async () => {
    const mk = (params: Record<string, string>, userProps: Record<string, string> = {}, name = 'e') => ({ name, params, userProps, t: 0, sources: ['network' as const], onOrigin: true, ignored: false });
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, 'v']));
    const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);
    assert.deepEqual(codes(checkEvent(mk(many(25)), null)), []);
    assert.match(checkEvent(mk(many(26)), null).issues[0].message, /26個。GA4の上限は1イベント25個/);
    assert.deepEqual(codes(checkEvent(mk(many(100)), null, ga4Limits(true))), []);
    assert.deepEqual(codes(checkEvent(mk(many(101)), null, ga4Limits(true))), ['over_limit']);
    // 名前の長さは 360 でも同じ
    assert.deepEqual(codes(checkEvent(mk({}, {}, 'e'.repeat(41)), null, ga4Limits(true))), ['over_limit']);
    assert.deepEqual(codes(checkEvent(mk({ ['p'.repeat(41)]: 'v' }), null, ga4Limits(true))), ['over_limit']);
    // ホワイトリスト無しでも値の長さを見て、行を NG にする
    const long = checkEvent(mk({ link_text: 'x'.repeat(101) }), null);
    assert.deepEqual(codes(long), ['over_limit']);
    assert.equal(long.check.rows[0].ok, false);
    // page_location 等は別の上限
    assert.deepEqual(codes(checkEvent(mk({ page_location: 'x'.repeat(1000), page_title: 'x'.repeat(300) }), null)), []);
    assert.deepEqual(codes(checkEvent(mk({ page_title: 'x'.repeat(301) }), null)), ['over_limit']);
    assert.deepEqual(codes(checkEvent(mk({ page_title: 'x'.repeat(301) }), null, ga4Limits(true))), []);
    // ユーザープロパティ: 数は 25 / 100、名前24文字・値36文字は共通
    const ups = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`u${i}`, 'v']));
    assert.deepEqual(codes(checkEvent(mk({}, ups(26)), null)), ['over_limit']);
    assert.deepEqual(codes(checkEvent(mk({}, ups(26)), null, ga4Limits(true))), []);
    assert.deepEqual(codes(checkEvent(mk({}, { u: 'x'.repeat(37) }), null, ga4Limits(true))), ['over_limit']);
    assert.deepEqual(codes(checkEvent(mk({}, { ['u'.repeat(25)]: 'v' }), null, ga4Limits(true))), ['over_limit']);
  });
  await test('遅れた push の後でも、通常モードで送られていたイベント（まとめ送信）は判定に残す', async () => {
    const ev = (name: string, t: number, params: Record<string, string> = {}) => ({ name, params, userProps: {}, t, sources: ['network' as const], onOrigin: true, ignored: false });
    const run = (mode: 'normal' | 'hold', events: ReturnType<typeof ev>[], dl: [number, string][] = []) =>
      ({ mode, rawHits: [], navigations: [], events, dataLayer: dl.map(([t, event]) => ({ t, entry: { event } })) });
    const target = { index: 1, selector: 'a', text: 'x' } as any;
    // 遷移停止モードではクリックのイベントがまとめ送信で1.5秒後に出た。1.1秒後に関係ない push がある
    const r = judge(target, [run('normal', [ev('click_a', 80, { id: '1' })]), run('hold', [ev('click_a', 1550, { id: '1' }), ev('imp', 1560)], [[50, 'gtm.click'], [1100, 'heartbeat']])], null);
    assert.deepEqual(r.issues.map((i) => i.code), []);
    assert.deepEqual(r.checks.map((c) => c.event.name), ['click_a']);
    assert.deepEqual(r.otherEvents.map((e) => [e.name, e.lateTrigger]), [['imp', 'heartbeat（1100ms）']]);
    // 遅れた push が無ければ何も外さない（従来どおり欠損として見つける）
    const r2 = judge(target, [run('normal', []), run('hold', [ev('click_a', 1550)], [[50, 'gtm.click']])], null);
    assert.deepEqual(r2.issues.map((i) => i.code), ['lost_on_navigation']);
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
  await test('M4/M5: 不正・巨大な binding 入力でも監査は落ちず、サブフレームの送信は判定に使わず、件数・大きさを抑える', async () => {
    const r = await runAuditWith({ config: resolveConfig({ url: 'http://127.0.0.1:4794/', ...quick }), whitelist: null, outputDir: path.join(out, 'hostile') }, { log: () => {} });
    const runs = r.results.flatMap((x) => x.runs);
    assert.ok(runs.length > 0);
    assert.ok(runs.every((x) => !x.error), runs.map((x) => x.error).join());
    // iframe からの送信（フック経由の偽物も、通信として見えた本物も）はクリック元のイベントとして判定しない
    const fromFrames = runs.flatMap((x) => x.events).filter((e) => e.name === 'fake_from_iframe' || e.name === 'real_from_iframe');
    assert.ok(runs.some((x) => x.events.some((e) => e.name === 'real_from_iframe')), 'iframe の本物の送信は記録される');
    assert.ok(fromFrames.every((e) => !e.onOrigin), JSON.stringify(fromFrames.map((e) => [e.name, e.onOrigin, e.sources])));
    assert.ok(r.results.every((x) => x.checks.every((c) => !['fake_from_iframe', 'real_from_iframe'].includes(c.event.name))), 'iframe の送信は判定に使わない');
    assert.ok(!runs.some((x) => x.dataLayer.some((d) => d.entry?.event === 'fake_dl')), 'iframe からの dl は無視');
    for (const x of runs) {
      assert.ok(x.dataLayer.length <= 500);
      assert.ok(x.dataLayer.every((d) => JSON.stringify(d.entry).length < 16 * 1024));
      assert.ok(x.dataLayer.some((d) => d.entry?.__truncated === true));
    }
  });
  await test('ページ内フック: Blob・Request・バイト列の本文も読み、通信側と同じ文字列になる', async () => {
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext();
      const hooked = new Map<string, string | null>();
      const net = new Map<string, string | null>();
      await ctx.exposeBinding('__gaAuditReport', (_src, p: any) => { if (p?.kind === 'hit') hooked.set(new URL(p.url).searchParams.get('_s')!, p.body); });
      await ctx.addInitScript({ content: initScript({ patterns: ['/g/collect$'], dataLayerName: 'dataLayer' }) });
      // runner と同じく route を通す（route が無いと Playwright は Blob の本文を読めない）
      await ctx.route('**/*', (r) => r.fallback());
      ctx.on('request', (r) => { if (r.url().includes('/g/collect')) net.set(new URL(r.url()).searchParams.get('_s')!, r.postData()); });
      const page = await ctx.newPage();
      await page.goto('http://127.0.0.1:4791/blank');
      await page.evaluate(`(async () => {
        navigator.sendBeacon('/g/collect?v=2&_s=1', new Blob(['en=a_blob&ep.x=1\\nen=b_blob'], { type: 'text/plain' }));
        await fetch(new Request('/g/collect?v=2&_s=2', { method: 'POST', body: 'en=c_req' }));
        const x = new XMLHttpRequest(); x.open('POST', '/g/collect?v=2&_s=3'); x.send(new TextEncoder().encode('en=d_bytes'));
        await fetch('/g/collect?v=2&_s=4', { method: 'POST', body: new FormData() });
        await fetch('/g/collect?v=2&_s=5', { method: 'POST', body: new URLSearchParams('en=e_usp') });
      })()`);
      await page.waitForTimeout(500);
      assert.equal(hooked.get('1'), 'en=a_blob&ep.x=1\nen=b_blob');
      assert.deepEqual(parseCollect('https://x.example/g/collect?v=2&_s=1', hooked.get('1')).map((e) => e.name), ['a_blob', 'b_blob']);
      assert.equal(hooked.get('2'), 'en=c_req');
      assert.equal(hooked.get('3'), 'en=d_bytes');
      assert.equal(hooked.get('4'), null); // FormData は読まない
      assert.equal(hooked.get('5'), 'en=e_usp');
      // 通信側と同じ本文 → 同じ送信は1件にまとまる。Request の本文を読んでも送信そのものは壊れない
      for (const k of ['1', '2', '3', '5']) assert.equal(hooked.get(k), net.get(k), `_s=${k}`);
    } finally { await browser.close(); }
  });
  await test('本文の読めなかった送信は、同じURLで本文の読めた送信にまとめる（通信なしの誤検知を防ぐ）', async () => {
    const u = 'https://x.example/g/collect?v=2&_s=7';
    const merged = mergeBodilessHits([
      { url: u, body: 'en=a\nen=b', t: 30, sources: new Set(['page-hook']), hookOrigin: true },
      { url: u, body: null, t: 10, sources: new Set(['network']), netOrigin: true },
      { url: 'https://x.example/g/collect?v=2&_s=8&en=c', body: null, t: 40, sources: new Set(['network']), netOrigin: false },
    ]);
    assert.equal(merged.length, 2);
    assert.deepEqual([...merged[0].sources].sort(), ['network', 'page-hook']);
    assert.equal(merged[0].t, 10);
    assert.equal(merged[0].hookOrigin, true);
    assert.equal(merged[1].body, null); // 本文つきの相手がいなければそのまま残す
  });
  await test('M4: parseCollect は不正な入力で例外を投げない', async () => {
    assert.deepEqual(parseCollect('https://x.example/g/collect?en=a', {} as any).map((e) => e.name), ['a']);
    assert.deepEqual(parseCollect(5 as any, null), []);
    assert.deepEqual(parseCollect('not a url', 'en=a'), []);
  });
  await test('M2/L3: __proto__ 等は拒否し、Object.prototype を汚染しない・判定でも未登録扱い', async () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => rowsToWhitelist([{ event: name, param: 'p', kind: 'required', values: '/x/' }]), /使えない名前/);
      assert.throws(() => rowsToWhitelist([{ event: 'e', param: name, kind: 'required', values: '' }]), /使えない名前/);
      assert.throws(() => csvToRows(`event,param,kind,values\r\n${name},p,required,/x/\r\n`), /CSV 2 行目.*使えない名前/);
    }
    assert.equal(({} as any).p, undefined);
    // 他の名前（toString 等）でも prototype を持たない入れ物に入るので共有オブジェクトを書き換えない
    const w = rowsToWhitelist([{ event: 'toString', param: 'q', kind: 'required', values: 'a|b' }]);
    assert.deepEqual(w.events.toString.required, ['q']);
    assert.equal((Function.prototype.toString as any).required, undefined);
    assert.equal((Object.prototype.toString as any).required, undefined);
    // JSON で保存・読み込みした（普通のオブジェクトの）ホワイトリストでも constructor 等は未登録
    const plainWl = JSON.parse(JSON.stringify(rowsToWhitelist([{ event: 'click', param: 'a', kind: 'required', values: '' }]))) as Whitelist;
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const { check, issues } = checkEvent({ name, params: {}, userProps: {}, t: 0, sources: ['network'], onOrigin: true, ignored: false }, plainWl);
      assert.equal(check.known, false, name);
      assert.ok(issues.some((i) => i.code === 'unknown_event'), name);
    }
  });
  await test('M6: 正規表現の値が長すぎるときは実行せずNG（ReDoS対策）', async () => {
    const wl2 = rowsToWhitelist([{ event: 'e', param: 'p', kind: 'required', values: '/^(a+)+$/' }]);
    const t0 = Date.now();
    const { issues } = checkEvent({ name: 'e', params: { p: 'a'.repeat(200) + '!' }, userProps: {}, t: 0, sources: ['network'], onOrigin: true, ignored: false }, wl2);
    assert.ok(Date.now() - t0 < 500, '正規表現を実行していない');
    assert.ok(issues.some((i) => i.code === 'over_limit' && /長すぎ/.test(i.message)));
    const ok = checkEvent({ name: 'e', params: { p: 'aaa' }, userProps: {}, t: 0, sources: ['network'], onOrigin: true, ignored: false }, wl2);
    assert.equal(ok.issues.length, 0);
    // 100文字以内でも終わらない値は、時間制限で打ち切ってNG（以前は数十文字で数秒〜事実上無限に固まった）
    const t1 = Date.now();
    const slow = checkEvent({ name: 'e', params: { p: 'a'.repeat(90) + '!' }, userProps: {}, t: 0, sources: ['network'], onOrigin: true, ignored: false }, wl2);
    assert.ok(Date.now() - t1 < 2000, `時間制限で打ち切る（${Date.now() - t1}ms）`);
    assert.ok(slow.issues.some((i) => i.code === 'invalid_value' && /終わりませんでした/.test(i.message)), JSON.stringify(slow.issues));
  });
  await test('M6: regexTest は普通のパターンを正しく判定し、時間切れは例外にする', async () => {
    assert.equal(regexTest('/g/collect$', '/g/collect'), true);
    assert.equal(regexTest('^item_\\d+$', 'item_x'), false);
    assert.throws(() => regexTest('^(a+)+$', 'a'.repeat(60) + '!', 50), RegexTimeoutError);
    assert.throws(() => regexTest('(', 'x'));
  });
  await test('M6: 保存時に、判定が遅くなるおそれのある正規表現だけ警告する', async () => {
    for (const bad of ['^(a+)+$', '(.*)*x', '^(\\w+\\s?)+$', '(x+x+)+y', '^(a|aa)+$']) assert.ok(regexRisk(bad), `警告が出るはず: ${bad}`);
    for (const good of ['^https?://', '^[A-Z0-9_-]{1,40}$', '^(download|favorite)$', '\\.html$', '^/(a|b)/\\d+$', 'login|id\\.example\\.com']) assert.equal(regexRisk(good), null, `警告は不要: ${good}`);
    assert.match(regexRisk('(')!, /読めません/);
    assert.match(regexRisk('a'.repeat(300))!, /長すぎ/);
  });
  await test('L2: CSV 書き出しは数式で始まるセルに先頭にアポストロフィを付け、読み込みで元に戻る', async () => {
    const rows = [{ event: '=HYPERLINK("http://evil.example/","x")', param: '+cmd', kind: 'required' as const, values: '@SUM(1)' }, { event: "'quoted", param: '-a', kind: 'optional' as const, values: '' }];
    const csv = rowsToCsv(rows);
    assert.ok(csv.includes('"\'=HYPERLINK(') && csv.includes(",'+cmd,") && csv.includes(",'@SUM(1)"), csv);
    assert.deepEqual(csvToRows(csv), rows);
  });
  await test('M3: ログイン状態の保存は対象サイトの登録ドメインだけに絞る', async () => {
    assert.equal(registrableDomain('a.example.co.jp'), 'example.co.jp');
    assert.equal(registrableDomain('.www.example.com'), 'example.com');
    assert.equal(registrableDomain('127.0.0.1'), '127.0.0.1');
    assert.equal(registrableDomain('localhost'), 'localhost');
    const ck = (domain: string) => ({ name: 'n', value: 'v', domain, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' as const });
    const st = { cookies: [ck('.example.co.jp'), ck('www.example.co.jp'), ck('login.example.co.jp'), ck('accounts.idp.example'), ck('.tag.example.net')], origins: [{ origin: 'https://www.example.co.jp', localStorage: [] }, { origin: 'https://accounts.idp.example', localStorage: [] }] };
    const r = filterStorageState(st, ['www.example.co.jp', 'cdn.tag.example.net', '']);
    assert.deepEqual(r.state.cookies.map((c) => c.domain), ['.example.co.jp', 'www.example.co.jp', 'login.example.co.jp', '.tag.example.net']);
    assert.deepEqual(r.state.origins.map((o) => o.origin), ['https://www.example.co.jp']);
    assert.deepEqual(r.dropped, { cookies: 1, origins: 1 });
  });
  await test('CSV: 書き出し→読み込みでホワイトリストが一致（日本語の区分・BOMも可）', async () => {
    const rows = whitelistToRows(wl);
    assert.deepEqual(rowsToWhitelist(csvToRows(rowsToCsv(rows))).events, rowsToWhitelist(rows).events);
    const jp = csvToRows('﻿イベント名,パラメータ,区分,許可値\r\nclick_cta,cta_name,必須,"a|b"\r\nclick_cta,section,任意,\r\n*,page_type,共通,\r\n');
    const w = rowsToWhitelist(jp);
    assert.deepEqual(JSON.parse(JSON.stringify(w.events.click_cta)), { required: ['cta_name'], optional: ['section'], values: { cta_name: ['a', 'b'] } });
    assert.deepEqual(w.globalParams, ['page_type']);
  });
} finally {
  plain.close();
  unsafe.close();
  hostile.close();
  authed.close();
  await rm(out, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\nすべて成功');
