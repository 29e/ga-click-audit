import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadConfig } from './config.js';
import YAML from 'yaml';
import { draftWhitelist, judge, type TargetResult } from './judge.js';
import { renderReport } from './report.js';
import { pool, runOnce, snapshot, type Mode } from './runner.js';

export interface AuditOptions {
  headed?: boolean;
  /** 対象を番号で絞る（1始まり） */
  only?: number[];
  log?: (msg: string) => void;
}

export async function runAudit(configPath: string, opts: AuditOptions = {}) {
  const log = opts.log ?? ((m: string) => console.error(m));
  const { config, whitelist, outputDir } = await loadConfig(configPath);
  const startedAt = new Date();
  const browser = await chromium.launch({ headless: opts.headed ? false : config.headless });
  try {
    log(`対象ページを読み込み: ${config.url}`);
    const snap = await snapshot(browser, config);
    const targets = opts.only?.length ? snap.targets.filter((t) => opts.only!.includes(t.index)) : snap.targets;
    log(`クリック対象 ${targets.length} 件（通常 ${config.normalRuns} 回 + 遷移停止 1 回ずつ）`);

    const modes: Mode[] = [...Array(config.normalRuns).fill('normal'), 'hold'];
    const jobs = targets.flatMap((t) => modes.map((m) => ({ t, m })));
    let done = 0;
    const runs = await pool(jobs, config.concurrency, async (j) => {
      const r = await runOnce(browser, config, j.t, j.m);
      done++;
      if (done % 10 === 0 || done === jobs.length) log(`  ${done}/${jobs.length}`);
      return { index: j.t.index, r };
    });

    const results: TargetResult[] = targets.map((t) =>
      judge(t, runs.filter((x) => x.index === t.index).map((x) => x.r), whitelist));

    await mkdir(outputDir, { recursive: true });
    const html = renderReport({ config, results, overview: snap.overview, crops: snap.crops, startedAt, durationMs: Date.now() - startedAt.getTime(), observeOnly: !whitelist });
    const htmlPath = path.join(outputDir, 'index.html');
    await writeFile(htmlPath, html);
    await writeFile(path.join(outputDir, 'results.json'), JSON.stringify({
      url: config.url,
      startedAt: startedAt.toISOString(),
      results: results.map(({ runs, ...rest }) => ({ ...rest, runs })),
    }, null, 2));
    await writeFile(path.join(outputDir, 'whitelist.draft.yml'),
      '# 観測したイベントから自動生成した下書き。毎回付いていたパラメータ=required / 一部だけ=optional\n' + YAML.stringify(draftWhitelist(results)));
    const summary = {
      ng: results.filter((r) => r.status === 'ng').length,
      warn: results.filter((r) => r.status === 'warn').length,
      ok: results.filter((r) => r.status === 'ok').length,
    };
    log(`NG ${summary.ng} / 要確認 ${summary.warn} / OK ${summary.ok}`);
    log(`レポート: ${htmlPath}`);
    return { results, summary, htmlPath };
  } finally {
    await browser.close();
  }
}
