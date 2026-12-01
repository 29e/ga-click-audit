// ダブルクリック用の起動処理（start-mac.command / start-windows.bat から呼ぶ）。
// 初回の npm ci、ブラウザの用意、二重起動の防止をしてから管理画面のサーバーを起動する。
// npm install の前に動くので、依存パッケージを使わない素の JavaScript で書く。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const say = (s = '') => console.log(s);
const fail = (s) => { console.error(`\n${s}\n`); process.exit(1); };

// ---- Node.js の版 ----
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 6)) {
  fail(`Node.js ${process.versions.node} は古すぎます。https://nodejs.org/ja/download から LTS 版を入れ直してください。`);
}

// ---- データの保存先 ----
// アプリのフォルダの外（ホームフォルダ）に置き、新しい版に入れ替えるときにフォルダごと消しても設定が残るようにする。
// npm start で起動したときの既定（このフォルダの data/）とは別になる。
process.env.GA_AUDIT_DATA ||= path.join(homedir(), 'ga-click-audit-data');
const DATA = path.resolve(process.env.GA_AUDIT_DATA);
const BASE_PORT = Number(process.env.PORT ?? 4780);

function openBrowser(u) {
  if (process.env.GA_AUDIT_NO_OPEN) return;
  const [cmd, args] = WIN ? ['explorer.exe', [u]] : MAC ? ['open', [u]] : ['xdg-open', [u]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch { /* URL は表示している */ }
}

// ---- 二重起動の防止 ----
// 同じデータの保存先でサーバーが2つ動くと、あとから起動した方が前の実行を「中断」と記録してしまう。
// 起動済みなら、そのサーバーの管理画面を開くだけにする。
async function findRunning() {
  let token = process.env.GA_AUDIT_TOKEN;
  if (!token) {
    try { token = readFileSync(path.join(DATA, 'server-token'), 'utf8').trim(); } catch { return null; }
  }
  for (let port = BASE_PORT; port < BASE_PORT + 10; port++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { cookie: `gca_session=${encodeURIComponent(token)}` },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) continue;
      const body = await res.json();
      if (body && path.resolve(String(body.dataDir)) === DATA) return `http://127.0.0.1:${port}/?token=${token}`;
    } catch { /* このポートには居ない */ }
  }
  return null;
}

const running = await findRunning();
if (running) {
  say('GA Click Audit はすでに起動しています。管理画面をブラウザで開きます。');
  say(`開かないときは、このURLをブラウザに貼り付けてください: ${running}`);
  openBrowser(running);
  process.exit(0);
}

// ---- 依存パッケージ（初回・更新後だけ） ----
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    // Windows の npm は npm.cmd なので shell 経由で起動する（引数は固定値だけ）
    const child = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: WIN, ...opts });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

const lockFile = path.join(ROOT, 'package-lock.json');
const marker = path.join(ROOT, 'node_modules', '.ga-click-audit-installed');
const lockHashNow = () => createHash('sha256').update(readFileSync(lockFile)).digest('hex');
const lockHash = lockHashNow();
const hasModules = () => ['tsx', 'playwright', 'yaml', 'exceljs'].every((m) => existsSync(path.join(ROOT, 'node_modules', m, 'package.json')));
function installedAlready(lockHash) {
  if (!hasModules()) return false;
  try { return readFileSync(marker, 'utf8').trim() === lockHash; } catch { /* 印がない */ }
  // 自分で npm install した場合（印がない）は、npm の記録が package-lock.json より新しければ入っているとみなす
  try { return statSync(path.join(ROOT, 'node_modules', '.package-lock.json')).mtimeMs >= statSync(lockFile).mtimeMs; } catch { return false; }
}

if (!installedAlready(lockHash)) {
  say('はじめての起動（または更新のあと）なので、必要な部品をダウンロードします。数分かかります…\n');
  const code = await run(WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund']);
  if (code !== 0) {
    fail('部品のダウンロードに失敗しました。インターネットにつながっているか確認して、もう一度起動してください。\n'
      + 'プロキシ経由でインターネットにつなぐネットワークでは、そのネットワークの管理者に相談してください（手順書の「うまくいかないとき」も参照）。');
  }
}
writeFileSync(marker, lockHash);

// ---- クリック操作に使うブラウザ ----
// ツールは Playwright の Chromium → Chrome → Edge の順に探す。どれも無いときだけ Chromium をダウンロードする。
function browserCandidates() {
  const env = (k) => process.env[k] ?? '';
  if (WIN) {
    const bases = [env('PROGRAMFILES'), env('PROGRAMFILES(X86)'), env('LOCALAPPDATA')].filter(Boolean);
    return bases.flatMap((b) => [path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]);
  }
  if (MAC) {
    return ['/Applications', path.join(homedir(), 'Applications')].flatMap((b) => [
      path.join(b, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      path.join(b, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ]);
  }
  return ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/opt/microsoft/msedge/msedge'];
}
let bundled = '';
try { bundled = (await import('playwright')).chromium.executablePath(); } catch { /* 下で入れる */ }
if (!(bundled && existsSync(bundled)) && !browserCandidates().some((p) => existsSync(p))) {
  say('クリック操作に使うブラウザ（Chromium）をダウンロードします…\n');
  const code = await run(process.execPath, [path.join(ROOT, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], { shell: false });
  if (code !== 0) say('\nChromium をダウンロードできませんでした。Google Chrome を入れると、そちらを使って動きます。\n');
}

// ---- 管理画面のサーバー ----
say('GA Click Audit を起動します。管理画面がブラウザで開きます。');
say('終了するときは、この画面を閉じてください。\n');
// 管理画面の「再起動」で起動し直す前に、更新で部品が変わっていれば入れ直す
const { code, signal } = await serve({
  beforeRestart: async () => {
    const hash = lockHashNow();
    if (installedAlready(hash)) return;
    say('更新で部品が変わったので、入れ直します…\n');
    if (await run(WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund']) === 0) writeFileSync(marker, hash);
  },
});
// Windows で Ctrl+C したときは 0xC000013A（STATUS_CONTROL_C_EXIT）で終わる
if (signal === 'SIGINT' || signal === 'SIGTERM' || code === 0 || code === 0xC000013A) process.exit(0);
console.error('\nエラーで終了しました。上に出ているメッセージを確認してください。');
process.exit(code || 1);
