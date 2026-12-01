/**
 * 管理画面のサーバー。`npm start` で起動し、既定ブラウザで http://127.0.0.1:4780/ を開く。
 * 自分のPC（127.0.0.1）からしか接続できない。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { Browser, BrowserContext } from 'playwright';
import { AuditCancelled, runAuditWith, type Phase } from './audit.js';
import { launchBrowser } from './browser.js';
import { contextBaseOptions, snapshot } from './runner.js';
import { resolveConfig, type AuditConfig, type LoginConfig, type Whitelist } from './config.js';
import { CrawlCancelled, crawlSite, resolveCrawlOptions, type CrawlOptions, type CrawlResult } from './crawl.js';
import { matchesPattern, normalizeUrl } from './url-patterns.js';
import { filterStorageState } from './session-filter.js';
import { regexRisk, regexTest } from './safe-regex.js';
import { isDevice, type DeviceChoice } from './devices.js';
import { diffRuns, type RunResultsFile } from './diff.js';
import { buildXlsx, xlsxFileName, type XlsxInput } from './export-xlsx.js';
import {
  ROOT, DATA_DIR, deleteProject, getProject, getRunMeta, listProjects, listRuns, newId, readRunFile, runDir,
  saveProject, saveRunMeta, type Project, type ProjectConfig, type RunMeta,
  deleteGroup, getGroup, listGroups, saveGroup, type Group,
  crawlDir, deleteCrawl, getCrawlMeta, getCrawlResult, listCrawls, saveCrawlMeta, saveCrawlResult, type CrawlMeta,
  getCrawlSession, saveCrawlSession, type SavedSession,
} from './store.js';
import { csvToRows, mergeRows, rowsToCsv, rowsToWhitelist, whitelistToRows, type WhitelistRow } from './whitelist-rows.js';
import { rm } from 'node:fs/promises';

const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.PORT ?? 4780);
const UI_DIR = path.join(ROOT, 'ui');
const DEMO_DIR = path.join(ROOT, 'demo', 'site');
let port = BASE_PORT;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------------- 実行中の監査 ----------------

interface Live { projectId: string; phase: Phase; done: number; total: number; log: string[]; ctrl: AbortController }
const live = new Map<string, Live>();
/** 実行前の確認（対象の一覧づくり）の最中。ブラウザを1つ使うので、監査とは同時にしない */
let previewing = false;
/** 監査・対象の確認・巡回のどれかを実行中・実行待ち（対象の確認・巡回は、ほかの作業と同時にしない） */
const busy = () => live.size > 0 || runQueue.length > 0 || previewing || crawlLive.size > 0;

/** 監査を同時に走らせる上限（1つの監査がブラウザを1つ使う）。超えた分は順番待ちにする */
const MAX_PARALLEL = Math.max(1, Math.min(8, Number(process.env.GA_AUDIT_MAX_PARALLEL) || 3));
interface RunOpts { headed?: boolean; only?: number[]; device?: DeviceChoice }
interface QueuedRun { projectId: string; projectName: string; opts: RunOpts; queuedAt: string }
const runQueue: QueuedRun[] = [];
const runningProjectIds = () => new Set([...live.values()].map((l) => l.projectId));

/**
 * 監査を始めるか、上限に達していれば順番待ちに入れる。
 * 同じ設定がすでに実行中・待ちなら断る（同じ設定の結果が入り混じらないように）。
 */
async function startOrQueue(project: Project, opts: RunOpts): Promise<{ meta?: RunMeta; queued?: number }> {
  if (previewing || crawlLive.size > 0) throw new HttpError(409, '対象の確認・サイトの巡回を実行中です。終わってから実行してください');
  if (opts.device !== undefined && !isDevice(opts.device)) throw new HttpError(400, '端末は pc / iphone / android のどれかです');
  if (runningProjectIds().has(project.id)) throw new HttpError(409, `「${project.name}」はすでに実行中です`);
  if (runQueue.some((q) => q.projectId === project.id)) throw new HttpError(409, `「${project.name}」はすでに実行を待っています`);
  if (live.size < MAX_PARALLEL && runQueue.length === 0) return { meta: await startRun(project, opts) };
  runQueue.push({ projectId: project.id, projectName: project.name, opts, queuedAt: new Date().toISOString() });
  return { queued: runQueue.length };
}

/** 空きができたら、待っている監査を順に始める（設定が消えた・始められないものは飛ばす） */
let draining = false;
async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (live.size < MAX_PARALLEL && runQueue.length) {
      const q = runQueue.shift()!;
      const pr = await getProject(q.projectId).catch(() => null);
      if (!pr) continue;
      try { await startRun(pr, q.opts); } catch (e: any) { console.error(`待っていた監査「${q.projectName}」を始められませんでした: ${e?.message ?? e}`); }
    }
  } finally { draining = false; }
}

/**
 * クリックする要素の一覧を、実際にクリックせずに作る（実行前の確認・シナリオを「試す」）。
 * 画面で編集中の設定（未保存）を渡せる。保存済みのログイン状態・パスワードは、設定の保存と同じ規則で引き継ぐ。
 */
async function previewTargets(project: Project, override?: ProjectConfig) {
  if (busy()) throw new HttpError(409, '別の監査（または対象の確認・サイトの巡回）を実行中です。終わってからやり直してください');
  let config;
  try {
    config = resolveConfig(override ? mergeConfig(project.config, override) : project.config);
  } catch (e: any) { throw new HttpError(400, e.message); }
  config.storageState = project.session?.storageState;
  previewing = true;
  let browser: Browser | undefined;
  const killer = setTimeout(() => { browser?.close().catch(() => {}); }, 3 * 60_000);
  try {
    ({ browser } = await launchBrowser(config.browser, true));
    const snap = await snapshot(browser, config, { crops: false });
    const b64 = (b?: Buffer) => (b ? `data:image/jpeg;base64,${b.toString('base64')}` : undefined);
    return {
      url: config.url,
      device: config.device,
      targets: snap.targets.map((t) => ({ index: t.index, text: t.text, tag: t.tag, href: t.href, selector: t.selector, scenario: t.scenario, offscreen: !!t.offscreen })),
      skipped: snap.skipped,
      scenarios: snap.scenarios.map((x) => ({ name: x.name, targets: x.targets, error: x.error, skipped: x.skipped, overview: b64(x.overview) })),
      overview: b64(snap.overview),
    };
  } catch (e: any) {
    throw e instanceof HttpError ? e : new HttpError(400, String(e?.message ?? e).split('\n')[0]);
  } finally {
    clearTimeout(killer);
    previewing = false;
    await browser?.close().catch(() => {});
  }
}

/** 監査を今すぐ始める（上限・重複の確かめは startOrQueue で済ませてから呼ぶ） */
async function startRun(project: Project, opts: RunOpts): Promise<RunMeta> {
  // 実行時に端末を選んだらその回だけ切り替える
  const config = resolveConfig({ ...project.config, ...(opts.device ? { device: opts.device } : {}) });
  config.storageState = project.session?.storageState;
  // GA4 360 かどうかはプロパティ（＝プロジェクト）ごとに決まるので、プロジェクトの設定に従う。未分類は標準
  config.ga360 = !!(project.groupId && (await getGroup(project.groupId))?.ga360);
  const meta: RunMeta = {
    id: newId(), projectId: project.id, projectName: project.name, url: config.url,
    startedAt: new Date().toISOString(), status: 'running', usedWhitelist: !!project.whitelist, device: config.device,
  };
  await saveRunMeta(meta);
  const l: Live = { projectId: project.id, phase: 'starting', done: 0, total: 0, log: [], ctrl: new AbortController() };
  live.set(meta.id, l);
  const log = (m: string) => { l.log.push(`${new Date().toLocaleTimeString('ja-JP')} ${m}`); if (l.log.length > 500) l.log.shift(); };
  (async () => {
    try {
      const out = await runAuditWith(
        { config, whitelist: project.whitelist, outputDir: runDir(meta.id) },
        { headed: opts.headed, only: opts.only, log, signal: l.ctrl.signal, onProgress: (p) => Object.assign(l, p) },
      );
      meta.status = 'done';
      meta.summary = out.summary;
      meta.browser = out.browserLabel;
    } catch (e: any) {
      meta.status = e instanceof AuditCancelled ? 'cancelled' : 'error';
      meta.error = String(e?.message ?? e);
      log(meta.status === 'cancelled' ? '中止しました' : `エラー: ${meta.error}`);
    } finally {
      meta.finishedAt = new Date().toISOString();
      await saveRunMeta(meta).catch(() => {});
      await writeFile(path.join(runDir(meta.id), 'log.txt'), l.log.join('\n')).catch(() => {});
      live.delete(meta.id);
      void drainQueue();
    }
  })();
  return meta;
}

