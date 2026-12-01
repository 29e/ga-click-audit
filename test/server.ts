// 管理画面サーバーの起動確認（パスの扱いが OS で変わるので Windows でも回す）
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = await mkdtemp(path.join(tmpdir(), 'ga-click-audit-server-'));
const PORT = 4799;
const B = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-0123456789abcdefghijklmnopqrstuvwxyz';
const child = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'src', 'server.ts')], {
  cwd: root, env: { ...process.env, PORT: String(PORT), GA_AUDIT_DATA: data, GA_AUDIT_NO_OPEN: '1', GA_AUDIT_TOKEN: TOKEN, GA_AUDIT_CAPTURE_HEADLESS: '1', GA_AUDIT_MAX_PARALLEL: '2' }, stdio: ['ignore', 'pipe', 'pipe'],
});
// 以降の fetch は起動トークンの Cookie つき（L4）。トークンなしの確認は rawFetch で行う
const rawFetch = globalThis.fetch;
const fetch = (url: string, init: RequestInit = {}) => rawFetch(url, { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), cookie: `gca_session=${TOKEN}` } });
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });

let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e: any) { failed++; console.log(`✗ ${name}\n  ${e.message}`); }
}
const json = { 'content-type': 'application/json' };

try {
  for (let i = 0; ; i++) {
    try { await fetch(`${B}/api/status`); break; } catch { if (i > 60) throw new Error(`サーバーが起動しません\n${out}`); await new Promise((r) => setTimeout(r, 500)); }
  }
  await test('L4: 起動トークンが無いと画面もAPIも使えず、?token= で開くと Cookie を渡す', async () => {
    assert.equal((await rawFetch(`${B}/api/projects`)).status, 401);
    const top = await rawFetch(`${B}/`);
    assert.equal(top.status, 401);
    assert.match(await top.text(), /起動時に表示されたURL/);
    assert.equal((await rawFetch(`${B}/api/projects`, { headers: { cookie: 'gca_session=wrong' } })).status, 401);
    assert.equal((await rawFetch(`${B}/?token=wrong`, { redirect: 'manual' })).status, 401);
    const ok = await rawFetch(`${B}/?token=${TOKEN}`, { redirect: 'manual' });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), '/');
    assert.match(ok.headers.get('set-cookie') ?? '', /gca_session=.+; Path=\/; HttpOnly; SameSite=Strict/);
    // デモサイトと GA4 送信のダミーはトークンなしで使える（Playwright が開くため）
    assert.equal((await rawFetch(`${B}/demo-site/index.html`)).status, 200);
  });
  await test('画面とスクリプトを返す', async () => {
    const html = await (await fetch(`${B}/`)).text();
    assert.match(html, /GA Click Audit/);
    for (const f of ['app.js', 'lib.js', 'chart.js', 'style.css', 'pages/home.js', 'pages/whitelist.js']) {
      const r = await fetch(`${B}/ui/${f}`);
      assert.equal(r.status, 200, f);
    }
  });
  await test('フォルダの外のファイルは返さない', async () => {
    for (const p of ['/ui/..%2Fpackage.json', '/ui/%2e%2e/package.json', '/demo-site/..%5Cpackage.json']) {
      const r = await fetch(`${B}${p}`);
      assert.notEqual(r.status, 200, p);
    }
  });
  await test('他のホスト名・他サイトからの操作を拒否する', async () => {
    assert.equal((await fetch(`${B}/api/projects`, { method: 'POST', headers: { ...json, origin: 'https://evil.example' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${B}/api/projects`, { method: 'POST', body: 'x' })).status, 415);
  });
  await test('デモの設定を作り、デモサイトを配信する', async () => {
    const p = await (await fetch(`${B}/api/projects`, { method: 'POST', headers: json, body: JSON.stringify({ demo: true }) })).json();
    assert.ok(p.id);
    const list = await (await fetch(`${B}/api/projects`)).json();
    assert.equal(list.length, 1);
    const demo = await fetch(`${B}/demo-site/index.html`);
    assert.equal(demo.status, 200);
  });
  await test('Excel: 実行結果を画像なし／画像つきでダウンロードできる', async () => {
    const list = await (await fetch(`${B}/api/projects`)).json();
    const id = list[0].id;
    const run = await (await fetch(`${B}/api/projects/${id}/runs`, { method: 'POST', headers: json, body: JSON.stringify({ only: [2, 3] }) })).json();
    let meta: any;
    for (let i = 0; i < 240; i++) {
      meta = await (await fetch(`${B}/api/runs/${run.id}`)).json();
      if (meta.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(meta.status, 'done', meta.error);
    const plain = await fetch(`${B}/runs/${run.id}/export.xlsx`);
    assert.equal(plain.status, 200);
    assert.match(plain.headers.get('content-type') ?? '', /spreadsheetml/);
    assert.match(plain.headers.get('content-disposition') ?? '', /attachment;.*filename\*=UTF-8''/);
    const a = Buffer.from(await plain.arrayBuffer());
    assert.equal(a.subarray(0, 2).toString(), 'PK');
    const img = Buffer.from(await (await fetch(`${B}/runs/${run.id}/export.xlsx?images=1`)).arrayBuffer());
    assert.ok(img.length > a.length + 1000, `画像つき ${img.length} / なし ${a.length}`);
    assert.equal((await fetch(`${B}/runs/000000000000/export.xlsx`)).status, 404);
  });
  const put = (id: string, body: unknown) => fetch(`${B}/api/projects/${id}`, { method: 'PUT', headers: json, body: JSON.stringify(body) });
  const mk = async (config: unknown) => (await (await fetch(`${B}/api/projects`, { method: 'POST', headers: json, body: JSON.stringify({ name: 't', config }) })).json());
  await test('GA4 360: プロジェクトで選ぶと、中の設定の実行に効く（未分類・既定は標準）', async () => {
    const list = await (await fetch(`${B}/api/projects`)).json();
    const p = list[0];
    assert.ok(p.groupId, 'デモの設定はプロジェクトに入っている');
    const putG = (b: unknown) => fetch(`${B}/api/groups/${p.groupId}`, { method: 'PUT', headers: json, body: JSON.stringify(b) });
    assert.equal((await putG({ ga360: 'yes' })).status, 400);
    const before = await (await fetch(`${B}/api/groups/${p.groupId}`)).json();
    const g = await (await putG({ ga360: true })).json();
    assert.equal(g.ga360, true);
    assert.equal(g.name, before.name, '名前を送らなければ名前は変わらない');
    const run = await (await fetch(`${B}/api/projects/${p.id}/runs`, { method: 'POST', headers: json, body: JSON.stringify({ only: [2] }) })).json();
    let meta: any;
    for (let i = 0; i < 240; i++) {
      meta = await (await fetch(`${B}/api/runs/${run.id}`)).json();
      if (meta.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(meta.status, 'done', meta.error);
    const results = JSON.parse(await readFile(path.join(data, 'runs', run.id, 'results.json'), 'utf8'));
    assert.equal(results.settings.ga360, true);
    await putG({ ga360: false });
  });
  await test('まとめて実行: 上限まで同時に走らせ、残りは順番待ちにして、終わりしだい始める', async () => {
    const fast = { settleMs: 200, waitAfterClickMs: 300, flushWaitMs: 200, targets: { max: 2 } };
    const ps = await Promise.all(['index', 'next', 'latest'].map((n) => mk({ url: `${B}/demo-site/${n}.html`, ...fast })));
    const ids = ps.map((x: any) => x.id);
    assert.equal((await fetch(`${B}/api/runs/batch`, { method: 'POST', headers: json, body: JSON.stringify({ ids: [] }) })).status, 400);
    const r = await (await fetch(`${B}/api/runs/batch`, { method: 'POST', headers: json, body: JSON.stringify({ ids }) })).json();
    assert.equal(r.started.length, 2, JSON.stringify(r));
    assert.equal(r.queued.length, 1, JSON.stringify(r));
    const st = await (await fetch(`${B}/api/status`)).json();
    assert.equal(st.runs.length, 2);
    assert.equal(st.queued.length, 1);
    assert.equal(st.maxParallel, 2);
    // 起動処理（scripts/serve.mjs）の下でないと、画面から再起動はできない
    assert.equal(st.canRestart, false);
    assert.equal((await fetch(`${B}/api/restart`, { method: 'POST', headers: json, body: '{}' })).status, 409);
    // 同じ設定は二重に始めない
    assert.equal((await fetch(`${B}/api/projects/${ids[0]}/runs`, { method: 'POST', headers: json, body: '{}' })).status, 409);
    assert.equal((await fetch(`${B}/api/projects/${ids[2]}/runs`, { method: 'POST', headers: json, body: '{}' })).status, 409);
    // 監査の実行中・待ちのあいだは、対象の確認（ブラウザを使う）はしない
    assert.equal((await fetch(`${B}/api/projects/${ids[0]}/preview`, { method: 'POST', headers: json, body: '{}' })).status, 409);
    let last: any[] = [];
    for (let i = 0; i < 240; i++) {
      last = await Promise.all(ids.map(async (id: string) => (await (await fetch(`${B}/api/projects/${id}/runs`)).json())[0]));
      const s = await (await fetch(`${B}/api/status`)).json();
      if (!s.runs.length && !s.queued.length && last.every((x) => x && x.status !== 'running')) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    assert.deepEqual(last.map((x) => x && x.status), ['done', 'done', 'done'], JSON.stringify(last.map((x) => x && x.error)));
  });
  await test('順番待ちは取り消せる', async () => {
    const fast = { settleMs: 200, waitAfterClickMs: 300, flushWaitMs: 200, targets: { max: 2 } };
    const ps = await Promise.all(['index', 'next', 'latest'].map((n) => mk({ url: `${B}/demo-site/${n}.html`, ...fast })));
    const ids = ps.map((x: any) => x.id);
    const r = await (await fetch(`${B}/api/runs/batch`, { method: 'POST', headers: json, body: JSON.stringify({ ids }) })).json();
    assert.equal(r.queued.length, 1);
    const del = await (await fetch(`${B}/api/queue/${ids[2]}`, { method: 'DELETE', headers: json })).json();
    assert.equal(del.removed, 1);
    for (let i = 0; i < 240; i++) {
      const s = await (await fetch(`${B}/api/status`)).json();
      if (!s.runs.length) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    assert.equal((await (await fetch(`${B}/api/projects/${ids[2]}/runs`)).json()).length, 0, '取り消した設定は実行されない');
  });
  await test('シナリオ: 実行前の確認は、クリックせずに対象一覧を返し、未保存の設定でも試せる', async () => {
    const base = { url: `${B}/demo-site/scenario.html`, settleMs: 200, waitAfterClickMs: 500, flushWaitMs: 300 };
    const pr = await mk(base);
    const post = (config?: unknown) => fetch(`${B}/api/projects/${pr.id}/preview`, { method: 'POST', headers: json, body: JSON.stringify(config ? { config } : {}) });
    const plain = await (await post()).json();
    assert.equal(plain.targets.length, 3);
    assert.deepEqual(plain.scenarios, []);
    assert.match(plain.overview, /^data:image\/jpeg;base64,/);
    const withScn = await (await post({ ...base, scenarios: [{ name: 'メニューを開く', steps: [{ type: 'click', selector: '#menu-btn' }] }] })).json();
    assert.equal(withScn.scenarios.length, 1);
    assert.equal(withScn.scenarios[0].targets, 3, '退会する は除く');
    assert.ok(withScn.scenarios[0].skipped.some((x: any) => x.text === '退会する'));
    assert.ok(withScn.targets.some((t: any) => t.text === 'ニュース' && t.scenario === 'メニューを開く'));
    // 保存はされていない
    const saved = await (await fetch(`${B}/api/projects/${pr.id}`)).json();
    assert.equal(saved.config.scenarios, undefined);
    // 手順が失敗したシナリオは、理由つきで返る（全体は失敗にしない）
    const failing = await (await post({ ...base, scenarios: [{ name: 'だめ', steps: [{ type: 'click', selector: '#nope' }] }] })).json();
    assert.match(failing.scenarios[0].error, /手順1/);
    assert.equal(failing.targets.length, 3);
    // 不正な設定は 400
    assert.equal((await post({ ...base, scenarios: [{ name: 'x', steps: [{ type: 'click' }] }] })).status, 400);
    assert.equal((await fetch(`${B}/api/projects/000000000000/preview`, { method: 'POST', headers: json, body: '{}' })).status, 404);
  });
  await test('M6: ホワイトリストの保存・CSV取り込み・設定の保存で、危ない正規表現の警告を返す', async () => {
    const pr = await mk({ url: `${B}/demo-site/index.html` });
    const rows = [
      { event: 'a', param: 'p1', kind: 'required', values: '/^(a+)+$/' },
      { event: 'a', param: 'p2', kind: 'optional', values: '/^https?:\\/\\//' },
    ];
    const put = await (await fetch(`${B}/api/projects/${pr.id}/whitelist`, { method: 'PUT', headers: json, body: JSON.stringify({ enabled: true, rows }) })).json();
    assert.equal(put.warnings.length, 1);
    assert.deepEqual([put.warnings[0].event, put.warnings[0].param], ['a', 'p1']);
    assert.match(put.warnings[0].message, /繰り返し/);
    const csv = await (await fetch(`${B}/api/whitelist/csv-parse`, { method: 'POST', headers: json, body: JSON.stringify({ csv: 'event,param,kind,values\nb,q,required,"/(.*)*x/"\nb,r,required,ok\n' }) })).json();
    assert.equal(csv.warnings.length, 1);
    // 警告は保存を止めない（保存はされている）
    const saved = await (await fetch(`${B}/api/projects/${pr.id}/whitelist`)).json();
    assert.equal(saved.rows.length, 2);
    const cfg = await (await fetch(`${B}/api/projects/${pr.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ config: { url: `${B}/demo-site/index.html`, login: { loginUrlPattern: '^(a+)+$' } } }) })).json();
    assert.equal(cfg.warnings.length, 1);
    assert.match(cfg.warnings[0].field, /ログイン画面/);
  });
  await test('L1: 全レスポンスに X-Frame-Options と frame-ancestors が付く', async () => {
    for (const p of ['/', '/api/status', '/ui/app.js']) {
      const r = await fetch(`${B}${p}`);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', p);
      assert.equal(r.headers.get('content-security-policy'), "frame-ancestors 'self'", p);
    }
  });
  await test('L5: レポートは sandbox の CSP 付きで返し、$ を含む名前でも二重にならない', async () => {
    const id = 'abc123def456';
    await mkdir(path.join(data, 'runs', id), { recursive: true });
    await writeFile(path.join(data, 'runs', id, 'meta.json'), JSON.stringify({ id, projectId: 'aaaaaa', projectName: "a$'b$&c", url: 'http://x/', startedAt: new Date().toISOString(), status: 'done', usedWhitelist: false }));
    await writeFile(path.join(data, 'runs', id, 'index.html'), '<html><head></head><body><main>REPORT</main></body></html>');
    const r = await fetch(`${B}/runs/${id}/report`);
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /^sandbox allow-scripts /);
    assert.match(csp, /allow-top-navigation-by-user-activation/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
    const html = await r.text();
    assert.ok(html.includes("a$'b$&amp;c"));
    assert.equal(html.split('REPORT').length, 2, '本文が二重になっていない');
    const e = await fetch(`${B}/runs/${id}/report?embed=1`);
    assert.match(e.headers.get('content-security-policy') ?? '', /^sandbox /);
  });
  await test('M1: URL・送信先・ユーザー名を変えたら保存済みパスワードを引き継がない', async () => {
    const cfg = (url: string, user = 'u', origin?: string) => ({ url, auth: { basic: { username: user, password: '', origin } } });
    const a = `http://127.0.0.1:${PORT}/demo-site/index.html`;
    const p = await (await fetch(`${B}/api/projects`, { method: 'POST', headers: json, body: JSON.stringify({ name: 't', config: { url: a, auth: { basic: { username: 'u', password: 'S3cret' } } } }) })).json();
    assert.equal(p.passwordSet, true);
    assert.equal(p.config.auth.basic.password, '');
    // 同じ送信先なら（パス違いでも）引き継ぐ
    const ok = await put(p.id, { config: cfg(`http://127.0.0.1:${PORT}/other.html`) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).passwordSet, true);
    const file = path.join(data, 'projects', `${p.id}.json`);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).config.auth.basic.password, 'S3cret');
    // 別オリジン・送信先の変更・ユーザー名の変更は拒否
    for (const c of [cfg(`http://localhost:${PORT}/x`), cfg(a, 'u', 'http://evil.example'), cfg(a, 'other')]) {
      const r = await put(p.id, { config: c });
      assert.equal(r.status, 400, JSON.stringify(c));
      assert.match((await r.json()).error, /パスワードを入れ直して/);
    }
    // 保存済みの値は変わっていない。パスワードを入れ直せば保存できる
    assert.equal(JSON.parse(await readFile(file, 'utf8')).config.auth.basic.password, 'S3cret');
    const re = await put(p.id, { config: { url: `http://localhost:${PORT}/x`, auth: { basic: { username: 'u', password: 'new' } } } });
    assert.equal(re.status, 200);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).config.auth.basic.password, 'new');
  });
  await test('M2: ホワイトリストの __proto__ 等は PUT / CSV 取り込みで 400', async () => {
    const p = await mk({ url: `http://127.0.0.1:${PORT}/` });
    const wl = (rows: unknown) => fetch(`${B}/api/projects/${p.id}/whitelist`, { method: 'PUT', headers: json, body: JSON.stringify({ enabled: true, rows }) });
    assert.equal((await wl([{ event: '__proto__', param: 'x', kind: 'required', values: '/x/' }])).status, 400);
    assert.equal((await wl([{ event: 'e', param: 'constructor', kind: 'required', values: '' }])).status, 400);
    const c = await fetch(`${B}/api/whitelist/csv-parse`, { method: 'POST', headers: json, body: JSON.stringify({ csv: 'event,param,kind,values\r\nprototype,x,required,\r\n' }) });
    assert.equal(c.status, 400);
    assert.equal((await wl([{ event: 'ok', param: 'x', kind: 'required', values: '' }])).status, 200);
    // 別の設定の判定が汚染されていない
    const q = await mk({ url: `http://127.0.0.1:${PORT}/` });
    const g = await (await fetch(`${B}/api/projects/${q.id}/whitelist`)).json();
    assert.deepEqual(g.rows, []);
  });
  await test('巡回: デモサイトを巡回してパターンを出し、選んだパターンから設定を作る（認証は送信先が同じときだけ写す）', async () => {
    const base = await (await fetch(`${B}/api/projects`, { method: 'POST', headers: json, body: JSON.stringify({
      name: '巡回の元', config: { url: `${B}/demo-site/index.html`, auth: { basic: { username: 'u', password: 'secret-pass' } } },
    }) })).json();
    const dest = await (await fetch(`${B}/api/groups`, { method: 'POST', headers: json, body: JSON.stringify({ name: '巡回の入れ先' }) })).json();
    assert.equal((await fetch(`${B}/api/crawls`, { method: 'POST', headers: json, body: JSON.stringify({ projectId: base.id, groupId: '000000000000', options: { maxPages: 1 } }) })).status, 400);
    const start = await fetch(`${B}/api/crawls`, { method: 'POST', headers: json, body: JSON.stringify({ projectId: base.id, groupId: dest.id, options: { maxPages: 10, delayMs: 0, sitemap: false, ignoreQuery: true } }) });
    assert.equal(start.status, 201);
    const c0 = await start.json();
    // 巡回中は監査を始められない（ブラウザを使う作業は1つずつ）
    const busy = await fetch(`${B}/api/projects/${base.id}/runs`, { method: 'POST', headers: json, body: '{}' });
    assert.equal(busy.status, 409);
    let c: any;
    for (let i = 0; i < 240; i++) {
      c = await (await fetch(`${B}/api/crawls/${c0.id}`)).json();
      if (c.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(c.status, 'done', c.error);
    const pats = c.result.patterns.map((p: any) => p.pattern);
    assert.ok(pats.includes('/demo-site/index.html') && pats.includes('/demo-site/next.html'), pats.join(' '));
    // 元の設定のURLは index.html なので、そのパターンは「設定あり」
    assert.ok(c.result.patterns.find((p: any) => p.pattern === '/demo-site/index.html').projects.some((p: any) => p.id === base.id));
    assert.equal(c.result.pages, undefined); // 画面には全URLを送らない（CSVで出す）
    const csv = await (await fetch(`${B}/crawls/${c0.id}/pages.csv`)).text();
    assert.match(csv, /next\.html/);
    const made = await fetch(`${B}/api/crawls/${c0.id}/projects`, { method: 'POST', headers: json, body: JSON.stringify({ patterns: ['/demo-site/next.html'] }) });
    assert.equal(made.status, 201);
    const { created, groupId } = await made.json();
    assert.equal(created.length, 1);
    assert.equal(groupId, dest.id);
    const raw = JSON.parse(await readFile(path.join(data, 'projects', `${created[0].id}.json`), 'utf8'));
    assert.equal(raw.groupId, dest.id); // 巡回で選んだプロジェクトに入る
    assert.match(raw.config.url, /\/demo-site\/next\.html/);
    assert.equal(raw.config.auth.basic.password, 'secret-pass'); // 同じオリジンなので引き継ぐ
    // 同じプロジェクトに同じURL・同じ端末の設定があれば、もう一度選んでも作らない
    const again = await (await fetch(`${B}/api/crawls/${c0.id}/projects`, { method: 'POST', headers: json, body: JSON.stringify({ patterns: ['/demo-site/next.html'] }) })).json();
    assert.equal(again.created.length, 0);
    assert.equal(again.skipped.length, 1);
    assert.equal(again.skipped[0].existing, created[0].name);
    // 計測用のクエリや # が違うだけでも同じURLとみなす（既存の設定がそうなっていても）
    await fetch(`${B}/api/projects/${created[0].id}`, { method: 'PUT', headers: json, body: JSON.stringify({ config: { url: `${raw.config.url}?utm_source=x#top` } }) });
    assert.equal((await (await fetch(`${B}/api/crawls/${c0.id}/projects`, { method: 'POST', headers: json, body: JSON.stringify({ patterns: ['/demo-site/next.html'] }) })).json()).created.length, 0);
    assert.equal((await fetch(`${B}/api/crawls/${c0.id}/projects`, { method: 'POST', headers: json, body: JSON.stringify({ patterns: ['/nope'] }) })).status, 400);
    const after = await (await fetch(`${B}/api/crawls/${c0.id}`)).json();
    assert.ok(after.result.patterns.find((p: any) => p.pattern === '/demo-site/next.html').projects.length >= 1);
    assert.equal((await fetch(`${B}/api/crawls`, { method: 'POST', headers: json, body: JSON.stringify({ url: 'ftp://x', options: {} }) })).status, 400);
    assert.equal((await fetch(`${B}/api/crawls`, { method: 'POST', headers: json, body: JSON.stringify({ url: `${B}/`, options: { maxPages: 99999 } }) })).status, 400);
    assert.equal((await fetch(`${B}/api/crawls/${c0.id}`, { method: 'DELETE', headers: json })).status, 200);
  });
  await test('巡回: 別のオリジンを巡回するときは、保存済みのBasic認証を使わない', async () => {
    const base = await (await fetch(`${B}/api/projects`, { method: 'POST', headers: json, body: JSON.stringify({
      name: '別オリジン', config: { url: `${B}/demo-site/index.html`, auth: { basic: { username: 'u', password: 'p' } } },
    }) })).json();
    const other = `http://localhost:${PORT}/demo-site/index.html`;
    const c0 = await (await fetch(`${B}/api/crawls`, { method: 'POST', headers: json, body: JSON.stringify({ projectId: base.id, url: other, options: { maxPages: 1, delayMs: 0, sitemap: false } }) })).json();
    let c: any;
    for (let i = 0; i < 120; i++) {
      c = await (await fetch(`${B}/api/crawls/${c0.id}`)).json();
      if (c.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(c.log.some((l: string) => l.includes('認証情報は使いません')), c.log.join('\n'));
  });
  await test('巡回: 端末（iPhone / Android）を選んで巡回し、作る設定もその端末にする。引き継ぐ設定の端末より優先', async () => {
    const post = (u: string, b: unknown) => fetch(`${B}${u}`, { method: 'POST', headers: json, body: JSON.stringify(b) });
    assert.equal((await post('/api/crawls', { url: `${B}/demo-site/index.html`, device: 'ipad', options: { maxPages: 1 } })).status, 400);
    assert.equal((await post('/api/crawl-logins', { url: `${B}/demo-site/index.html`, device: 'ipad' })).status, 400);
    const base = await (await post('/api/projects', { name: 'PCの元', config: { url: `${B}/demo-site/index.html`, device: 'pc' } })).json();
    const c0 = await (await post('/api/crawls', { projectId: base.id, device: 'iphone', options: { maxPages: 2, delayMs: 0, sitemap: false, ignoreQuery: true } })).json();
    assert.equal(c0.device, 'iphone');
    let c: any;
    for (let i = 0; i < 240; i++) {
      c = await (await fetch(`${B}/api/crawls/${c0.id}`)).json();
      if (c.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(c.status, 'done', c.error);
    assert.equal(c.device, 'iphone');
    const { created } = await (await post(`/api/crawls/${c0.id}/projects`, { patterns: ['/demo-site/index.html'] })).json();
    const raw = JSON.parse(await readFile(path.join(data, 'projects', `${created[0].id}.json`), 'utf8'));
    assert.equal(raw.config.device, 'iphone');
    // 指定しなければ引き継ぐ設定の端末
    const c1 = await (await post('/api/crawls', { projectId: base.id, options: { maxPages: 1, delayMs: 0, sitemap: false } })).json();
    assert.equal(c1.device, 'pc');
    for (let i = 0; i < 120; i++) { if ((await (await fetch(`${B}/api/crawls/${c1.id}`)).json()).status !== 'running') break; await new Promise((r) => setTimeout(r, 500)); }
    // ログイン用のブラウザも選んだ端末で開き、保存した状態にその端末が付く
    const l0 = await (await post('/api/crawl-logins', { url: `${B}/demo-site/index.html`, device: 'android' })).json();
    const l1 = await (await post(`/api/crawl-logins/${l0.id}/save`, {})).json();
    assert.equal(l1.session.device, 'android');
    await fetch(`${B}/api/crawl-logins/${l0.id}`, { method: 'DELETE' });
  });
  await test('巡回画面でログイン: 保存したログイン状態で会員ページを巡回し、作る設定にもログインの設定と状態を写す', async () => {
    const post = (u: string, b: unknown) => fetch(`${B}${u}`, { method: 'POST', headers: json, body: JSON.stringify(b) });
    const login = { url: `${B}/demo-site/login.html?auto=1`, checkSelector: '.user-name', loginUrlPattern: 'login\\.html' };
    assert.equal((await post('/api/crawl-logins', { login })).status, 400); // 開始URLが無い
    assert.equal((await post('/api/crawl-logins', { url: `${B}/demo-site/member.html`, login: { loginUrlPattern: '(' } })).status, 400);
    const l0 = await (await post('/api/crawl-logins', { url: `${B}/demo-site/member.html`, login })).json();
    assert.equal(l0.capturing, true);
    await new Promise((r) => setTimeout(r, 1500)); // login.html?auto=1 が Cookie を入れて会員ページへ移る
    const l1 = await (await post(`/api/crawl-logins/${l0.id}/save`, {})).json();
    assert.equal(l1.capturing, false);
    assert.ok(l1.session && l1.session.cookies >= 1, JSON.stringify(l1));
    assert.equal(JSON.stringify(l1).includes('demo_login'), false, 'Cookie の中身は画面に返さない');
    assert.equal((await post('/api/crawls', { url: `${B}/demo-site/member.html`, loginId: 'abcdef123456', options: { maxPages: 1 } })).status, 400);
    const c0 = await (await post('/api/crawls', { url: `${B}/demo-site/member.html`, login, loginId: l0.id, options: { maxPages: 3, delayMs: 0, sitemap: false, ignoreQuery: true } })).json();
    let c: any;
    for (let i = 0; i < 240; i++) {
      c = await (await fetch(`${B}/api/crawls/${c0.id}`)).json();
      if (c.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(c.status, 'done', c.error);
    assert.equal(c.loginSource, 'crawl');
    assert.ok(c.log.some((x: string) => x.includes('この巡回のために保存したもの')), c.log.join('\n'));
    assert.ok(!c.result.warnings.some((w: string) => /ログイン/.test(w)), c.result.warnings.join('\n'));
    assert.ok(c.result.patterns.some((p: any) => p.pattern === '/demo-site/member.html'), c.result.patterns.map((p: any) => p.pattern).join(' '));
    // 巡回を始めたら、手続きはメモリから消える（ログイン状態は巡回の結果フォルダに残る）
    assert.equal((await fetch(`${B}/api/crawl-logins/${l0.id}`)).status, 404);
    const st = await stat(path.join(data, 'crawls', c0.id, 'session.json'));
    if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
    const { created } = await (await post(`/api/crawls/${c0.id}/projects`, { patterns: ['/demo-site/member.html'] })).json();
    const raw = JSON.parse(await readFile(path.join(data, 'projects', `${created[0].id}.json`), 'utf8'));
    assert.equal(raw.config.login.checkSelector, '.user-name');
    assert.ok(raw.session.storageState.cookies.some((x: any) => x.name === 'demo_login'));
    // 途中でやめた手続きは消せる
    const l2 = await (await post('/api/crawl-logins', { url: `${B}/demo-site/member.html` })).json();
    assert.equal((await post(`/api/crawl-logins/${l2.id}/cancel`, {})).status, 200);
    assert.equal((await fetch(`${B}/api/crawl-logins/${l2.id}`)).status, 404);
  });
  await test('プロジェクト: 作る・名前を変える・設定を移す・ホストごとにまとめる・消しても設定は未分類に残る', async () => {
    const post = (u: string, b: unknown) => fetch(`${B}${u}`, { method: 'POST', headers: json, body: JSON.stringify(b) });
    assert.equal((await post('/api/groups', { name: '  ' })).status, 400);
    const g = await (await post('/api/groups', { name: '本番' })).json();
    assert.ok(g.id);
    const r1 = await (await fetch(`${B}/api/groups/${g.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ name: '本番サイト' }) })).json();
    assert.equal(r1.name, '本番サイト');
    // 作るときにプロジェクトを指定できる。無いプロジェクトは 400
    const a = await (await post('/api/projects', { name: 'A', groupId: g.id, config: { url: 'https://a.example/x' } })).json();
    assert.equal(a.groupId, g.id);
    assert.equal((await post('/api/projects', { name: 'X', groupId: 'abcdef123456', config: { url: 'https://a.example/' } })).status, 400);
    const b = await (await post('/api/projects', { name: 'B', config: { url: 'https://b.example/y' } })).json();
    const c = await (await post('/api/projects', { name: 'C', config: { url: 'https://b.example/z' } })).json();
    assert.equal(b.groupId, undefined);
    // まとめて移す（null で未分類へ）
    assert.equal((await (await post('/api/projects/move', { ids: [b.id], groupId: g.id })).json()).moved, 1);
    assert.equal((await (await fetch(`${B}/api/projects/${b.id}`)).json()).groupId, g.id);
    await post('/api/projects/move', { ids: [b.id], groupId: null });
    assert.equal((await (await fetch(`${B}/api/projects/${b.id}`)).json()).groupId, undefined);
    assert.equal((await post('/api/projects/move', { ids: [] })).status, 400);
    // まとめて削除（無い ID は数えない）
    const d1 = await (await post('/api/projects', { name: 'D1', config: { url: 'https://d.example/1' } })).json();
    const d2 = await (await post('/api/projects', { name: 'D2', config: { url: 'https://d.example/2' } })).json();
    assert.equal((await (await post('/api/projects/delete', { ids: [d1.id, d2.id, 'abcdef123456'] })).json()).removed, 2);
    for (const id of [d1.id, d2.id]) assert.equal((await fetch(`${B}/api/projects/${id}`)).status, 404);
    assert.equal((await post('/api/projects/delete', { ids: [] })).status, 400);
    // 設定の保存でもプロジェクトを変えられる（groupId を送らなければそのまま）
    const putA = await (await fetch(`${B}/api/projects/${a.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'A', config: { url: 'https://a.example/x' } }) })).json();
    assert.equal(putA.groupId, g.id);
    // 未分類をホストごとにまとめる: b.example の2件が1つのプロジェクトに入る
    const r = await (await post('/api/groups/by-host', {})).json();
    assert.ok(r.moved >= 2, JSON.stringify(r));
    const groups = await (await fetch(`${B}/api/groups`)).json();
    const bg = groups.find((x: any) => x.name === 'b.example');
    assert.ok(bg);
    for (const id of [b.id, c.id]) assert.equal((await (await fetch(`${B}/api/projects/${id}`)).json()).groupId, bg.id);
    // プロジェクトを消しても、中の設定は消えず未分類に戻る
    assert.equal((await fetch(`${B}/api/groups/${bg.id}`, { method: 'DELETE', headers: json })).status, 200);
    const back = await fetch(`${B}/api/projects/${b.id}`);
    assert.equal(back.status, 200);
    assert.equal((await back.json()).groupId, undefined);
    assert.equal((await fetch(`${B}/api/groups/${bg.id}`)).status, 404);
  });
  await test('L2: CSV 書き出しは数式セルを無害化する', async () => {
    const r = await fetch(`${B}/api/whitelist/csv-export`, { method: 'POST', headers: json, body: JSON.stringify({ rows: [{ event: '=1+1', param: '@x', kind: 'required', values: '' }] }) });
    const t = await r.text();
    assert.ok(t.includes("'=1+1,'@x,required"), t);
  });
  if (process.platform !== 'win32') {
    await test('M3: data/ のファイルは本人だけ、ディレクトリも本人だけ（0600 / 0700）', async () => {
      const p = await mk({ url: `http://127.0.0.1:${PORT}/` });
      assert.equal((await stat(path.join(data, 'projects', `${p.id}.json`))).mode & 0o077, 0);
      assert.equal((await stat(path.join(data, 'projects'))).mode & 0o077, 0);
    });
  }
} finally {
  child.kill();
  await rm(data, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\nサーバー: すべて成功');
