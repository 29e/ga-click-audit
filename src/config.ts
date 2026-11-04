import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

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
};

export interface LoadedConfig {
  config: AuditConfig;
  whitelist: Whitelist | null;
  outputDir: string;
}

export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  const abs = path.resolve(configPath);
  const raw = (YAML.parse(await readFile(abs, 'utf8')) ?? {}) as Partial<AuditConfig>;
  if (!raw.url) throw new Error(`${configPath}: url がありません`);
  const config: AuditConfig = {
    ...DEFAULTS,
    ...raw,
    targets: { ...DEFAULTS.targets, ...(raw.targets ?? {}) },
    collect: { ...DEFAULTS.collect, ...(raw.collect ?? {}) },
    network: { ...DEFAULTS.network, ...(raw.network ?? {}) },
    viewport: { ...DEFAULTS.viewport, ...(raw.viewport ?? {}) },
  } as AuditConfig;
  const base = path.dirname(abs);
  let whitelist: Whitelist | null = null;
  if (config.whitelist) {
    whitelist = (YAML.parse(await readFile(path.resolve(base, config.whitelist), 'utf8')) ?? {}) as Whitelist;
    if (!whitelist.events) throw new Error(`${config.whitelist}: events がありません`);
  }
  return { config, whitelist, outputDir: path.resolve(base, config.output) };
}