const withLive = (m: RunMeta) => {
  const l = live.get(m.id);
  return l ? { ...m, progress: { phase: l.phase, done: l.done, total: l.total }, log: l.log.slice(-200) } : m;
};

// ---------------- サイトの巡回（監査すべきURLパターンの洗い出し） ----------------

interface CrawlLive { done: number; total: number; discovered: number; log: string[]; ctrl: AbortController }
const crawlLive = new Map<string, CrawlLive>();

/**
 * 設定を引き継いで巡回するときの設定。Basic認証のパスワードは、認証の送信先が開始URLと同じオリジンのときだけ使う
 * （保存済みのパスワードを別のホストへ送らない）
 */
function configForUrl(base: Project | null, url: string): { config: AuditConfig; droppedAuth: boolean } {
  let config: AuditConfig;
  try { config = resolveConfig(base ? { ...base.config, url } : { url }); } catch (e: any) { throw new HttpError(400, e.message); }
  let droppedAuth = false;
  const basic = base?.config.auth?.basic;
  if (basic) {
    const dest = (() => { try { return new URL(basic.origin || base!.config.url || '').origin; } catch { return null; } })();
    if (dest !== new URL(url).origin) { config.auth = undefined; droppedAuth = true; }
  }
  config.storageState = base?.session?.storageState;
  return { config, droppedAuth };
}

/** 巡回画面で選んだ端末（PC / iPhone / Android）。指定なしなら引き継ぐ設定の端末（無ければ PC） */
function applyCrawlDevice(config: AuditConfig, device: unknown) {
  if (device === undefined || device === null || device === '') return;
  if (!isDevice(device)) throw new HttpError(400, '端末は pc / iphone / android のどれかです');
  config.device = device;
}

async function startCrawl(b: { url?: string; projectId?: string; groupId?: string; options?: Partial<CrawlOptions>; login?: LoginConfig; loginId?: string; device?: string }): Promise<CrawlMeta> {
  if (busy()) throw new HttpError(409, '別の監査（または対象の確認・サイトの巡回）を実行中です。終わるか中止してから実行してください');
  const base = b.projectId ? await getProject(b.projectId) : null;
  if (b.projectId && !base) throw new HttpError(404, '引き継ぐ設定が見つかりません');
  const groupId = await checkGroupId(b.groupId);
  const url = String(b.url ?? '').trim() || base?.config.url || '';
  if (!url) throw new HttpError(400, '開始URLを入れてください');
  const { config, droppedAuth } = configForUrl(base, url);
  applyCrawlDevice(config, b.device);
  config.login = loginFrom(b.login, base);
  // 巡回画面で保存したログイン状態があれば、引き継ぐ設定のものより優先する
  let session: SavedSession | undefined = base?.session;
  if (b.loginId) {
    const l = crawlLogins.get(String(b.loginId));
    if (!l?.session) throw new HttpError(400, '巡回画面で保存したログイン状態が見つかりません（2時間で消えます。サーバーを起動し直したときも消えます）。もう一度ログインして保存してください');
    session = l.session;
  }
  config.storageState = session?.storageState;
  let options: CrawlOptions;
  try { options = resolveCrawlOptions(b.options ?? {}); } catch (e: any) { throw new HttpError(400, e.message); }
  const meta: CrawlMeta = {
    id: newId(), url: config.url, projectId: base?.id, projectName: base?.name, groupId, startedAt: new Date().toISOString(),
    status: 'running', options, device: config.device,
    login: b.login ? (config.login ?? null) : undefined, loginSource: b.loginId ? 'crawl' : session ? 'project' : undefined,
  };
  await saveCrawlMeta(meta);
  // 結果から作る設定にも写すので、巡回の結果フォルダに残す（画面には返さない）
  if (session) await saveCrawlSession(meta.id, session);
  if (b.loginId) await dropCrawlLogin(String(b.loginId));
  const l: CrawlLive = { done: 0, total: options.maxPages, discovered: 0, log: [], ctrl: new AbortController() };
  crawlLive.set(meta.id, l);
  const log = (m: string) => { l.log.push(`${new Date().toLocaleTimeString('ja-JP')} ${m}`); if (l.log.length > 500) l.log.shift(); };
  if (droppedAuth) log('Basic認証の送信先が開始URLと違うので、認証情報は使いません');
  if (session) log(`ログイン状態: ${b.loginId ? 'この巡回のために保存したもの' : `「${base?.name}」に保存したもの`}（${new Date(session.savedAt).toLocaleString('ja-JP')} 保存）`);
  if (session && session.device !== config.device) log(`ログイン状態を保存した端末（${session.device}）と巡回の端末（${config.device}）が違います。サイトによってはログインが切れます`);
  (async () => {
    let browser: Browser | undefined;
    try {
      const launched = await launchBrowser(config.browser, true);
      browser = launched.browser;
      log(`ブラウザ: ${launched.label}`);
      const result = await crawlSite(browser, config, options, {
        log, signal: l.ctrl.signal,
        onProgress: (p) => { l.done = p.visited; l.total = p.total; l.discovered = p.discovered; },
      });
      await saveCrawlResult(meta.id, result);
      meta.status = 'done';
      meta.summary = { patterns: result.patterns.length, discovered: result.stats.discovered, visited: result.stats.visited, stoppedBy: result.stoppedBy };
      log(`完了: パターン ${result.patterns.length} 件（見つけたURL ${result.stats.discovered} 件・開いたページ ${result.stats.visited} 件）`);
    } catch (e: any) {
      meta.status = e instanceof CrawlCancelled ? 'cancelled' : 'error';
      meta.error = String(e?.message ?? e).split('\n')[0];
      log(meta.status === 'cancelled' ? '中止しました' : `エラー: ${meta.error}`);
    } finally {
      await browser?.close().catch(() => {});
      meta.finishedAt = new Date().toISOString();
      await saveCrawlMeta(meta).catch(() => {});
      await writeFile(path.join(crawlDir(meta.id), 'log.txt'), l.log.join('\n')).catch(() => {});
      crawlLive.delete(meta.id);
    }
  })();
  return meta;
}

const withCrawlLive = (m: CrawlMeta) => {
  const l = crawlLive.get(m.id);
  return l ? { ...m, progress: { done: l.done, total: l.total, discovered: l.discovered }, log: l.log.slice(-200) } : m;
};

/** パターンごとに、すでにそのパターンを監査している設定を添える（まだ設定の無いパターン＝監査の抜け） */
async function withCoverage(r: CrawlResult) {
  const projects = await listProjects();
  return {
    ...r,
    pages: undefined,
    patterns: r.patterns.map((p) => ({
      ...p,
      projects: projects.filter((pr) => pr.config.url && matchesPattern(p, pr.config.url, r.options)).map((pr) => ({ id: pr.id, name: pr.name })),
    })),
  };
}

