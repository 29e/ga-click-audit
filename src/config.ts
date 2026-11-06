import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { BrowserContextOptions } from 'playwright';
import { isDevice, type DeviceChoice } from './devices.js';

export interface AuditConfig {
  /** 監査するページのURL */
  url: string;
  /** ホワイトリストYAMLのパス（設定ファイルからの相対パス）。省略すると観測のみ（判定なし）で、ホワイトリストの下書きを出力する */
  whitelist?: string;
  /** レポートの出力先ディレクトリ（設定ファイルからの相対パス） */
  output: string;
  targets: {
    /** クリック対象として拾う要素のCSSセレクタ */
    selector: string;
    /** 対象から外す要素のCSSセレクタ */
    exclude: string[];
    /** 拾う要素数の上限 */
    max: number;
  };
  collect: {
    /** GA4送信とみなすURLパス（正規表現）。サーバーサイドGTMの自社ドメインも拾えるようにパスで判定する */
    pathPatterns: string[];
  };
  network: {
    /** 指定するとこれ以外のホストへの通信を遮断する（広告を読み込まない等）。サブドメインも含む。GA4送信は常に捕捉する */
    allowHosts?: string[];
    /**
     * true: 記録中（クリック後）に GET/HEAD 以外のリクエスト（fetch/XHR の POST 等）を通す。
     * 既定は false で、GA4送信以外の POST/PUT/DELETE 等は遮断する（ログイン状態のまま退会・削除・購入などが実行されるのを防ぐ）
     */
    allowUnsafeRequests?: boolean;
  };
  /** true: 通常モードでのクリック後の遷移を空ページに差し替える（実際の遷移先・広告主サイトへ行かない） */
  stubNavigation: boolean;
  /** GTMが使うdataLayerの変数名 */
  dataLayerName: string;
  /** ページ読み込み後、クリックまで待つ時間(ms)。GTMの読み込み待ち */
  settleMs: number;
  /** クリック後に送信を待つ時間(ms) */
  waitAfterClickMs: number;
  /** 待ち時間の後、ページが隠れた合図を出して送信を吐き出させ、さらに待つ時間(ms)。0で無効 */
  flushWaitMs: number;
  /** 通常モード（実際のユーザーと同じ条件）でのクリック回数。遷移時の欠損はたまにしか起きないので複数回推奨 */
  normalRuns: number;
  /** 並列に動かすブラウザコンテキスト数 */
  concurrency: number;
  /** true: GA4への送信を捕まえた後に止める（本番データを汚さない） */
  blockSend: boolean;
  /** 判定対象から外すイベント名（自動収集イベント等） */
  ignoreEvents: string[];
  viewport: { width: number; height: number };
  locale: string;
  headless: boolean;
  auth?: { basic?: BasicAuth };
  /** 端末: pc / iphone / android（UA・画面サイズ・タッチを切り替える） */
  device: DeviceChoice;
  /** UAを直接指定したいとき（アプリ内Webview等）。端末のUAを上書きする */
  userAgent?: string;
  login?: LoginConfig;
  /** true: ログアウト・サインアウトらしい要素はクリックしない（セッションを壊さない） */
  excludeLogout: boolean;
  /** true（既定）: 退会・解約・削除・購入・注文確定などらしい要素はクリックしない（本番データを壊さない） */
  excludeDangerous: boolean;
  /** 実行時だけ渡すログイン状態（Cookie・localStorage）。設定ファイルには保存しない */
  storageState?: StorageState;
  /**
   * 使うブラウザ。auto: Playwright同梱のChromium → インストール済みChrome → Edge の順に試す
   * （npm の install スクリプトが止められて Chromium を落とせていない環境でも動くように）
   */
  browser: BrowserChoice;
}

export type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

export interface LoginConfig {
  /** ログイン状態を保存するときに最初に開くページ。省略時は対象URL */
  url?: string;
  /** ログイン中にだけ表示される要素（CSSセレクタ）。無ければ「ログインが切れている」として止める */
  checkSelector?: string;
  /** ログイン画面のURLに含まれる文字（正規表現）。対象URLを開いてここに飛ばされたらログイン切れ */
  loginUrlPattern?: string;
}

