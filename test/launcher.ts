// ダブルクリック用の起動処理（scripts/launch.mjs）の確認。Windows でも回す
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = await mkdtemp(path.join(tmpdir(), 'ga-click-audit-launch-'));
const PORT = 4798;
const env = { ...process.env, PORT: String(PORT), GA_AUDIT_DATA: data, GA_AUDIT_NO_OPEN: '1' };
delete (env as Record<string, string | undefined>).GA_AUDIT_TOKEN;
const launcher = path.join(root, 'scripts', 'launch.mjs');

let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e: any) { failed++; console.log(`✗ ${name}\n  ${e.message}`); }
}

// 起動処理 → サーバーと孫プロセスまでまとめて止める
function killTree(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { /* 終わっている */ }
}

const first = spawn(process.execPath, [launcher], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
let out = '';
first.stdout!.on('data', (d) => { out += d; });
first.stderr!.on('data', (d) => { out += d; });

try {
  await test('起動処理: ホームとは別のデータ置き場（GA_AUDIT_DATA）でサーバーが起動する', async () => {
    for (let i = 0; ; i++) {
      // 起動トークンなしなので 401 が返れば起動している
      const status = await fetch(`http://127.0.0.1:${PORT}/api/status`).then((r) => r.status, () => 0);
      if (status === 401) break;
      if (i > 240 || first.exitCode !== null) throw new Error(`サーバーが起動しません\n${out}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.match(out, new RegExp(`データの保存先: ${data.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`));
  });

  await test('起動処理: 2回目は新しく起動せず、起動済みの管理画面のURLを出して終わる', async () => {
    const r = spawnSync(process.execPath, [launcher], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /すでに起動しています/);
    assert.match(r.stdout, new RegExp(`http://127\\.0\\.0\\.1:${PORT}/\\?token=\\S{32,}`));
    // 別のポートで2つ目のサーバーが立っていない
    assert.equal(await fetch(`http://127.0.0.1:${PORT + 1}/api/status`).then(() => true, () => false), false);
  });

  await test('起動処理: 管理画面の「再起動」で、同じポートで起動し直す（ブラウザは開き直さない）', async () => {
    const { readFile } = await import('node:fs/promises');
    const token = (await readFile(path.join(data, 'server-token'), 'utf8')).trim();
    const headers = { cookie: `gca_session=${token}`, 'content-type': 'application/json' };
    const B = `http://127.0.0.1:${PORT}`;
    const before = await (await fetch(`${B}/api/status`, { headers })).json();
    assert.equal(before.canRestart, true);
    const mark = out.length;
    assert.equal((await fetch(`${B}/api/restart`, { method: 'POST', headers, body: '{}' })).status, 200);
    // 一度止まってから、同じポートで上がる
    let down = false, up = false;
    for (let i = 0; i < 240 && !up; i++) {
      const st = await fetch(`${B}/api/status`, { headers }).then((r) => r.status, () => 0);
      if (st === 0) down = true; else if (down && st === 200) up = true;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(down && up, `再起動しません\n${out.slice(mark)}`);
    assert.match(out.slice(mark), /再起動します/);
    assert.equal(first.exitCode, null, '起動処理が終わってしまった');
  });
} finally {
  killTree(first);
  await new Promise((r) => setTimeout(r, 1000));
  await rm(data, { recursive: true, force: true }).catch(() => {});
}

if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\n起動処理のテストはすべて成功');