/** 選んだパターンの代表のURLで、監査の設定を作る（引き継ぐ設定があれば、その設定・ホワイトリスト・ログイン状態を写す） */
async function projectsFromCrawl(meta: CrawlMeta, r: CrawlResult, picked: string[]) {
  if (!Array.isArray(picked) || !picked.length) throw new HttpError(400, 'パターンを選んでください');
  if (picked.length > 100) throw new HttpError(400, '一度に作れる設定は100件までです');
  const base = meta.projectId ? await getProject(meta.projectId) : null;
  // 巡回のときに選んだプロジェクトへ入れる（消されていたら、引き継いだ設定と同じプロジェクト・それも無ければ未分類）
  const groupId = (meta.groupId && (await getGroup(meta.groupId)) ? meta.groupId : undefined)
    ?? (base?.groupId && (await getGroup(base.groupId)) ? base.groupId : undefined);
  // 巡回に使ったログイン状態（巡回画面で保存したもの・引き継いだ設定のもの）。古い巡回には無いので引き継ぐ設定のものを使う
  const session = (await getCrawlSession(meta.id)) ?? base?.session;
  const created: { id: string; name: string; url: string }[] = [];
  const notes: string[] = [];
  // 入れる先のプロジェクトに、同じURL・同じ端末の設定がすでにあれば作らない（今回作った分どうしも）。
  // 端末が違えば別の監査なので作る。URLは # と計測用のクエリを落とし、クエリの順番をそろえて比べる
  const sameKey = (url: string | undefined, device: string | undefined) => `${device || 'pc'} ${normalizeUrl(url ?? '') ?? url ?? ''}`;
  const existing = new Map<string, string>();
  for (const pr of await listProjects()) {
    if ((pr.groupId || undefined) === groupId && pr.config.url) existing.set(sameKey(pr.config.url, pr.config.device), pr.name);
  }
  const skipped: { pattern: string; url: string; existing: string }[] = [];
  for (const key of picked) {
    // 対象ドメインでサブドメインもたどると、別のホストに同じパターンがありうるので、オリジン＋パターンで選ぶ（古い画面からはパターンだけ）
    const pat = r.patterns.find((p) => p.origin + p.pattern === key) ?? r.patterns.find((p) => p.pattern === key);
    if (!pat) throw new HttpError(400, `パターンが見つかりません: ${key}`);
    const host = (() => { try { return new URL(pat.origin).host; } catch { return ''; } })();
    const now = new Date().toISOString();
    const config: ProjectConfig = base ? structuredClone(base.config) : {};
    config.url = pat.representative;
    // 巡回した端末で見つけたページなので、作る設定もその端末にする（スマホ専用のページ・作りの違いがあるため）
    if (meta.device) config.device = meta.device;
    const dupOf = existing.get(sameKey(config.url, config.device));
    if (dupOf !== undefined) { skipped.push({ pattern: `${host}${pat.pattern}`, url: pat.representative, existing: dupOf }); continue; }
    if (pat.visited === 0) notes.push(`${host}${pat.pattern}: 代表のURLは巡回で開いていない（未確認）ので、ページがあるか確かめてください: ${pat.representative}`);
    // 巡回画面で入れたログインの設定（空にしたときは null）で上書きする
    if (meta.login !== undefined) { if (meta.login) config.login = meta.login; else delete config.login; }
    const basic = config.auth?.basic;
    if (basic && base) {
      const dest = (() => { try { return new URL(basic.origin || base.config.url || '').origin; } catch { return null; } })();
      if (dest !== new URL(pat.representative).origin) { config.auth = undefined; notes.push(`${pat.pattern}: 認証の送信先が違うので、Basic認証は引き継ぎませんでした`); }
    }
    try { resolveConfig(config); } catch (e: any) { throw new HttpError(400, `${pat.pattern}: ${e.message}`); }
    const pr: Project = {
      id: newId(),
      // 元の設定の名前はページ固有のことが多いので、ホスト＋パターンにする（本番・ステージングの区別もつく）
      name: `${host}${pat.pattern}`.slice(0, 120),
      ...(groupId ? { groupId } : {}),
      config,
      whitelist: base?.whitelist ? structuredClone(base.whitelist) : null,
      ...(session ? { session: structuredClone(session) } : {}),
      createdAt: now, updatedAt: now,
    };
    await saveProject(pr);
    created.push({ id: pr.id, name: pr.name, url: pat.representative });
    existing.set(sameKey(config.url, config.device), pr.name);
  }
  return { created, skipped, notes, groupId: groupId ?? null };
}

/** 巡回の結果に、ホストが2つ以上あるか（対象ドメインでサブドメインもたどったとき） */
const manyHosts = (r: CrawlResult) => new Set(r.patterns.map((p) => p.origin)).size > 1;

