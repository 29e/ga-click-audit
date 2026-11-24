/**
 * 管理画面のデータ置き場（リポジトリ直下の data/、git管理外）。
 *   data/groups/<id>.json    … プロジェクト（監査の設定＝URLをまとめる単位。画面では「プロジェクト」）
 *   data/projects/<id>.json  … 監査の設定（1URL）・ホワイトリスト。歴史的な理由でコード上は Project と呼ぶ
 *   data/runs/<runId>/       … meta.json / results.json / index.html / whitelist.draft.yml
 *   data/crawls/<crawlId>/   … meta.json / result.json（サイトの巡回とURLパターン）
 * Basic認証のパスワードもここに平文で入るので、data/ は共有しないこと。
 */
import { mkdir, readFile, readdir, rm, writeFile, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditConfig, LoginConfig, StorageState, Whitelist } from './config.js';
import type { AuditSummary } from './audit.js';
import type { DeviceChoice } from './devices.js';
import type { CrawlOptions, CrawlResult } from './crawl.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.GA_AUDIT_DATA ? path.resolve(process.env.GA_AUDIT_DATA) : path.join(ROOT, 'data');
const PROJECTS = path.join(DATA_DIR, 'projects');
export const RUNS = path.join(DATA_DIR, 'runs');
const CRAWLS = path.join(DATA_DIR, 'crawls');
const GROUPS = path.join(DATA_DIR, 'groups');

export type ProjectConfig = Partial<Omit<AuditConfig, 'whitelist' | 'output' | 'storageState'>>;

/** 保存したログイン状態（Cookie・localStorage）。パスワード同様に扱う */
export interface SavedSession {
  storageState: StorageState;
  savedAt: string;
  /** 保存したときの端末（サイトによってはUAとセッションが結びつく） */
  device: string;
  /** 保存時に対象サイト以外として捨てた Cookie / localStorage の件数 */
  dropped?: { cookies: number; origins: number };
}

/** 監査の設定（1URL）。画面では「監査の設定」、まとめる側の Group が画面の「プロジェクト」 */
export interface Project {
  id: string;
  name: string;
  /** 属するプロジェクト（Group）。無ければ「未分類」 */
  groupId?: string;
  config: ProjectConfig;
  /** null = ホワイトリストを使わない（観測のみ） */
  whitelist: Whitelist | null;
  session?: SavedSession;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface RunMeta {
  id: string;
  projectId: string;
  projectName: string;
  url: string;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  error?: string;
  summary?: AuditSummary;
  browser?: string;
  usedWhitelist: boolean;
  /** 端末（古い履歴には無い＝pc） */
  device?: DeviceChoice;
}

export const newId = () => randomBytes(6).toString('hex');
const safeId = (id: string) => {
  if (!/^[a-f0-9-]{6,40}$/i.test(id)) throw new Error('不正なIDです');
  return id;
};

async function writeJson(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  // 設定・ログイン状態（Cookie）が入るので本人だけが読めるようにする（Windows では無視される）
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    await rename(tmp, file);
  } catch {
    // Windows でウイルス対策ソフト等がファイルを掴んでいると置き換えに失敗することがある
    await writeFile(file, JSON.stringify(data, null, 2), { mode: 0o600 });
    await rm(tmp, { force: true });
  }
}
async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; } catch { return null; }
}

