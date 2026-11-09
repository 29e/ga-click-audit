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
} finally {
  killTree(first);
  await new Promise((r) => setTimeout(r, 1000));
  await rm(data, { recursive: true, force: true }).catch(() => {});
}

if (failed) { console.log(`\n${failed} 件失敗`); process.exit(1); }
console.log('\n起動処理のテストはすべて成功');