const CSV_FORMULA = /^[=+\-@\t\r]/;
function toCsv(rows: (string | number | boolean | undefined | null)[][]): string {
  // Excel で数式として評価されないよう先頭に ' を付け、文字化けしないよう BOM を付ける
  const esc = (raw: unknown) => {
    const s = raw === undefined || raw === null ? '' : String(raw);
    const v = CSV_FORMULA.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return '﻿' + rows.map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n';
}

// ---------------- ログイン状態の保存（画面付きブラウザで本人がログイン） ----------------

interface Capture { browser: Browser; ctx: BrowserContext; device: string; timer: NodeJS.Timeout; closed: boolean }
const captures = new Map<string, Capture>();

async function stopCapture(id: string) {
  const c = captures.get(id);
  if (!c) return;
  captures.delete(id);
  clearTimeout(c.timer);
  await c.browser.close().catch(() => {});
}

async function startCapture(pr: Project) {
  await openCapture(pr.id, resolveConfig(pr.config));
}

/** ログイン用のブラウザを開く。key は設定のID、または巡回画面用の `crawl-<id>` */
async function openCapture(key: string, config: AuditConfig) {
  if (captures.has(key)) throw new HttpError(409, 'すでにログイン用のブラウザを開いています');
  // 本人が操作するので画面付き。テスト時だけ環境変数で画面なしにできる
  const { browser } = await launchBrowser(config.browser, !!process.env.GA_AUDIT_CAPTURE_HEADLESS);
  // 毎回まっさらな状態からログインしてもらう
  const ctx = await browser.newContext(contextBaseOptions(config, { withSession: false }));
  const patterns = config.collect.pathPatterns;
  patterns.forEach((p) => new RegExp(p)); // 読めないパターンはここで止める
  // ログイン操作中のGA4送信も止める（本番データを汚さない）。パスはサイト側が決めるので時間制限つきで当てる
  const isCollect = (path: string) => patterns.some((p) => { try { return regexTest(p, path.slice(0, 2048), 50); } catch { return false; } });
  await ctx.route((u) => isCollect(u.pathname), (r) => r.fulfill({ status: 204, body: '' }));
  const c: Capture = {
    browser, ctx, device: config.device, closed: false,
    // 放置されたら30分で閉じる
    timer: setTimeout(() => { stopCapture(key); }, 30 * 60_000),
  };
  browser.on('disconnected', () => { c.closed = true; captures.delete(key); clearTimeout(c.timer); });
  captures.set(key, c);
  const page = await ctx.newPage();
  page.goto(config.login?.url || config.url).catch(() => { /* 開けなくても本人がURLを入れ直せる */ });
}

async function saveCapture(pr: Project) {
  pr.session = await takeCapture(pr.id, resolveConfig(pr.config));
  pr.updatedAt = new Date().toISOString();
  await saveProject(pr);
  await stopCapture(pr.id);
}

/** 開いているログイン用のブラウザから、対象サイトの Cookie・localStorage だけを取り出す */
async function takeCapture(key: string, config: AuditConfig): Promise<SavedSession> {
  const c = captures.get(key);
  if (!c || c.closed) throw new HttpError(409, 'ログイン用のブラウザが開いていません（閉じられたか時間切れです）。もう一度「ブラウザでログインして保存」から始めてください');
  // ウィンドウを閉じていてもコンテキストが生きていれば保存できる
  const hostOf = (u?: string) => { try { return u ? new URL(u).hostname : ''; } catch { return ''; } };
  const hosts = [hostOf(config.url), hostOf(config.login?.url), ...(config.network.allowHosts ?? [])];
  const { state: storageState, dropped } = filterStorageState(await c.ctx.storageState(), hosts);
  return { storageState, savedAt: new Date().toISOString(), device: c.device, dropped };
}

// ---------------- 巡回画面でのログイン（巡回を始める前に保存しておき、巡回と作る設定に使う） ----------------

interface CrawlLogin { config: AuditConfig; session?: SavedSession; timer: NodeJS.Timeout }
/** 巡回を始めるまでの間だけメモリに置く（2時間で捨てる）。巡回を始めると巡回の結果フォルダに保存する */
const crawlLogins = new Map<string, CrawlLogin>();
const CRAWL_LOGIN_TTL = 2 * 60 * 60_000;

async function startCrawlLogin(b: { url?: string; projectId?: string; login?: LoginConfig; device?: string }) {
  const base = b.projectId ? await getProject(b.projectId) : null;
  if (b.projectId && !base) throw new HttpError(404, '引き継ぐ設定が見つかりません');
  const url = String(b.url ?? '').trim() || base?.config.url || '';
  if (!url) throw new HttpError(400, '先に開始URLを入れてください');
  const { config } = configForUrl(base, url);
  // ログイン状態は端末（UA）ごとに切れることがあるので、巡回と同じ端末でログインする
  applyCrawlDevice(config, b.device);
  config.login = loginFrom(b.login, base);
  config.storageState = undefined;
  const id = newId();
  const l: CrawlLogin = { config, timer: setTimeout(() => dropCrawlLogin(id), CRAWL_LOGIN_TTL) };
  crawlLogins.set(id, l);
  try { await openCapture(`crawl-${id}`, config); } catch (e: any) { await dropCrawlLogin(id); throw e instanceof HttpError ? e : new HttpError(400, String(e?.message ?? e).split('\n')[0]); }
  return crawlLoginInfo(id);
}
async function dropCrawlLogin(id: string) {
  const l = crawlLogins.get(id);
  if (l) clearTimeout(l.timer);
  crawlLogins.delete(id);
  await stopCapture(`crawl-${id}`);
}
const crawlLoginInfo = (id: string) => {
  const l = crawlLogins.get(id);
  return { id, capturing: captures.has(`crawl-${id}`), session: l?.session ? sessionInfo({ session: l.session } as Project) : null };
};

/** 画面から来たログインの設定（空欄は省く）。無ければ引き継ぐ設定のもの */
function loginFrom(login: LoginConfig | undefined, base: Project | null): LoginConfig | undefined {
  if (!login) return base?.config.login;
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 2048) : undefined);
  const out: LoginConfig = { url: pick(login.url), checkSelector: pick(login.checkSelector), loginUrlPattern: pick(login.loginUrlPattern) };
  if (out.url && !/^https?:\/\//.test(out.url)) throw new HttpError(400, 'ログイン保存時に最初に開くページは http:// か https:// で始めてください');
  if (out.loginUrlPattern) { try { new RegExp(out.loginUrlPattern); } catch { throw new HttpError(400, `「ログイン画面のURL」の正規表現が正しくありません: ${out.loginUrlPattern}`); } }
  return out.url || out.checkSelector || out.loginUrlPattern ? out : undefined;
}

// ---------------- プロジェクト（パスワードは画面に返さない） ----------------

function sessionInfo(p: Project) {
  const s = p.session;
  if (!s) return null;
  const cookies = s.storageState.cookies ?? [];
  const exp = cookies.map((c) => c.expires).filter((e) => e > 0);
  return {
    savedAt: s.savedAt,
    device: s.device,
    cookies: cookies.length,
    domains: [...new Set(cookies.map((c) => c.domain.replace(/^\./, '')))].sort(),
    /** いちばん早く切れる Cookie の期限（無期限・セッションCookieのみなら null） */
    earliestExpiry: exp.length ? new Date(Math.min(...exp) * 1000).toISOString() : null,
    hasSessionCookies: cookies.some((c) => c.expires <= 0),
    /** 対象サイト以外として保存しなかった Cookie / localStorage の件数 */
    dropped: s.dropped ?? null,
  };
}

function publicProject(p: Project) {
  const basic = p.config.auth?.basic;
  return {
    ...p,
    whitelist: undefined,
    session: sessionInfo(p),
    capturing: captures.has(p.id),
    whitelistEnabled: !!p.whitelist,
    config: { ...p.config, auth: basic ? { basic: { ...basic, password: '' } } : undefined },
    passwordSet: !!basic?.password,
  };
}

function mergeConfig(prev: ProjectConfig | undefined, next: ProjectConfig): ProjectConfig {
  const basic = next.auth?.basic;
  const prevBasic = prev?.auth?.basic;
  // パスワード欄が空なら前の値を残す（画面には返していないため）。
  // ただし送信先（対象URLのオリジン / 認証の送信先オリジン）やユーザー名が変わったときは引き継がない
  // （保存済みのパスワードを別のホストへ送らせないため）
  if (basic && !basic.password && prevBasic?.password) {
    const dest = (c: ProjectConfig, b: { origin?: string }) => { try { return new URL(b.origin || c.url || '').origin; } catch { return null; } };
    const a = prev && dest(prev, prevBasic), z = dest(next, basic);
    if (a && z && a === z && prevBasic.username === basic.username) basic.password = prevBasic.password;
    else throw new HttpError(400, '対象URL・認証の送信先・ユーザー名が変わったため、保存済みのパスワードは使えません。パスワードを入れ直してください');
  }
  resolveConfig(next); // 検証だけ
  return next;
}

/** 画面から渡されたプロジェクトのID。空なら未分類（undefined）、存在しなければ 400 */
async function checkGroupId(id: unknown): Promise<string | undefined> {
  if (id === undefined || id === null || id === '') return undefined;
  if (typeof id !== 'string' || !(await getGroup(id).catch(() => null))) throw new HttpError(400, 'プロジェクトが見つかりません');
  return id;
}

const groupName = (s: unknown) => {
  const n = String(s ?? '').trim().slice(0, 120);
  if (!n) throw new HttpError(400, 'プロジェクトの名前を入れてください');
  return n;
};
async function createGroup(name: string): Promise<Group> {
  const now = new Date().toISOString();
  const g: Group = { id: newId(), name, createdAt: now, updatedAt: now };
  await saveGroup(g);
  return g;
}

/** 未分類の監査の設定を、URLのホストごとのプロジェクトにまとめる（同じ名前のプロジェクトがあればそこへ入れる） */
async function groupUnassignedByHost() {
  const groups = await listGroups();
  const byName = new Map(groups.map((g) => [g.name, g]));
  let moved = 0, created = 0;
  for (const p of await listProjects()) {
    if (p.groupId && groups.some((g) => g.id === p.groupId)) continue;
    const host = (() => { try { return new URL(p.config.url ?? '').host; } catch { return ''; } })() || 'URLなし';
    let g = byName.get(host);
    if (!g) { g = await createGroup(host); byName.set(host, g); created++; }
    p.groupId = g.id;
    await saveProject(p);
    moved++;
  }
  return { moved, created };
}