export async function listProjects(): Promise<Project[]> {
  await mkdir(PROJECTS, { recursive: true, mode: 0o700 });
  const files = (await readdir(PROJECTS)).filter((f) => f.endsWith('.json'));
  const out = (await Promise.all(files.map((f) => readJson<Project>(path.join(PROJECTS, f))))).filter(Boolean) as Project[];
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export const getProject = (id: string) => readJson<Project>(path.join(PROJECTS, `${safeId(id)}.json`));
export async function saveProject(p: Project) { await writeJson(path.join(PROJECTS, `${safeId(p.id)}.json`), p); }
export async function deleteProject(id: string) {
  await rm(path.join(PROJECTS, `${safeId(id)}.json`), { force: true });
  for (const r of await listRuns(id)) await rm(runDir(r.id), { recursive: true, force: true });
}

// ---------------- プロジェクト（監査の設定＝URLのまとまり） ----------------

export interface Group {
  id: string;
  name: string;
  /** プロジェクトの GA4 プロパティが 360 か（パラメータ値 500 文字・1イベント100個などの上限になる）。中の監査の設定すべてに効く */
  ga360?: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function listGroups(): Promise<Group[]> {
  await mkdir(GROUPS, { recursive: true, mode: 0o700 });
  const files = (await readdir(GROUPS)).filter((f) => f.endsWith('.json'));
  const out = (await Promise.all(files.map((f) => readJson<Group>(path.join(GROUPS, f))))).filter(Boolean) as Group[];
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}
export const getGroup = (id: string) => readJson<Group>(path.join(GROUPS, `${safeId(id)}.json`));
export async function saveGroup(g: Group) { await writeJson(path.join(GROUPS, `${safeId(g.id)}.json`), g); }
/** プロジェクトを消す。中の監査の設定は消さずに「未分類」へ戻す */
export async function deleteGroup(id: string) {
  for (const p of await listProjects()) {
    if (p.groupId !== id) continue;
    delete p.groupId;
    await saveProject(p);
  }
  await rm(path.join(GROUPS, `${safeId(id)}.json`), { force: true });
}

export const runDir = (runId: string) => path.join(RUNS, safeId(runId));
export async function saveRunMeta(m: RunMeta) { await writeJson(path.join(runDir(m.id), 'meta.json'), m); }
export const getRunMeta = (runId: string) => readJson<RunMeta>(path.join(runDir(runId), 'meta.json'));
export async function listRuns(projectId?: string): Promise<RunMeta[]> {
  await mkdir(RUNS, { recursive: true, mode: 0o700 });
  const dirs = await readdir(RUNS);
  const metas = (await Promise.all(dirs.map((d) => readJson<RunMeta>(path.join(RUNS, d, 'meta.json'))))).filter(Boolean) as RunMeta[];
  return metas.filter((m) => !projectId || m.projectId === projectId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
export async function readRunFile(runId: string, name: 'results.json' | 'whitelist.draft.yml') {
  return readFile(path.join(runDir(runId), name), 'utf8');
}

// ---------------- サイトの巡回 ----------------

export interface CrawlMeta {
  id: string;
  /** 開始URL */
  url: string;
  /** 認証・ログイン状態・端末を引き継いだ設定 */
  projectId?: string;
  projectName?: string;
  /** 結果から作る監査の設定を入れるプロジェクト */
  groupId?: string;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  error?: string;
  options: CrawlOptions;
  device?: DeviceChoice;
  /** 巡回画面で入れたログインの設定（null = 空にした。undefined = 古い巡回・指定なし） */
  login?: LoginConfig | null;
  /** 使ったログイン状態: crawl = 巡回画面で保存 / project = 引き継いだ設定のもの */
  loginSource?: 'crawl' | 'project';
  summary?: { patterns: number; discovered: number; visited: number; stoppedBy: CrawlResult['stoppedBy'] };
}

export const crawlDir = (id: string) => path.join(CRAWLS, safeId(id));
export async function saveCrawlMeta(m: CrawlMeta) { await writeJson(path.join(crawlDir(m.id), 'meta.json'), m); }
export const getCrawlMeta = (id: string) => readJson<CrawlMeta>(path.join(crawlDir(id), 'meta.json'));
export async function saveCrawlResult(id: string, r: CrawlResult) { await writeJson(path.join(crawlDir(id), 'result.json'), r); }
export const getCrawlResult = (id: string) => readJson<CrawlResult>(path.join(crawlDir(id), 'result.json'));
export async function listCrawls(): Promise<CrawlMeta[]> {
  await mkdir(CRAWLS, { recursive: true, mode: 0o700 });
  const dirs = await readdir(CRAWLS);
  const metas = (await Promise.all(dirs.map((d) => readJson<CrawlMeta>(path.join(CRAWLS, d, 'meta.json'))))).filter(Boolean) as CrawlMeta[];
  return metas.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
/** 巡回に使ったログイン状態（Cookie 等）。meta.json と分け、画面には返さない */
export async function saveCrawlSession(id: string, s: SavedSession) { await writeJson(path.join(crawlDir(id), 'session.json'), s); }
export const getCrawlSession = (id: string) => readJson<SavedSession>(path.join(crawlDir(id), 'session.json'));
export async function deleteCrawl(id: string) { await rm(crawlDir(id), { recursive: true, force: true }); }
