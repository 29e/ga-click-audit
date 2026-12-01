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
    /** true（既定）: 同じオリジンの iframe の中のリンク・ボタンも対象にする（広告など別オリジンの iframe は対象外） */
    iframes: boolean;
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
  /**
   * クリックからこの時間(ms)以上後の dataLayer の push（カルーセルの自動切り替え・タイマー等）をきっかけに送られ、
   * 通常モードでは見られなかったイベントは、クリック由来とみなさず判定から外す。0で無効
   */
  clickWindowMs: number;
  /** 通常モード（実際のユーザーと同じ条件）でのクリック回数。遷移時の欠損はたまにしか起きないので複数回推奨 */
  normalRuns: number;
  /** 並列に動かすブラウザコンテキスト数 */
  concurrency: number;
  /** true: GA4への送信を捕まえた後に止める（本番データを汚さない） */
  blockSend: boolean;
  /** 判定対象から外すイベント名（自動収集イベント等） */
  ignoreEvents: string[];
  /**
   * true: ページを開いたときに送られたイベント（page_view など）も、ホワイトリストと GA4 の上限で判定する。
   * page_view は ignoreEvents に入っていても判定する（クリックの判定では外したまま）
   */
  checkPageLoad: boolean;
  /**
   * true: 対象のプロパティが GA4 360。パラメータ値 500 文字・1イベント100個・ユーザープロパティ100個
   * （標準は 100 文字・25個・25個）として判定する。
   * 送信の中身からは 360 かどうか分からないので、ここで指定する
   */
  ga360: boolean;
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
  /**
   * シナリオ: 開閉メニュー・モーダル・スクロールで出る要素など、ページを開いただけでは押せない要素を
   * 「手順を行ってから押す」ための設定。ページを開いた直後の要素（初期表示）は、シナリオがなくても常に対象になる
   */
  scenarios?: Scenario[];
  /** 管理画面で、実行の前にクリックする要素の一覧を見せて確認する（ログイン状態を使うとき推奨）。CLIには関係しない */
  confirmBeforeRun?: boolean;
}

export type ScenarioStepType = 'click' | 'hover' | 'fill' | 'press' | 'scroll' | 'wait' | 'waitFor';

export interface ScenarioStep {
  type: ScenarioStepType;
  /** click / hover / fill / waitFor で押す・入力する要素（CSSセレクタ）。scroll は省略するとページの一番下まで */
  selector?: string;
  /** fill: 入力する文字 / press: キー名（Enter, Escape, Tab, ArrowDown など） */
  value?: string;
  /** wait: 待つ時間(ms)。最大10000 */
  ms?: number;
}

export interface Scenario {
  /** 画面とレポートに出す名前（例: ハンバーガーメニューを開く） */
  name: string;
  /** ページを開いたあとに順に行う手順 */
  steps: ScenarioStep[];
  /**
   * クリック対象を探す範囲（CSSセレクタ。例: .modal）。指定すると、その中の要素を（初期表示にあるものも含めて）すべて対象にする。
   * 省略すると、手順のあとで新しく押せるようになった要素だけを対象にする
   */
  scope?: string;
}

export const SCENARIO_LIMITS = { scenarios: 20, steps: 30, name: 60, selector: 500, value: 500, waitMs: 10_000 } as const;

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
  targets: { selector: 'a, button, [role=button], input[type=submit], input[type=button]', exclude: [], max: 100, iframes: true },
  collect: { pathPatterns: ['/g/collect$', '/mp/collect$'] },
  dataLayerName: 'dataLayer',
  settleMs: 500,
  waitAfterClickMs: 1500,
  flushWaitMs: 1000,
  clickWindowMs: 500,
  normalRuns: 1,
  concurrency: 4,
  blockSend: true,
  ignoreEvents: ['page_view', 'user_engagement', 'session_start', 'first_visit', 'scroll'],
  checkPageLoad: false,
  ga360: false,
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