async function demoProject(): Promise<Project> {
  const wl = YAML.parse(await readFile(path.join(ROOT, 'demo', 'whitelist.yml'), 'utf8')) as Whitelist;
  const now = new Date().toISOString();
  return {
    id: newId(), name: 'デモサイト', createdAt: now, updatedAt: now, whitelist: wl,
    groupId: ((await listGroups()).find((g) => g.name === 'デモ') ?? (await createGroup('デモ'))).id,
    config: { url: `http://${HOST}:${port}/demo-site/index.html`, normalRuns: 2, waitAfterClickMs: 1500, concurrency: 4 },
  };
}

/** 保存した正規表現のうち、判定が遅くなるおそれのあるもの（M6: 保存は止めずに警告だけ返す） */
function whitelistRegexWarnings(rows: WhitelistRow[]) {
  const out: { event: string; param: string; message: string }[] = [];
  for (const r of rows) {
    const v = (r.values ?? '').trim();
    if (v.length > 2 && v.startsWith('/') && v.endsWith('/')) {
      const risk = regexRisk(v.slice(1, -1));
      if (risk) out.push({ event: r.event, param: r.param, message: risk });
    }
  }
  return out;
}
function configRegexWarnings(c: ProjectConfig) {
  const out: { field: string; message: string }[] = [];
  const check = (field: string, pattern: string | undefined) => {
    if (!pattern) return;
    const risk = regexRisk(pattern);
    if (risk) out.push({ field, message: risk });
  };
  check('ログイン画面のURL', c.login?.loginUrlPattern);
  for (const pt of c.collect?.pathPatterns ?? []) check('GA4送信とみなすパス', pt);
  return out;
}

// ---------------- HTTP ----------------

async function body<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 10 * 1024 * 1024) throw new HttpError(413, 'データが大きすぎます');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {} as T;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T; } catch { throw new HttpError(400, 'JSONが不正です'); }
}

function send(res: ServerResponse, status: number, data: unknown, type = 'application/json; charset=utf-8', extraHeaders: Record<string, string> = {}) {
  const buf = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, {
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    // 他サイトの iframe に埋め込まれてクリックさせられる（クリックジャッキング）のを防ぐ
    'x-frame-options': 'SAMEORIGIN', 'content-security-policy': "frame-ancestors 'self'", ...extraHeaders,
  });
  res.end(buf);
}

const REPORT_CSP = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation; default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'self'";

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
};
async function sendFile(res: ServerResponse, base: string, rel: string) {
  const file = path.join(base, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(base + path.sep) && file !== base) throw new HttpError(403, 'forbidden');
  let data: Buffer;
  try { data = await readFile(file); } catch { throw new HttpError(404, 'ファイルがありません'); }
  send(res, 200, data, TYPES[path.extname(file)] ?? 'application/octet-stream');
}

/** DNSリバインディング・他サイトからの操作を防ぐ */
// ---------------- 起動トークン（L4） ----------------
// 同じPCの別のプロセス・別のユーザーから管理画面のAPIを使われないよう、起動トークンを知っているブラウザだけに許す。
// トークンは data/server-token（本人だけ読める）に置き、再起動しても同じものを使う（ブックマークが切れない）。
const COOKIE = 'gca_session';
let token = '';
async function loadToken() {
  if (process.env.GA_AUDIT_TOKEN) { token = process.env.GA_AUDIT_TOKEN; return; }
  const file = path.join(DATA_DIR, 'server-token');
  try { token = (await readFile(file, 'utf8')).trim(); } catch { /* 初回 */ }
  if (token.length < 32) {
    token = randomBytes(24).toString('base64url');
    await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    await writeFile(file, token, { mode: 0o600 });
  }
  await chmod(file, 0o600).catch(() => {});
}
const sameToken = (v: string | null | undefined) => {
  if (!v) return false;
  const a = Buffer.from(v), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};
function cookieToken(req: IncomingMessage) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}
const NEED_TOKEN_HTML = `<!doctype html><meta charset="utf-8"><title>GA Click Audit</title>
<body style="font:15px/1.7 -apple-system,'Segoe UI','Hiragino Sans',Meiryo,sans-serif;max-width:560px;margin:80px auto;padding:0 16px;color:#1d2330">
<h1 style="font-size:20px">管理画面を開くには、起動時に表示されたURLを使ってください</h1>
<p>このPCの別のプログラムから操作されないよう、管理画面は起動トークンを知っているブラウザだけが使えます。</p>
<p>起動したときの画面（ターミナル。Windows では黒い画面）に表示される <code>http://127.0.0.1:…/?token=…</code> のURLを開いてください（一度開けば、このブラウザでは以後そのまま使えます）。起動ファイルをもう一度ダブルクリックしても開けます。</p>
</body>`;

