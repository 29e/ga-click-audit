#!/usr/bin/env node
import { runAuditWith } from './audit.js';
import { loadConfig } from './config.js';
import { isDevice } from './devices.js';

const USAGE = `使い方: ga-click-audit <config.yml> [--headed] [--only 1,3,5] [--device pc|iphone|android]

  --headed   ブラウザを表示して実行
  --device   端末を切り替える（設定ファイルの device より優先）
  --only     番号（レポートの #）で対象を絞る
終了コード: NG が1件でもあれば 1`;

async function main(argv: string[]) {
  const args = [...argv];
  if (!args.length || args.includes('-h') || args.includes('--help')) { console.log(USAGE); return 0; }
  let headed = false;
  let only: number[] | undefined;
  let device: string | undefined;
  const rest: string[] = [];
  while (args.length) {
    const a = args.shift()!;
    if (a === '--headed') headed = true;
    else if (a === '--only') only = (args.shift() ?? '').split(',').map(Number).filter(Boolean);
    else if (a.startsWith('--only=')) only = a.slice(7).split(',').map(Number).filter(Boolean);
    else if (a === '--device') device = args.shift();
    else if (a.startsWith('--device=')) device = a.slice(9);
    else rest.push(a);
  }
  if (rest.length !== 1) { console.error(USAGE); return 2; }
  const loaded = await loadConfig(rest[0]);
  if (device !== undefined) {
    if (!isDevice(device)) { console.error(`--device は pc / iphone / android のどれかにしてください: ${device}`); return 2; }
    loaded.config.device = device;
  }
  const { summary } = await runAuditWith(loaded, { headed, only });
  return summary.ng > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
