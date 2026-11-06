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
const child = spawn(process.execPath, ['--import', 'tsx', path.join(root, 'src', 'server.ts')], {
  cwd: root, env: { ...process.env, PORT: String(PORT), GA_AUDIT_DATA: data, GA_AUDIT_NO_OPEN: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
});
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