function guard(req: IncomingMessage) {
  const host = req.headers.host ?? '';
  if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'このサーバーには 127.0.0.1 から接続してください');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${HOST}:${port}` && origin !== `http://localhost:${port}`) throw new HttpError(403, '他のサイトからの操作は受け付けません');
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'application/json で送ってください');
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${HOST}:${port}`);
  const p = url.pathname;
  const m = req.method ?? 'GET';
  let mm: RegExpMatchArray | null;

  // デモサイト（Playwright から開く。GA4 送信先のダミーも兼ねる）
  if (p.startsWith('/demo-site/')) {
    if (p.endsWith('/collect')) return send(res, 204, '');
    return sendFile(res, DEMO_DIR, p.slice('/demo-site/'.length) || 'index.html');
  }
  if (p.endsWith('/g/collect')) return send(res, 204, '');

  guard(req);

  // 起動時のURL（?token=）で開いたら Cookie を渡して、トークンを消したURLへ移す
  const qToken = url.searchParams.get('token');
  if (qToken !== null && (p === '/' || p === '/index.html')) {
    if (!sameToken(qToken)) { res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(NEED_TOKEN_HTML); return; }
    res.writeHead(302, {
      location: '/', 'cache-control': 'no-store',
      'set-cookie': `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`,
    });
    res.end();
    return;
  }
  if (!sameToken(cookieToken(req))) {
    if (m === 'GET' && (p === '/' || p === '/index.html')) { res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'SAMEORIGIN' }); res.end(NEED_TOKEN_HTML); return; }
    throw new HttpError(401, '管理画面は起動時に表示されたURL（?token=…）から開いてください');
  }

  if (p === '/' || p === '/index.html') return sendFile(res, UI_DIR, 'index.html');
  if (p.startsWith('/ui/')) return sendFile(res, UI_DIR, p.slice(4));
  if ((mm = p.match(/^\/runs\/([a-f0-9]+)\/export\.xlsx$/))) {
    const meta = await getRunMeta(mm[1]);
    if (!meta || meta.status !== 'done') throw new HttpError(404, '完了した実行ではありません');
    const file = JSON.parse(await readRunFile(meta.id, 'results.json')) as XlsxInput;
    let crops: Map<number, Buffer> | undefined;
    if (url.searchParams.get('images') === '1') {
      // 画像は実行時に crops/<番号>.jpg として残している（古い実行には無いので画像なしになる）
      const dir = path.join(runDir(meta.id), 'crops');
      crops = new Map();
      for (const f of await readdir(dir).catch(() => [] as string[])) {
        const m = f.match(/^(\d+)\.jpg$/);
        if (m) crops.set(Number(m[1]), await readFile(path.join(dir, f)));
      }
    }
    const input: XlsxInput = { ...file, name: meta.projectName, device: file.device ?? meta.device, observeOnly: file.observeOnly ?? !meta.usedWhitelist };
    const name = xlsxFileName(input);
    return send(res, 200, await buildXlsx(input, { crops }), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', {
      'content-disposition': `attachment; filename="ga-click-audit.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  }
  if ((mm = p.match(/^\/runs\/([a-f0-9]+)\/report$/))) {
    const meta = await getRunMeta(mm[1]);
    let html: string;
    try { html = await readFile(path.join(runDir(mm[1]), 'index.html'), 'utf8'); } catch { throw new HttpError(404, 'レポートがありません'); }
    // 管理画面の外（新しいタブ）で開いたときは、ホーム・設定・この実行へ戻るバーを付ける。埋め込み表示（?embed=1）では付けない
    if (url.searchParams.get('embed') !== '1') {
      const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
      const bar = `<nav style="display:flex;gap:16px;align-items:center;padding:8px 24px;background:#12161f;color:#c8cdd6;font:13px -apple-system,'Segoe UI','Hiragino Sans',Meiryo,sans-serif">`
        + `<a href="/#/" style="color:#fff;font-weight:700;text-decoration:none">← ホーム</a>`
        + (meta ? `<a href="/#/p/${meta.projectId}" style="color:#c8cdd6;text-decoration:none">${esc(meta.projectName)}</a>`
          + `<a href="/#/run/${meta.id}" style="color:#c8cdd6;text-decoration:none">この実行を管理画面で開く</a>` : '')
        + `<span style="margin-left:auto;opacity:.6">GA Click Audit</span></nav>`;
      html = html.replace(/<body>/, () => `<body>${bar}`);
    } else {
      // 管理画面に埋め込むときは、見出しと日時（外側の見出しと重複）を隠して絞り込みだけ残す
      html = html.replace('</head>', () => '<style>header h1, header > .small { display: none } header { padding-top: 10px }</style></head>');
    }
    // レポートは監査対象ページ由来の文字列を含むので、sandbox（不透明オリジン）で管理画面のAPIを叩けないようにする（多層防御）
    return send(res, 200, html, 'text/html; charset=utf-8', { 'content-security-policy': REPORT_CSP });
  }

  if ((mm = p.match(/^\/crawls\/([a-f0-9]+)\/(patterns|pages)\.csv$/))) {
    const meta = await getCrawlMeta(mm[1]);
    const r = meta && meta.status === 'done' ? await getCrawlResult(meta.id) : null;
    if (!meta || !r) throw new HttpError(404, '完了した巡回ではありません');
    const csv = mm[2] === 'patterns'
      ? toCsv([['パターン', '見つけたページ数', '開いたページ数', '代表のURL', 'ページの題名', 'クリック対象の数', '作りのばらつき', '例'],
        ...r.patterns.map((x) => [manyHosts(r) ? `${new URL(x.origin).host}${x.pattern}` : x.pattern, x.pages, x.visited, x.representative, x.title, x.targets, x.mixed ? 'あり' : '', x.samples.join(' ')])])
      : toCsv([['URL', 'パターン', '深さ', '見つけた場所', '開いた', 'HTTP', '題名', 'クリック対象の数', 'エラー', '転送先'],
        ...r.pages.map((x) => [x.url, x.pattern, x.depth, { start: '開始', link: 'リンク', sitemap: 'サイトマップ' }[x.from], x.visited ? '済' : '', x.status, x.title, x.targets, x.error, x.redirectedTo])]);
    const name = `crawl-${new URL(r.startUrl).host}-${meta.startedAt.slice(0, 10)}-${mm[2]}.csv`;
    return send(res, 200, csv, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"` });
  }

  // ---- API ----
  if (p === '/api/status' && m === 'GET') {
    const metas = (await Promise.all([...live.keys()].map((id) => getRunMeta(id)))).filter((x): x is RunMeta => !!x).map(withLive);
    const cid = [...crawlLive.keys()][0];
    const cmeta = cid ? await getCrawlMeta(cid) : null;
    return send(res, 200, {
      dataDir: DATA_DIR,
      runs: metas, // 実行中の監査（同時に複数）
      running: metas[0] ?? null, // 互換: 1件目
      queued: runQueue.map((q) => ({ projectId: q.projectId, projectName: q.projectName, device: q.opts.device, queuedAt: q.queuedAt })),
      maxParallel: MAX_PARALLEL,
      crawling: cmeta ? withCrawlLive(cmeta) : null, platform: process.platform,
      canRestart: canRestart(),
    });
  }

  // 管理画面からの再起動（npm start / 起動ファイルで起動したときだけ。起動処理が同じポートで起動し直す）
  if (p === '/api/restart' && m === 'POST') {
    if (!canRestart()) throw new HttpError(409, 'この起動方法では画面から再起動できません。ターミナルで止めて、もう一度起動してください');
    const busy = [
      live.size ? `監査の実行中（${live.size}件）` : '',
      runQueue.length ? `順番待ち（${runQueue.length}件）` : '',
      crawlLive.size ? 'サイトの巡回中' : '',
      captures.size || crawlLogins.size ? 'ログイン用のブラウザを開いている' : '',
    ].filter(Boolean);
    if (busy.length) throw new HttpError(409, `${busy.join('・')}ため、再起動できません。終わってからもう一度押してください`);
    send(res, 200, { ok: true, port });
    // 応答を返しきってから、起動処理に合図して終わる
    setTimeout(() => { process.send!({ type: 'restart', port }, () => process.exit(0)); }, 100);
    return;
  }

  // 選んだ設定をまとめて実行（上限を超えた分は順番待ち）
  if (p === '/api/runs/batch' && m === 'POST') {
    const b = await body<{ ids?: string[]; device?: DeviceChoice }>(req);
    const ids = [...new Set(Array.isArray(b.ids) ? b.ids.map(String) : [])];
    if (!ids.length) throw new HttpError(400, '実行する設定を選んでください');
    if (b.device !== undefined && !isDevice(b.device)) throw new HttpError(400, '端末は pc / iphone / android のどれかです');
    const out = { started: [] as string[], queued: [] as string[], skipped: [] as { name: string; reason: string }[] };
    for (const id of ids) {
      const pr = await getProject(id);
      if (!pr) { out.skipped.push({ name: id, reason: '設定が見つかりません' }); continue; }
      try {
        const r = await startOrQueue(pr, { device: b.device });
        (r.meta ? out.started : out.queued).push(pr.name);
      } catch (e: any) { out.skipped.push({ name: pr.name, reason: String(e?.message ?? e) }); }
    }
    return send(res, 200, out);
  }

  // 順番待ちの取り消し（projectId なしで全部）
  if ((mm = p.match(/^\/api\/queue(?:\/([a-f0-9]+))?$/)) && m === 'DELETE') {
    const before = runQueue.length;
    for (let i = runQueue.length - 1; i >= 0; i--) if (!mm[1] || runQueue[i].projectId === mm[1]) runQueue.splice(i, 1);
    return send(res, 200, { removed: before - runQueue.length });
  }

  if (p === '/api/crawl-logins' && m === 'POST') {
    const b = await body<{ url?: string; projectId?: string; login?: LoginConfig; device?: string }>(req);
    return send(res, 201, await startCrawlLogin(b));
  }
  if ((mm = p.match(/^\/api\/crawl-logins\/([a-f0-9]+)(?:\/(save|cancel))?$/))) {
    const l = crawlLogins.get(mm[1]);
    if (!l) throw new HttpError(404, 'ログインの手続きが見つかりません（2時間で消えます）。もう一度「ブラウザでログインして保存」から始めてください');
    const key = `crawl-${mm[1]}`;
    if (!mm[2] && m === 'GET') return send(res, 200, crawlLoginInfo(mm[1]));
    if (!mm[2] && m === 'DELETE') { await dropCrawlLogin(mm[1]); return send(res, 200, { ok: true }); }
    if (mm[2] === 'save' && m === 'POST') {
      l.session = await takeCapture(key, l.config);
      await stopCapture(key);
      return send(res, 200, crawlLoginInfo(mm[1]));
    }
    if (mm[2] === 'cancel' && m === 'POST') {
      await stopCapture(key);
      if (!l.session) await dropCrawlLogin(mm[1]);
      return send(res, 200, { ...crawlLoginInfo(mm[1]), dropped: !l.session });
    }
  }
  if (p === '/api/crawls' && m === 'GET') return send(res, 200, (await listCrawls()).map(withCrawlLive));
  if (p === '/api/crawls' && m === 'POST') {
    const b = await body<{ url?: string; projectId?: string; groupId?: string; options?: Partial<CrawlOptions>; login?: LoginConfig; loginId?: string; device?: string }>(req);
    return send(res, 201, await startCrawl(b));
  }
  if ((mm = p.match(/^\/api\/crawls\/([a-f0-9]+)$/))) {
    const meta = await getCrawlMeta(mm[1]);
    if (!meta) throw new HttpError(404, '巡回の履歴が見つかりません');
    if (m === 'GET') {
      let log: string[] | undefined;
      if (!crawlLive.has(meta.id)) log = (await readFile(path.join(crawlDir(meta.id), 'log.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
      const r = meta.status === 'done' ? await getCrawlResult(meta.id) : null;
      return send(res, 200, { ...withCrawlLive(meta), ...(log ? { log } : {}), result: r ? await withCoverage(r) : null });
    }
    if (m === 'DELETE') {
      if (crawlLive.has(meta.id)) throw new HttpError(409, '巡回中は削除できません。先に中止してください');
      await deleteCrawl(meta.id);
      return send(res, 200, { ok: true });
    }
  }
  if ((mm = p.match(/^\/api\/crawls\/([a-f0-9]+)\/cancel$/)) && m === 'POST') {
    crawlLive.get(mm[1])?.ctrl.abort();
    return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/crawls\/([a-f0-9]+)\/projects$/)) && m === 'POST') {
    const meta = await getCrawlMeta(mm[1]);
    const r = meta && meta.status === 'done' ? await getCrawlResult(meta.id) : null;
    if (!meta || !r) throw new HttpError(404, '完了した巡回ではありません');
    const b = await body<{ patterns: string[] }>(req);
    return send(res, 201, await projectsFromCrawl(meta, r, b.patterns));
  }
  if (p === '/api/projects' && m === 'GET') {
    const [projects, runs] = await Promise.all([listProjects(), listRuns()]);
    return send(res, 200, projects.map((pr) => {
      const mine = runs.filter((r) => r.projectId === pr.id);
      return { ...publicProject(pr), lastRun: mine[0] ? withLive(mine[0]) : null, recentRuns: mine.slice(0, 12).reverse() };
    }));
  }
  if (p === '/api/groups' && m === 'GET') return send(res, 200, await listGroups());
  if (p === '/api/groups' && m === 'POST') {
    const b = await body<{ name?: string }>(req);
    return send(res, 201, await createGroup(groupName(b.name)));
  }
  if (p === '/api/groups/by-host' && m === 'POST') return send(res, 200, await groupUnassignedByHost());
  if ((mm = p.match(/^\/api\/groups\/([a-f0-9]+)$/))) {
    const g = await getGroup(mm[1]);
    if (!g) throw new HttpError(404, 'プロジェクトが見つかりません');
    if (m === 'GET') return send(res, 200, g);
    if (m === 'PUT') {
      const b = await body<{ name?: string; ga360?: boolean }>(req);
      if ('name' in b) g.name = groupName(b.name);
      if ('ga360' in b) {
        if (typeof b.ga360 !== 'boolean') throw new HttpError(400, 'ga360 は true / false で指定してください');
        g.ga360 = b.ga360;
      }
      g.updatedAt = new Date().toISOString();
      await saveGroup(g);
      return send(res, 200, g);
    }
    if (m === 'DELETE') {
      await deleteGroup(g.id);
      return send(res, 200, { ok: true });
    }
  }
  /** 監査の設定をまとめて別のプロジェクトへ移す（groupId が空なら未分類へ） */
  if (p === '/api/projects/move' && m === 'POST') {
    const b = await body<{ ids?: string[]; groupId?: string | null }>(req);
    if (!Array.isArray(b.ids) || !b.ids.length) throw new HttpError(400, '移す設定を選んでください');
    const groupId = await checkGroupId(b.groupId);
    let moved = 0;
    for (const id of b.ids) {
      const pr = typeof id === 'string' ? await getProject(id).catch(() => null) : null;
      if (!pr) continue;
      if (groupId) pr.groupId = groupId; else delete pr.groupId;
      await saveProject(pr);
      moved++;
    }
    return send(res, 200, { moved });
  }
  /** 監査の設定をまとめて削除する（実行履歴・ホワイトリスト・ログイン状態も消える。順番待ちからも外す） */
  if (p === '/api/projects/delete' && m === 'POST') {
    const b = await body<{ ids?: string[] }>(req);
    if (!Array.isArray(b.ids) || !b.ids.length) throw new HttpError(400, '削除する設定を選んでください');
    if (live.size) throw new HttpError(409, '監査の実行中は削除できません');
    let removed = 0;
    for (const id of b.ids) {
      const pr = typeof id === 'string' ? await getProject(id).catch(() => null) : null;
      if (!pr) continue;
      for (let i = runQueue.length - 1; i >= 0; i--) if (runQueue[i].projectId === pr.id) runQueue.splice(i, 1);
      await stopCapture(pr.id);
      await deleteProject(pr.id);
      removed++;
    }
    return send(res, 200, { removed });
  }
  if (p === '/api/projects' && m === 'POST') {
    const b = await body<{ name?: string; config?: ProjectConfig; demo?: boolean; groupId?: string }>(req);
    const now = new Date().toISOString();
    const groupId = b.demo ? undefined : await checkGroupId(b.groupId);
    const pr: Project = b.demo ? await demoProject() : {
      id: newId(), name: (b.name ?? '').trim() || '名前なし', createdAt: now, updatedAt: now, whitelist: null,
      ...(groupId ? { groupId } : {}),
      config: mergeConfig(undefined, b.config ?? {}),
    };
    await saveProject(pr);
    return send(res, 201, publicProject(pr));
  }
  if ((mm = p.match(/^\/api\/projects\/([a-f0-9]+)$/))) {
    const pr = await getProject(mm[1]);
    if (!pr) throw new HttpError(404, '設定が見つかりません');
    if (m === 'GET') return send(res, 200, publicProject(pr));
    if (m === 'PUT') {
      const b = await body<{ name?: string; config: ProjectConfig; groupId?: string | null }>(req);
      pr.name = (b.name ?? pr.name).trim() || pr.name;
      if ('groupId' in b) { const g = await checkGroupId(b.groupId); if (g) pr.groupId = g; else delete pr.groupId; }
      pr.config = mergeConfig(pr.config, b.config ?? {});
      pr.updatedAt = new Date().toISOString();
      await saveProject(pr);
      return send(res, 200, { ...publicProject(pr), warnings: configRegexWarnings(pr.config) });
    }
    if (m === 'DELETE') {
      if ([...live.keys()].length) throw new HttpError(409, '監査の実行中は削除できません');
      await stopCapture(pr.id);
      await deleteProject(pr.id);
      return send(res, 200, { ok: true });
    }
  }
  if ((mm = p.match(/^\/api\/projects\/([a-f0-9]+)\/session(?:\/(start|save|cancel))?$/))) {
    const pr = await getProject(mm[1]);
    if (!pr) throw new HttpError(404, '設定が見つかりません');
    const action = mm[2];
    if (!action && m === 'GET') return send(res, 200, { session: sessionInfo(pr), capturing: captures.has(pr.id) });
    if (!action && m === 'DELETE') {
      delete pr.session;
      pr.updatedAt = new Date().toISOString();
      await saveProject(pr);
      return send(res, 200, { session: null, capturing: captures.has(pr.id) });
    }
    if (m === 'POST' && action === 'start') {
      try { await startCapture(pr); } catch (e: any) { throw e instanceof HttpError ? e : new HttpError(400, e.message); }
      return send(res, 200, { session: sessionInfo(pr), capturing: true });
    }
    if (m === 'POST' && action === 'save') {
      await saveCapture(pr);
      return send(res, 200, { session: sessionInfo(pr), capturing: false });
    }
    if (m === 'POST' && action === 'cancel') {
      await stopCapture(pr.id);
      return send(res, 200, { session: sessionInfo(pr), capturing: false });
    }
  }
  if ((mm = p.match(/^\/api\/projects\/([a-f0-9]+)\/whitelist$/))) {
    const pr = await getProject(mm[1]);
    if (!pr) throw new HttpError(404, '設定が見つかりません');
    if (m === 'GET') return send(res, 200, { enabled: !!pr.whitelist, allowUnlistedParams: !!pr.whitelist?.allowUnlistedParams, rows: whitelistToRows(pr.whitelist) });
    if (m === 'PUT') {
      const b = await body<{ enabled: boolean; allowUnlistedParams?: boolean; rows: WhitelistRow[] }>(req);
      try { pr.whitelist = b.enabled ? rowsToWhitelist(Array.isArray(b.rows) ? b.rows : [], !!b.allowUnlistedParams) : null; } catch (e: any) { throw new HttpError(400, e.message); }
      pr.updatedAt = new Date().toISOString();
      await saveProject(pr);
      const rows = whitelistToRows(pr.whitelist);
      return send(res, 200, { enabled: !!pr.whitelist, allowUnlistedParams: !!pr.whitelist?.allowUnlistedParams, rows, warnings: whitelistRegexWarnings(rows) });
    }
  }
  if (p === '/api/whitelist/csv-parse' && m === 'POST') {
    const b = await body<{ csv: string; base?: WhitelistRow[]; mode?: 'replace' | 'merge' }>(req);
    let rows: WhitelistRow[];
    try { rows = csvToRows(b.csv ?? ''); } catch (e: any) { throw new HttpError(400, e.message); }
    const merged = b.mode === 'merge' ? mergeRows(b.base ?? [], rows) : rows;
    return send(res, 200, { rows: merged, imported: rows.length, warnings: whitelistRegexWarnings(merged) });
  }
  if (p === '/api/whitelist/csv-export' && m === 'POST') {
    const b = await body<{ rows: WhitelistRow[] }>(req);
    return send(res, 200, rowsToCsv(b.rows ?? []), 'text/csv; charset=utf-8');
  }

  if ((mm = p.match(/^\/api\/projects\/([a-f0-9]+)\/preview$/)) && m === 'POST') {
    const pr = await getProject(mm[1]);
    if (!pr) throw new HttpError(404, '設定が見つかりません');
    const b = await body<{ config?: ProjectConfig }>(req);
    return send(res, 200, await previewTargets(pr, b.config));
  }
  if ((mm = p.match(/^\/api\/projects\/([a-f0-9]+)\/runs$/))) {
    const pr = await getProject(mm[1]);
    if (!pr) throw new HttpError(404, '設定が見つかりません');
    if (m === 'GET') return send(res, 200, (await listRuns(pr.id)).map(withLive));
    if (m === 'POST') {
      const b = await body<RunOpts>(req);
      try {
        const r = await startOrQueue(pr, b);
        return r.meta ? send(res, 201, r.meta) : send(res, 202, { queued: r.queued });
      } catch (e: any) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, e.message);
      }
    }
  }
  if ((mm = p.match(/^\/api\/runs\/([a-f0-9]+)$/))) {
    const meta = await getRunMeta(mm[1]);
    if (!meta) throw new HttpError(404, '実行履歴が見つかりません');
    if (m === 'GET') {
      let log: string[] | undefined;
      if (!live.has(meta.id)) log = (await readFile(path.join(runDir(meta.id), 'log.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
      return send(res, 200, { ...withLive(meta), ...(log ? { log } : {}) });
    }
    if (m === 'DELETE') {
      if (live.has(meta.id)) throw new HttpError(409, '実行中は削除できません。先に中止してください');
      await rm(runDir(meta.id), { recursive: true, force: true });
      return send(res, 200, { ok: true });
    }
  }
  if ((mm = p.match(/^\/api\/runs\/([a-f0-9]+)\/cancel$/)) && m === 'POST') {
    live.get(mm[1])?.ctrl.abort();
    return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/runs\/([a-f0-9]+)\/draft-rows$/)) && m === 'GET') {
    const draft = YAML.parse(await readRunFile(mm[1], 'whitelist.draft.yml').catch(() => { throw new HttpError(404, 'この実行には下書きがありません'); })) as Whitelist;
    return send(res, 200, { rows: whitelistToRows(draft) });
  }
  if ((mm = p.match(/^\/api\/runs\/([a-f0-9]+)\/diff$/)) && m === 'GET') {
    const meta = await getRunMeta(mm[1]);
    if (!meta || meta.status !== 'done') throw new HttpError(404, '完了した実行ではありません');
    // 比較相手は同じ端末での前回の実行
    const dev = meta.device ?? 'pc';
    const runs = (await listRuns(meta.projectId)).filter((r) => r.status === 'done' && (r.device ?? 'pc') === dev);
    const baseId = url.searchParams.get('base') ?? runs.find((r) => r.startedAt < meta.startedAt)?.id;
    if (!baseId) return send(res, 200, { diff: null, message: 'この設定・この端末での前回の実行がありません' });
    const [a, b] = await Promise.all([readRunFile(baseId, 'results.json'), readRunFile(meta.id, 'results.json')]);
    return send(res, 200, { baseId, diff: diffRuns(JSON.parse(a) as RunResultsFile, JSON.parse(b) as RunResultsFile) });
  }

  throw new HttpError(404, 'ページがありません');
}