export type BrowserChoice = 'auto' | 'chromium' | 'chrome' | 'msedge';

export interface BasicAuth {
  username: string;
  password: string;
  /** 認証情報を送る先のオリジン。省略時は対象URLのオリジンだけに送る（他ホストに漏らさない） */
  origin?: string;
}

export interface WhitelistEventSpec {
  required?: string[];
  optional?: string[];
  /** パラメータ値の制約: 候補リスト or { pattern: 正規表現 } */
  values?: Record<string, string[] | { pattern: string }>;
}

export interface Whitelist {
  events: Record<string, WhitelistEventSpec>;
  /** 全イベントで許可するパラメータ */
  globalParams?: string[];
  /** true にすると未登録パラメータをNGにしない */
  allowUnlistedParams?: boolean;
}

const DEFAULTS: Omit<AuditConfig, 'url' | 'whitelist'> = {
  network: {},
  stubNavigation: true,
  output: './report',
  targets: { selector: 'a, button, [role=button], input[type=submit], input[type=button]', exclude: [], max: 100 },
  collect: { pathPatterns: ['/g/collect$', '/mp/collect$'] },
  dataLayerName: 'dataLayer',
  settleMs: 500,
  waitAfterClickMs: 1500,
  flushWaitMs: 1000,
  normalRuns: 1,
  concurrency: 4,
  blockSend: true,
  ignoreEvents: ['page_view', 'user_engagement', 'session_start', 'first_visit', 'scroll'],
  viewport: { width: 1280, height: 800 },
  locale: 'ja-JP',
  headless: true,
  browser: 'auto',
  device: 'pc',
  excludeLogout: true,
  excludeDangerous: true,
};

export interface LoadedConfig {
  config: AuditConfig;
  whitelist: Whitelist | null;
  outputDir: string;
}

/** 既定値を埋めて検証する（CLIのYAMLと管理画面の保存データの両方から使う） */
export function resolveConfig(raw: Partial<AuditConfig>): AuditConfig {
  if (!raw.url) throw new Error('URL がありません');
  let u: URL;
  try { u = new URL(raw.url); } catch { throw new Error(`URL の形式が正しくありません: ${raw.url}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('URL は http:// か https:// で始めてください');
  const config: AuditConfig = {
    ...DEFAULTS,
    ...raw,
    targets: { ...DEFAULTS.targets, ...(raw.targets ?? {}) },
    collect: { ...DEFAULTS.collect, ...(raw.collect ?? {}) },
    network: { ...DEFAULTS.network, ...(raw.network ?? {}) },
    viewport: { ...DEFAULTS.viewport, ...(raw.viewport ?? {}) },
  } as AuditConfig;
  if (!isDevice(config.device)) throw new Error(`端末は pc / iphone / android のどれかにしてください: ${config.device}`);
  if (config.network.allowHosts && config.network.allowHosts.length === 0) config.network.allowHosts = undefined;
  const basic = config.auth?.basic;
  if (basic && !basic.username) config.auth = undefined;
  return config;
}

/** 文字列中の ${ENV_NAME} を環境変数で置き換える（パスワードを設定ファイルに書かないため） */
export function expandEnv(v: string): string {
  return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    const val = process.env[name];
    if (val === undefined) throw new Error(`環境変数 ${name} が設定されていません`);
    return val;
  });
}

export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  const abs = path.resolve(configPath);
  const raw = (YAML.parse(await readFile(abs, 'utf8')) ?? {}) as Partial<AuditConfig>;
  const basic = raw.auth?.basic;
  if (basic) {
    basic.username = expandEnv(String(basic.username ?? ''));
    basic.password = expandEnv(String(basic.password ?? ''));
  }
  const config = resolveConfig(raw);
  const base = path.dirname(abs);
  let whitelist: Whitelist | null = null;
  if (config.whitelist) {
    whitelist = (YAML.parse(await readFile(path.resolve(base, config.whitelist), 'utf8')) ?? {}) as Whitelist;
    if (!whitelist.events) throw new Error(`${config.whitelist}: events がありません`);
  }
  return { config, whitelist, outputDir: path.resolve(base, config.output) };
}
