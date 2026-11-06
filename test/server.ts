// 管理画面サーバーの起動確認（パスの扱いが OS で変わるので Windows でも回す）
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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
} finally {
  child.kill();
  await rm(data, { recursive: true, force: true });
}
if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\nサーバー: すべて成功');