function openBrowser(u: string) {
  if (process.env.GA_AUDIT_NO_OPEN) return;
  // Windows は explorer に URL を渡すと既定ブラウザで開く（cmd の start は & などの扱いが面倒）
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [u]]
    : process.platform === 'darwin' ? ['open', [u]] : ['xdg-open', [u]];
  try { spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).unref(); } catch { /* 開けなくても URL は表示している */ }
}

/** 起動処理（scripts/serve.mjs）の下で動いていて、終わったら起動し直してもらえるか */
const canRestart = () => process.env.GA_AUDIT_SUPERVISED === '1' && typeof process.send === 'function';

async function recoverStaleRuns() {
  for (const r of await listRuns()) {
    if (r.status === 'running') {
      r.status = 'error';
      r.error = '管理画面のサーバーが途中で終了したため中断されました';
      r.finishedAt = r.finishedAt ?? new Date().toISOString();
      await saveRunMeta(r);
    }
  }
  for (const c of await listCrawls()) {
    if (c.status === 'running') {
      c.status = 'error';
      c.error = '管理画面のサーバーが途中で終了したため中断されました';
      c.finishedAt = c.finishedAt ?? new Date().toISOString();
      await saveCrawlMeta(c);
    }
  }
}

async function main() {
  await loadToken();
  await recoverStaleRuns();
  const server = createServer((req, res) => {
    handle(req, res).catch((e: any) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) send(res, status, { error: String(e?.message ?? e) });
      else res.end();
    });
  });
  for (let i = 0; i < 10; i++) {
    port = BASE_PORT + i;
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', (e: any) => resolve(e.code === 'EADDRINUSE' ? false : (() => { throw e; })()));
      server.listen(port, HOST, () => resolve(true));
    });
    if (ok) break;
    if (i === 9) throw new Error(`ポート ${BASE_PORT}〜${port} がすべて使用中です`);
  }
  const u = `http://${HOST}:${port}/?token=${token}`;
  console.log(`\nGA Click Audit の管理画面: ${u}\n（このURLは他の人に教えないでください。終了するには Ctrl+C）\n`);
  console.log(`データの保存先: ${DATA_DIR}`);
  openBrowser(u);
}

main().catch((e) => { console.error(e); process.exit(1); });
