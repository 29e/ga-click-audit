import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { launchBrowser } from './browser.js';
import { loadConfig, type AuditConfig, type Whitelist } from './config.js';
import { draftWhitelist, judge, judgePageLoad, type PageLoadResult, type TargetResult } from './judge.js';
import { buildXlsx, pickSettings } from './export-xlsx.js';
import { mergeSkipped } from './skipped.js';
import { renderReport } from './report.js';
import { pool, runOnce, snapshot, type Mode } from './runner.js';

export type Phase = 'starting' | 'snapshot' | 'clicking' | 'report' | 'done';

export interface AuditOptions {
  headed?: boolean;
  /** 対象を番号で絞る（1始まり） */
  only?: number[];
  log?: (msg: string) => void;
  onProgress?: (p: { phase: Phase; done: number; total: number }) => void;
  signal?: AbortSignal;
}

/** ng / warn / ok は、クリックした要素と「ページを開いたとき」（チェックしたときだけ）の判定の数 */
export interface AuditSummary { ng: number; warn: number; ok: number; targets: number }

export interface AuditOutput {
  results: TargetResult[];
  pageLoad: PageLoadResult | null;
  summary: AuditSummary;
  htmlPath: string;
  draft: Whitelist;
  browserLabel: string;
}

export class AuditCancelled extends Error {
  constructor() { super('中止しました'); }
}

/** 監査本体。設定とホワイトリストを受け取り、outputDir にレポート一式を書く */
export async function runAuditWith(
  input: { config: AuditConfig; whitelist: Whitelist | null; outputDir: string },
  opts: AuditOptions = {},
): Promise<AuditOutput> {
  const { config, whitelist, outputDir } = input;
  const log = opts.log ?? ((m: string) => console.error(m));
  const progress = opts.onProgress ?? (() => {});
  const check = () => { if (opts.signal?.aborted) throw new AuditCancelled(); };
  const startedAt = new Date();

  progress({ phase: 'starting', done: 0, total: 0 });
  const { browser, label } = await launchBrowser(config.browser, opts.headed ? false : config.headless);
  log(`ブラウザ: ${label}`);
  try {
    check();
    log(`対象ページを読み込み: ${config.url}`);
    progress({ phase: 'snapshot', done: 0, total: 0 });
    if (config.checkPageLoad) log('ページを開いたときの送信（page_view など）も記録します');
    const snap = await snapshot(browser, config, { pageLoad: config.checkPageLoad });
    for (const sc of snap.scenarios) {
      if (sc.error) log(`シナリオ「${sc.name}」: ${sc.error}（このシナリオの要素は対象にしません）`);
      else log(`シナリオ「${sc.name}」: クリック対象 ${sc.targets} 件`);
    }
    const targets = opts.only?.length ? snap.targets.filter((t) => opts.only!.includes(t.index)) : snap.targets;
    if (!targets.length) throw new Error('クリック対象の要素が見つかりませんでした。URLと「対象セレクタ」を確認してください');
    log(`クリック対象 ${targets.length} 件（通常 ${config.normalRuns} 回 + 遷移停止 1 回ずつ）`);

    const modes: Mode[] = [...Array(config.normalRuns).fill('normal'), 'hold'];
    const jobs = targets.flatMap((t) => modes.map((m) => ({ t, m })));
    let done = 0;
    progress({ phase: 'clicking', done, total: jobs.length });
    const runs = await pool(jobs, config.concurrency, async (j) => {
      check();
      const r = await runOnce(browser, config, j.t, j.m);
      done++;
      progress({ phase: 'clicking', done, total: jobs.length });
      if (done % 10 === 0 || done === jobs.length) log(`  ${done}/${jobs.length}`);
      return { index: j.t.index, r };
    });
    check();

    progress({ phase: 'report', done, total: jobs.length });
    const results: TargetResult[] = targets.map((t) =>
      judge(t, runs.filter((x) => x.index === t.index).map((x) => x.r), whitelist, { clickWindowMs: config.clickWindowMs, ga360: config.ga360 }));
    const pageLoad = snap.pageLoad ? judgePageLoad(snap.pageLoad.events, whitelist, { ga360: config.ga360 }) : null;
    if (pageLoad) log(`ページを開いたとき: ${{ ng: 'NG', warn: '要確認', ok: 'OK' }[pageLoad.status]}（${pageLoad.checks.map((c) => c.event.name).join(', ') || '送信なし'}）`);

    await mkdir(outputDir, { recursive: true });
    const html = renderReport({ config, results, pageLoad, overview: snap.overview, scenarios: snap.scenarios, skipped: mergeSkipped(snap.skipped, snap.scenarios), crops: snap.crops, startedAt, durationMs: Date.now() - startedAt.getTime(), observeOnly: !whitelist });
    const htmlPath = path.join(outputDir, 'index.html');
    await writeFile(htmlPath, html);
    const judged = [...results, ...(pageLoad ? [pageLoad] : [])];
    const summary: AuditSummary = {
      ng: judged.filter((r) => r.status === 'ng').length,
      warn: judged.filter((r) => r.status === 'warn').length,
      ok: judged.filter((r) => r.status === 'ok').length,
      targets: results.length,
    };
    const durationMs = Date.now() - startedAt.getTime();
    const resultsFile = {
      url: config.url,
      startedAt: startedAt.toISOString(),
      durationMs,
      device: config.device,
      observeOnly: !whitelist,
      summary,
      /** シナリオごとの結果（手順が失敗したものはその理由） */
      scenarios: snap.scenarios.map(({ overview, ...rest }) => rest),
      /** 安全のためクリックしなかった要素（ログアウト・退会・購入などらしいもの） */
      skipped: snap.skipped,
      /** 判定の前提になった実行設定（パスワード・Cookie は含めない）。Excel の概要に出す */
      settings: pickSettings(config),
      /** 照合に使ったホワイトリスト（Excel の「ホワイトリスト」シートに出す） */
      whitelist,
      results,
      /** ページを開いたときの送信の判定（checkPageLoad のときだけ） */
      ...(pageLoad ? { pageLoad } : {}),
    };
    await writeFile(path.join(outputDir, 'results.json'), JSON.stringify(resultsFile, null, 2));
    // 切り抜き画像を残す（Excel に画像つきで書き出すときに使う）
    const cropDir = path.join(outputDir, 'crops');
    await mkdir(cropDir, { recursive: true });
    for (const t of targets) {
      const c = snap.crops.get(t.index);
      if (c) await writeFile(path.join(cropDir, `${t.index}.jpg`), c);
    }
    // Excel（画像なし）も毎回出しておく。画像つきは管理画面から
    await writeFile(path.join(outputDir, 'results.xlsx'), await buildXlsx(resultsFile));
    const draft = draftWhitelist(results, pageLoad);
    await writeFile(path.join(outputDir, 'whitelist.draft.yml'),
      '# 観測したイベントから自動生成した下書き。毎回付いていたパラメータ=required / 一部だけ=optional\n' + YAML.stringify(draft));
    log(`NG ${summary.ng} / 要確認 ${summary.warn} / OK ${summary.ok}`);
    log(`レポート: ${htmlPath}`);
    progress({ phase: 'done', done, total: jobs.length });
    return { results, pageLoad, summary, htmlPath, draft, browserLabel: label };
  } finally {
    await browser.close().catch(() => {});
  }
}

/** CLI用: YAML設定ファイルから実行 */
export async function runAudit(configPath: string, opts: AuditOptions = {}) {
  return runAuditWith(await loadConfig(configPath), opts);
}