const STEP_TYPES: ScenarioStepType[] = ['click', 'hover', 'fill', 'press', 'scroll', 'wait', 'waitFor'];
const NEEDS_SELECTOR: ScenarioStepType[] = ['click', 'hover', 'fill', 'waitFor'];
const STEP_LABEL: Record<ScenarioStepType, string> = { click: 'クリック', hover: 'マウスを乗せる', fill: '文字を入力', press: 'キーを押す', scroll: 'スクロール', wait: '待つ', waitFor: '表示されるまで待つ' };
export const stepLabel = (t: ScenarioStepType) => STEP_LABEL[t] ?? t;

/** シナリオを検証して整える（空の名前・手順が空のシナリオは捨てる）。不正なら、どのシナリオのどの手順かを示して例外にする */
export function normalizeScenarios(raw: unknown): Scenario[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error('シナリオの形が正しくありません');
  const L = SCENARIO_LIMITS;
  if (raw.length > L.scenarios) throw new Error(`シナリオは ${L.scenarios} 件までです`);
  const out: Scenario[] = [];
  raw.forEach((sc, i) => {
    const at = `シナリオ${i + 1}`;
    if (!sc || typeof sc !== 'object') throw new Error(`${at}: 形が正しくありません`);
    const name = String((sc as Scenario).name ?? '').trim();
    const stepsRaw = (sc as Scenario).steps;
    if (!name && (!Array.isArray(stepsRaw) || stepsRaw.length === 0)) return; // 空の行
    if (!name) throw new Error(`${at}: 名前を入れてください`);
    if (name.length > L.name) throw new Error(`${at}: 名前は ${L.name} 文字までです`);
    if (!Array.isArray(stepsRaw)) throw new Error(`${at}「${name}」: 手順がありません`);
    if (stepsRaw.length > L.steps) throw new Error(`${at}「${name}」: 手順は ${L.steps} 件までです`);
    const steps = stepsRaw.map((st: ScenarioStep, j: number) => {
      const where = `${at}「${name}」の手順${j + 1}`;
      if (!st || typeof st !== 'object' || !STEP_TYPES.includes(st.type)) throw new Error(`${where}: 種類が正しくありません`);
      const step: ScenarioStep = { type: st.type };
      const selector = typeof st.selector === 'string' ? st.selector.trim() : '';
      if (selector.length > L.selector) throw new Error(`${where}: セレクタが長すぎます（${L.selector}文字まで）`);
      if (NEEDS_SELECTOR.includes(st.type) && !selector) throw new Error(`${where}（${stepLabel(st.type)}）: 要素のセレクタを入れてください`);
      if (selector) step.selector = selector;
      if (st.type === 'fill') {
        const value = String(st.value ?? '');
        if (value.length > L.value) throw new Error(`${where}: 入力する文字が長すぎます（${L.value}文字まで）`);
        step.value = value;
      }
      if (st.type === 'press') {
        const key = String(st.value ?? '').trim();
        if (!/^[A-Za-z0-9+]{1,30}$/.test(key)) throw new Error(`${where}: キー名を入れてください（例: Enter, Escape, Tab, ArrowDown）`);
        step.value = key;
      }
      if (st.type === 'wait') {
        const ms = Number(st.ms);
        if (!Number.isFinite(ms) || ms < 0 || ms > L.waitMs) throw new Error(`${where}: 待つ時間は 0〜${L.waitMs}ms で入れてください`);
        step.ms = Math.round(ms);
      }
      return step;
    });
    if (!steps.length) throw new Error(`${at}「${name}」: 手順を1つ以上入れてください`);
    const scope = typeof (sc as Scenario).scope === 'string' ? (sc as Scenario).scope!.trim() : '';
    if (scope.length > L.selector) throw new Error(`${at}「${name}」: 範囲のセレクタが長すぎます`);
    out.push({ name, steps, ...(scope ? { scope } : {}) });
  });
  return out.length ? out : undefined;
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
  config.scenarios = normalizeScenarios(config.scenarios);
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
