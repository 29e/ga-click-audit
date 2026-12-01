// 管理画面のサーバーを起動し、画面の「再起動」で終わったら同じポートで起動し直す（npm start と launch.mjs から使う）。
// サーバーとは IPC でつなぎ、再起動の合図（{ type: 'restart', port }）を受けたときだけ起動し直す。
// npm install の前に launch.mjs から読まれるので、依存パッケージを使わない素の JavaScript で書く。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * サーバーを動かし、終わったら { code, signal } を返す（再起動のあいだは返さない）。
 * beforeRestart: 起動し直す前に行う処理（部品の入れ直しなど）
 */
export function serve({ beforeRestart } = {}) {
  return new Promise((resolve) => {
    let child;
    let stopping = false;
    const start = (extraEnv = {}) => {
      let restart = null;
      child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src', 'server.ts')], {
        cwd: ROOT,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        env: { ...process.env, GA_AUDIT_SUPERVISED: '1', ...extraEnv },
      });
      child.on('message', (m) => { if (m && m.type === 'restart' && Number.isInteger(m.port)) restart = m; });
      child.on('exit', async (code, signal) => {
        if (restart && !stopping) {
          console.log('\n管理画面のサーバーを再起動します…\n');
          try { await beforeRestart?.(); } catch (e) { console.error(e); }
          // 開いている管理画面がそのまま使えるよう同じポートで起動し、ブラウザは新しく開かない
          start({ PORT: String(restart.port), GA_AUDIT_NO_OPEN: '1' });
          return;
        }
        resolve({ code, signal });
      });
    };
    // Ctrl+C などで止めるときは、サーバーを止めてから（終わるのを待って）終わる
    process.on('SIGINT', () => { stopping = true; child.kill('SIGINT'); });
    process.on('SIGTERM', () => { stopping = true; child.kill('SIGTERM'); });
    start();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { code, signal } = await serve();
  // Windows で Ctrl+C したときは 0xC000013A（STATUS_CONTROL_C_EXIT）で終わる
  process.exit(signal === 'SIGINT' || signal === 'SIGTERM' || code === 0xC000013A ? 0 : code ?? 0);
}
