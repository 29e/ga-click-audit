#!/usr/bin/env node
/** サイトを巡回して、監査すべきURLパターンと代表のURLを出す（npm run crawl -- <URL>） */
import { writeFile } from 'node:fs/promises';
import { launchBrowser } from './browser.js';
import { loadConfig, resolveConfig, type AuditConfig } from './config.js';
import { crawlSite, type CrawlOptions } from './crawl.js';
import { isDevice } from './devices.js';

const USAGE = `使い方: npm run crawl -- <開始URL> [オプション]
       npm run crawl -- --config audit.yml [<開始URL>] [オプション]

  --config <yml>      監査の設定ファイル（Basic認証・端末・許可するホスト・クリック対象を引き継ぐ）
  --max-pages <n>     開くページ数の上限（既定 100）
  --depth <n>         リンクの深さの上限（既定 5）
  --samples <n>       同じ形のページを何件まで開くか（既定 3）
  --min-variants <n>  同じ階層にこの数以上の兄弟があれば * にまとめる（既定 5）
  --include <正規表現> 対象にするパス（複数回指定可）
  --exclude <正規表現> 対象から外すパス（複数回指定可）
  --verify-pages <n>  上限で止まったあと、まだ開いていないパターンの代表を確かめるために追加で開くページ数（既定 50。0 で確かめない）
  --domain <ドメイン>  そのドメインとサブドメインのリンクもたどる（例: example.com。既定は開始URLと同じホストだけ）
  --ignore-query      クエリ（?以降）を無視する
  --no-sitemap        サイトマップを読まない
  --concurrency <n>   同時に開くページ数（既定 2）
  --device pc|iphone|android
  --headed            ブラウザを表示する
  --json <file>       結果を JSON で書き出す
  --urls <file>       代表のURLを1行に1つ書き出す（監査の設定づくりに使う）`;

async function main(argv: string[]) {
  const args = [...argv];
  if (!args.length || args.includes('-h') || args.includes('--help')) { console.log(USAGE); return 0; }
  const opts: Partial<CrawlOptions> = { include: [], exclude: [] };
  let configPath: string | undefined, device: string | undefined, json: string | undefined, urlsOut: string | undefined;
  let headed = false;
  const rest: string[] = [];
  const val = (a: string) => { const v = args.shift(); if (v === undefined) throw new Error(`${a} の値がありません`); return v; };
  while (args.length) {
    const a = args.shift()!;
    if (a === '--config') configPath = val(a);
    else if (a === '--max-pages') opts.maxPages = Number(val(a));
    else if (a === '--depth') opts.maxDepth = Number(val(a));
    else if (a === '--samples') opts.samplesPerPattern = Number(val(a));
    else if (a === '--min-variants') opts.minVariants = Number(val(a));
    else if (a === '--include') opts.include!.push(val(a));
    else if (a === '--exclude') opts.exclude!.push(val(a));
    else if (a === '--domain') opts.domain = val(a);
    else if (a === '--verify-pages') opts.verifyPages = Number(val(a));
    else if (a === '--ignore-query') opts.ignoreQuery = true;
    else if (a === '--no-sitemap') opts.sitemap = false;
    else if (a === '--concurrency') opts.concurrency = Number(val(a));
    else if (a === '--device') device = val(a);
    else if (a === '--headed') headed = true;
    else if (a === '--json') json = val(a);
    else if (a === '--urls') urlsOut = val(a);
    else if (a.startsWith('--')) { console.error(`不明なオプション: ${a}\n\n${USAGE}`); return 2; }
    else rest.push(a);
  }
  if (rest.length > 1 || (!rest.length && !configPath)) { console.error(USAGE); return 2; }
  let cfg: AuditConfig = configPath ? (await loadConfig(configPath)).config : resolveConfig({ url: rest[0] });
  if (configPath && rest[0]) cfg = resolveConfig({ ...cfg, url: rest[0] });
  if (device !== undefined) {
    if (!isDevice(device)) { console.error(`--device は pc / iphone / android のどれかにしてください: ${device}`); return 2; }
    cfg.device = device;
  }

  const { browser, label } = await launchBrowser(cfg.browser, !headed);
  console.error(`ブラウザ: ${label}`);
  let result;
  try {
    result = await crawlSite(browser, cfg, opts, { log: (m) => console.error(m) });
  } finally {
    await browser.close().catch(() => {});
  }

  const s = result.stats;
  console.log(`\n${result.startUrl}`);
  console.log(`見つけたURL ${s.discovered} 件 ・ 開いたページ ${s.visited} 件 ・ パターン ${result.patterns.length} 件${result.stoppedBy === 'maxPages' ? '（開くページ数の上限で止めました）' : ''}`);
  for (const w of result.warnings) console.log(`注意: ${w}`);
  console.log('');
  const w = Math.min(50, Math.max(...result.patterns.map((p) => p.pattern.length), 8));
  console.log(`${'パターン'.padEnd(w - 4)}  ページ  開いた  要素  代表のURL`);
  for (const p of result.patterns) {
    console.log(`${p.pattern.padEnd(w)}  ${String(p.pages).padStart(5)}  ${String(p.visited).padStart(5)}  ${String(p.targets ?? '-').padStart(4)}  ${p.representative}${p.mixed ? '  （作りの違うページが混ざっている可能性）' : ''}`);
  }
  if (json) await writeFile(json, JSON.stringify(result, null, 2));
  if (urlsOut) await writeFile(urlsOut, result.patterns.map((p) => p.representative).join('\n') + '\n');
  return 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String(e?.message ?? e)); process.exit(2); });
