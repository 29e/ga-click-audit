/**
 * 監査結果を Excel（.xlsx）に書き出す。Google スプレッドシートにアップロードしてもそのまま開ける。
 *   Claudeへの指示 / 概要 / 要素一覧 / パラメータ明細 / 問題一覧 / 実行明細 / dataLayer / ホワイトリスト
 * 先頭の「Claudeへの指示」と後ろの3シートは、このファイルを Claude（AI）に渡して分析させるためのもの。
 */
import ExcelJS from 'exceljs';
import type { AuditConfig, Whitelist } from './config.js';
import { claudeGuideRows } from './claude-guide.js';
import { sentBeforePress, unusableRun, type Issue, type PageLoadResult, type ParamRole, type Status, type TargetResult } from './judge.js';
import type { ObservedEvent, RunResult } from './runner.js';
import { whitelistToRows } from './whitelist-rows.js';
import { mergeSkipped, type SkippedLike } from './skipped.js';

export interface XlsxInput {
  url: string;
  startedAt: string;
  durationMs?: number;
  /** 設定の名前（管理画面から書き出すとき） */
  name?: string;
  device?: string;
  observeOnly?: boolean;
  summary?: { ng: number; warn: number; ok: number; targets: number };
  /** シナリオごとの結果（失敗したものは error） */
  scenarios?: { name: string; targets: number; error?: string; skipped?: SkippedLike[] }[];
  skipped?: { reason: string; tag: string; text: string; href?: string }[];
  results: TargetResult[];
  /** ページを開いたときの送信の判定（チェックしたときだけ） */
  pageLoad?: PageLoadResult | null;
  /** 判定の前提になった実行設定（古い実行には無い） */
  settings?: AuditSettings;
  /** 照合に使ったホワイトリスト（観測のみ・古い実行には無い） */
  whitelist?: Whitelist | null;
}

/** results.json に残す実行設定。パスワード・Cookie などは含めない */
export interface AuditSettings {
  normalRuns: number;
  waitAfterClickMs: number;
  flushWaitMs: number;
  clickWindowMs: number;
  settleMs: number;
  stubNavigation: boolean;
  blockSend: boolean;
  ignoreEvents: string[];
  /** ページを開いたときの送信もチェックしたか（古い実行には無い） */
  checkPageLoad?: boolean;
  /** GA4 360 として判定したか（古い実行には無い＝標準） */
  ga360?: boolean;
  targetSelector: string;
  targetExclude: string[];
  targetMax: number;
  /** 同じサイトの iframe の中も対象にしたか（古い実行には無い） */
  targetIframes?: boolean;
  allowHosts?: string[];
  allowUnsafeRequests: boolean;
  excludeDangerous: boolean;
  excludeLogout: boolean;
  viewport: { width: number; height: number };
  userAgent?: string;
  usedLogin: boolean;
  usedBasicAuth: boolean;
}

export function pickSettings(c: AuditConfig): AuditSettings {
  return {
    normalRuns: c.normalRuns, waitAfterClickMs: c.waitAfterClickMs, flushWaitMs: c.flushWaitMs, clickWindowMs: c.clickWindowMs, settleMs: c.settleMs,
    stubNavigation: c.stubNavigation, blockSend: c.blockSend, ignoreEvents: c.ignoreEvents, checkPageLoad: !!c.checkPageLoad, ga360: !!c.ga360,
    targetSelector: c.targets.selector, targetExclude: c.targets.exclude, targetMax: c.targets.max, targetIframes: c.targets.iframes,
    allowHosts: c.network.allowHosts, allowUnsafeRequests: !!c.network.allowUnsafeRequests,
    excludeDangerous: c.excludeDangerous, excludeLogout: c.excludeLogout, viewport: c.viewport, userAgent: c.userAgent,
    usedLogin: !!c.storageState, usedBasicAuth: !!c.auth?.basic,
  };
}

export interface XlsxOptions {
  /** 要素ごとの切り抜き画像（JPEG）。渡すと要素一覧に貼り込む */
  crops?: Map<number, Buffer>;
}

const STATUS_LABEL: Record<Status, string> = { ng: 'NG', warn: '要確認', ok: 'OK' };
const LEVEL_LABEL: Record<Issue['level'], string> = { ng: 'NG', warn: '要確認', info: '参考' };
const ISSUE_LABEL: Record<Issue['code'], string> = {
  lost_on_navigation: '遷移で欠損',
  not_on_network: '通信が出ていない',
  unknown_event: '未登録のイベント',
  missing_required: '必須パラメータ欠け',
  unlisted_param: '登録外のパラメータ',
  invalid_value: '値が許可されていない',
  over_limit: 'GA4の上限超え',
  duplicate: '重複送信',
  no_hit_gtm_click: '送信なし（gtm.clickあり）',
  no_hit: '送信なし（gtm.clickもなし）',
  click_error: 'クリックできなかった',
  click_missed: 'クリックが別の要素に当たった',
  target_changed: '要素が入れ替わっていた',
};
const MODE_LABEL: Record<RunResult['mode'], string> = { normal: '通常', hold: '遷移停止' };
const ROLE_LABEL: Record<ParamRole, string> = { required: '必須', optional: '任意', global: '共通', unlisted: '登録外', observed: '観測' };
const DEVICE_LABEL: Record<string, string> = { pc: 'PC', iphone: 'iPhone', android: 'Android' };

// 状態の色（文字は黒のまま、背景だけ薄く塗る）
const FILL: Record<string, string> = { NG: 'FFFCE4E4', 要確認: 'FFFFF3D6', OK: 'FFE3F4E3', 参考: 'FFEDEFF3' };
const HEADER_FILL = 'FF1F2937';
const MAX_CELL = 32000; // Excel のセル上限（32767文字）より手前で切る

const clip = (v: unknown): string | number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number') return v;
  const s = String(v);
  return s.length > MAX_CELL ? `${s.slice(0, MAX_CELL)}…（以下省略）` : s;
};

function sheet(wb: ExcelJS.Workbook, name: string, columns: { header: string; key: string; width: number; wrap?: boolean }[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width, style: { alignment: { vertical: 'top', wrapText: !!c.wrap } } }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
  head.alignment = { vertical: 'middle' };
  head.height = 20;
  return ws;
}

function paintStatus(cell: ExcelJS.Cell) {
  const argb = FILL[String(cell.value)];
  if (argb) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
  cell.font = { bold: true };
  cell.alignment = { vertical: 'top', horizontal: 'center' };
}

function finish(ws: ExcelJS.Worksheet) {
  if (ws.rowCount > 1) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
}

/** JPEG の幅・高さを読む（画像を縦横比どおりに貼るため） */
export function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    // SOF0〜SOF15（DHT=C4・JPG=C8・DAC=CC を除く）に寸法が入っている
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

export async function buildXlsx(input: XlsxInput, opts: XlsxOptions = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'ga-click-audit';
  wb.created = new Date(input.startedAt);
  const results = [...input.results].sort((a, b) => a.target.index - b.target.index);
  const pageLoad = input.pageLoad ?? null;
  const count = (s: Status) => [...results, ...(pageLoad ? [pageLoad] : [])].filter((r) => r.status === s).length;
  const summary = input.summary ?? { ng: count('ng'), warn: count('warn'), ok: count('ok'), targets: results.length };
  const blockedTotal = results.reduce((a, r) => a + r.runs.reduce((b, x) => b + (x.blockedCount ?? 0), 0), 0);

  // 先頭に Claude への指示（ファイルを渡したときに最初に読まれるように）。中身は最後に書く
  const guide = wb.addWorksheet('Claudeへの指示');

  // ---- 概要 ----
  const ov = wb.addWorksheet('概要');
  ov.columns = [{ key: 'k', width: 22 }, { key: 'v', width: 80, style: { alignment: { horizontal: 'left' } } }];
  const kv: [string, string | number][] = [
    ['設定', input.name ?? ''],
    ['URL', input.url],
    ['端末', DEVICE_LABEL[input.device ?? 'pc'] ?? input.device ?? ''],
    ['実行日時', new Date(input.startedAt).toLocaleString('ja-JP')],
    ['所要時間', input.durationMs ? `${Math.round(input.durationMs / 1000)}秒` : ''],
    ['照合', input.observeOnly ? 'ホワイトリスト未指定（観測のみ）' : 'ホワイトリストで照合'],
    ['要素数', summary.targets],
    ...(pageLoad ? [['ページを開いたとき', `${STATUS_LABEL[pageLoad.status]}（${[...new Set(pageLoad.checks.map((c) => c.event.name))].join(', ') || '送信なし'}）`] as [string, string]] : []),
    ['NG', summary.ng],
    ['要確認', summary.warn],
    ['OK', summary.ok],
    ['遮断した通信（GET以外）', blockedTotal],
  ];
  const st = input.settings;
  const yn = (b: boolean) => (b ? 'はい' : 'いいえ');
  const settingRows: [string, string | number][] = st ? [
    ['通常モードの回数', st.normalRuns],
    ['クリック後の待ち時間', `${st.waitAfterClickMs}ms（さらに送信を吐き出させて ${st.flushWaitMs}ms）`],
    ['クリック後の受付時間', st.clickWindowMs ? `${st.clickWindowMs}ms（これより後の dataLayer.push で送られたイベントは判定外）` : '0（無効）'],
    ['読み込み後の待ち時間', `${st.settleMs}ms`],
    ['除外するイベント', st.ignoreEvents.join(', ')],
    ['ページを開いたときの送信', st.checkPageLoad ? 'チェックする（page_view は除外するイベントに入っていても判定）' : 'チェックしない'],
    ['GA4のプロパティ', st.ga360 ? 'GA4 360（パラメータ値500文字・1イベント100個・ユーザープロパティ100個まで）' : '標準（パラメータ値100文字・1イベント25個・ユーザープロパティ25個まで）'],
    ['遷移先を空ページにする', yn(st.stubNavigation)],
    ['GA4への送信を止める', yn(st.blockSend)],
    ['クリック対象', st.targetSelector],
    ['対象から除外', st.targetExclude.join(', ')],
    ['対象の上限', st.targetMax],
    ['同じサイトの iframe の中も対象', st.targetIframes === undefined ? '（記録なし）' : yn(st.targetIframes)],
    ['通信を許可するホスト', st.allowHosts?.join(', ') || '（制限なし）'],
    ['GET以外の通信を通す', yn(st.allowUnsafeRequests)],
    ['危険そうな要素を押さない', yn(st.excludeDangerous)],
    ['ログアウトを押さない', yn(st.excludeLogout)],
    ['画面サイズ', `${st.viewport.width}×${st.viewport.height}`],
    ['ログイン状態', st.usedLogin ? '保存したログイン状態で実行' : 'ログインなし'],
    ['Basic認証', yn(st.usedBasicAuth)],
    ...(st.userAgent ? [['UA', st.userAgent] as [string, string]] : []),
    ['登録外パラメータを許可', input.whitelist ? yn(!!input.whitelist.allowUnlistedParams) : ''],
  ] : [];
  ov.addRow(['GAクリック監査の結果']).font = { bold: true, size: 14 };
  ov.addRow([]);
  for (const [k, v] of kv) {
    const row = ov.addRow([k, v]);
    row.getCell(1).font = { bold: true };
    if (FILL[k]) row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[k] } };
  }
  if (settingRows.length) {
    ov.addRow([]);
    ov.addRow(['実行設定（判定の前提）']).font = { bold: true };
    for (const [k, v] of settingRows) ov.addRow([k, clip(v)]).getCell(1).font = { bold: true };
  }
  if (input.scenarios?.length) {
    ov.addRow([]);
    ov.addRow(['シナリオ']).font = { bold: true };
    for (const sc of input.scenarios) ov.addRow([sc.name, sc.error ? `手順が失敗: ${sc.error}` : `クリック対象 ${sc.targets} 件`]);
  }
  const skippedAll = mergeSkipped(input.skipped, input.scenarios);
  if (skippedAll.length) {
    ov.addRow([]);
    ov.addRow([`クリックしなかった要素（${skippedAll.length}件）`]).font = { bold: true };
    for (const x of skippedAll) ov.addRow([x.text || `<${x.tag}>`, `${x.reason}${x.href ? `（${x.href}）` : ''}`]);
  }
  ov.addRow([]);
  ov.addRow(['シートの見方']).font = { bold: true };
  for (const line of [
    ['Claudeへの指示', 'このファイルを Claude（AI）に渡して分析させるときの指示と、各シート・用語の説明'],
    ['要素一覧', 'クリックした要素1つにつき1行。判定・送られたイベント・問題点'],
    ['パラメータ明細', 'イベントのパラメータ1つにつき1行。ピボットテーブルで「イベント×パラメータ」を集計できます（番号が空の行は、ページを開いたときの送信）'],
    ['問題一覧', '指摘1件につき1行。重大度・種類で絞り込めます（番号が空の行は、ページを開いたときの送信）'],
    ['実行明細', 'クリック1回で観測したイベント1件につき1行（判定外も含む）'],
    ['dataLayer', 'クリック1回の間の dataLayer.push 1件につき1行'],
    ['ホワイトリスト', '照合に使った計測仕様と、それぞれを観測した要素の数'],
  ]) ov.addRow(line);

  // ---- 要素一覧 ----
  const withImages = !!opts.crops && opts.crops.size > 0;
  const el = sheet(wb, '要素一覧', [
    { header: '番号', key: 'index', width: 6 },
    { header: '判定', key: 'status', width: 9 },
    { header: 'シナリオ', key: 'scenario', width: 18, wrap: true },
    { header: '要素の文字', key: 'text', width: 30, wrap: true },
    { header: '種類', key: 'tag', width: 8 },
    { header: 'リンク先', key: 'href', width: 34, wrap: true },
    { header: '遷移', key: 'nav', width: 34, wrap: true },
    { header: '送られたイベント', key: 'events', width: 26, wrap: true },
    { header: '問題の数', key: 'issueCount', width: 9 },
    { header: '問題点', key: 'issues', width: 50, wrap: true },
    { header: 'gtm.click', key: 'gtm', width: 10 },
    { header: '判定外のイベント', key: 'other', width: 24, wrap: true },
    { header: '遮断した通信', key: 'blocked', width: 12 },
    { header: 'セレクタ', key: 'selector', width: 40, wrap: true },
    { header: 'リンクのtarget', key: 'linkTarget', width: 10 },
    { header: '位置X', key: 'x', width: 7 },
    { header: '位置Y', key: 'y', width: 7 },
    { header: '幅', key: 'w', width: 6 },
    { header: '高さ', key: 'h', width: 6 },
    { header: '画面外', key: 'offscreen', width: 7 },
    ...(withImages ? [{ header: 'キャプチャ', key: 'image', width: 46 }] : []),
  ]);
  const IMG_W = 320; // 貼る画像の幅（px）
  for (const r of results) {
    const t = r.target;
    const row = el.addRow({
      index: t.index,
      status: STATUS_LABEL[r.status],
      scenario: t.scenario ?? '初期表示',
      text: clip(t.text || `<${t.tag}>`),
      tag: t.tag,
      href: clip(t.href),
      nav: clip(r.navigations.join('\n')),
      events: clip([...new Set(r.checks.map((c) => c.event.name))].join('\n')),
      issueCount: r.issues.length,
      issues: clip(r.issues.map((i) => `[${LEVEL_LABEL[i.level]}] ${i.message}`).join('\n')),
      gtm: r.gtmClick ? 'あり' : 'なし',
      other: clip([...new Set(r.otherEvents.map((e) => `${e.name}${e.lateTrigger ? '（クリック後の別のきっかけ）' : e.beforePress ? '（押す前）' : e.onOrigin ? '' : '（他）'}`))].join('\n')),
      blocked: r.runs.reduce((a, x) => a + (x.blockedCount ?? 0), 0) || undefined,
      selector: clip(t.selector),
      linkTarget: t.linkTarget,
      x: t.box ? Math.round(t.box.x) : undefined,
      y: t.box ? Math.round(t.box.y) : undefined,
      w: t.box ? Math.round(t.box.width) : undefined,
      h: t.box ? Math.round(t.box.height) : undefined,
      offscreen: t.offscreen ? 'はい' : undefined,
    });
    paintStatus(row.getCell('status'));
    const crop = opts.crops?.get(t.index);
    if (crop) {
      const size = jpegSize(crop) ?? { width: IMG_W, height: Math.round(IMG_W * 0.6) };
      const h = Math.round((size.height / size.width) * IMG_W);
      const id = wb.addImage({ buffer: crop as any, extension: 'jpeg' });
      el.addImage(id, { tl: { col: el.columnCount - 1 + 0.05, row: row.number - 1 + 0.05 }, ext: { width: IMG_W, height: h }, editAs: 'oneCell' });
      row.height = Math.max(row.height ?? 15, h * 0.75 + 6); // 行の高さはポイント（px×0.75）
    }
  }
  finish(el);

  // ---- パラメータ明細 ----
  const pm = sheet(wb, 'パラメータ明細', [
    { header: '番号', key: 'index', width: 6 },
    { header: '要素の文字', key: 'text', width: 28, wrap: true },
    { header: '要素の判定', key: 'status', width: 10 },
    { header: 'イベント名', key: 'event', width: 24 },
    { header: '登録済みイベント', key: 'known', width: 14 },
    { header: 'パラメータ名', key: 'param', width: 26 },
    { header: '値', key: 'value', width: 40, wrap: true },
    { header: '区分', key: 'role', width: 9 },
    { header: '判定', key: 'ok', width: 8 },
    { header: '備考', key: 'note', width: 30, wrap: true },
  ]);
  const LOAD_TEXT = 'ページを開いたとき';
  const pmSources = [
    ...(pageLoad ? [{ index: undefined as number | undefined, text: LOAD_TEXT, status: pageLoad.status, checks: pageLoad.checks }] : []),
    ...results.map((r) => ({ index: r.target.index as number | undefined, text: r.target.text, status: r.status, checks: r.checks })),
  ];
  for (const r of pmSources) {
    for (const c of r.checks) {
      const base = { index: r.index, text: clip(r.text), status: STATUS_LABEL[r.status], event: c.event.name, known: input.observeOnly ? '' : c.known ? 'はい' : 'いいえ' };
      const rows = c.rows.length ? c.rows : [{ name: '', role: 'observed' as ParamRole, ok: true, value: undefined, note: 'パラメータなし' }];
      for (const p of rows) {
        const row = pm.addRow({ ...base, param: p.name, value: clip(p.value), role: p.name ? ROLE_LABEL[p.role] : '', ok: p.ok ? 'OK' : 'NG', note: clip(p.note) });
        paintStatus(row.getCell('status'));
        paintStatus(row.getCell('ok'));
      }
    }
  }
  finish(pm);

  // ---- 問題一覧 ----
  const is = sheet(wb, '問題一覧', [
    { header: '番号', key: 'index', width: 6 },
    { header: '要素の文字', key: 'text', width: 28, wrap: true },
    { header: '重大度', key: 'level', width: 9 },
    { header: '種類', key: 'kind', width: 24 },
    { header: '問題コード', key: 'code', width: 20 },
    { header: 'イベント', key: 'event', width: 22 },
    { header: '内容', key: 'message', width: 70, wrap: true },
  ]);
  const order: Record<Issue['level'], number> = { ng: 0, warn: 1, info: 2 };
  const all = [
    ...(pageLoad ? pageLoad.issues.map((i) => ({ index: undefined as number | undefined, text: LOAD_TEXT, i })) : []),
    ...results.flatMap((r) => r.issues.map((i) => ({ index: r.target.index as number | undefined, text: r.target.text, i }))),
  ].sort((a, b) => order[a.i.level] - order[b.i.level] || (a.index ?? 0) - (b.index ?? 0));
  for (const { index, text, i } of all) {
    const row = is.addRow({ index, text: clip(text), level: LEVEL_LABEL[i.level], kind: ISSUE_LABEL[i.code] ?? i.code, code: i.code, event: i.event ?? '', message: clip(i.message) });
    paintStatus(row.getCell('level'));
  }
  if (!all.length) is.addRow({ message: '問題はありませんでした' });
  finish(is);

  addRunSheets(wb, results);
  addWhitelistSheet(wb, input, results);

  guide.columns = [{ key: 'k', width: 24 }, { key: 'v', width: 120 }];
  guide.addRow(['GAクリック監査の結果を Claude で分析するための指示']).font = { bold: true, size: 14 };
  for (const g of claudeGuideRows({ observeOnly: !!input.observeOnly, hasWhitelist: !!input.whitelist, issueLabels: ISSUE_LABEL, ga360: !!input.settings?.ga360 })) {
    if ('h' in g) {
      guide.addRow([]);
      const row = guide.addRow([g.h]);
      row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      row.getCell(1).fill = row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
      continue;
    }
    const row = guide.addRow(g);
    row.getCell(1).font = { bold: true };
    row.alignment = { vertical: 'top', wrapText: true };
    // 人が書く欄は色を付けて、書き込む場所だと分かるようにする
    if (g[0] && !g[1]) row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBE6' } };
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

const json = (v: unknown) => (v && typeof v === 'object' && Object.keys(v).length ? clip(JSON.stringify(v)) : undefined);

/** 実行明細（クリック1回×イベント1件）と dataLayer（クリック1回×push 1件）。判定の根拠を確かめるための生データ */
function addRunSheets(wb: ExcelJS.Workbook, results: TargetResult[]) {
  const rs = sheet(wb, '実行明細', [
    { header: '番号', key: 'index', width: 6 },
    { header: '要素の文字', key: 'text', width: 24, wrap: true },
    { header: 'モード', key: 'mode', width: 9 },
    { header: '回', key: 'run', width: 5 },
    { header: 'クリック結果', key: 'click', width: 22, wrap: true },
    { header: 'イベント名', key: 'event', width: 22 },
    { header: '経過ms', key: 't', width: 8 },
    { header: '送信経路', key: 'sources', width: 16 },
    { header: '扱い', key: 'use', width: 26, wrap: true },
    { header: 'パラメータ', key: 'params', width: 60, wrap: true },
    { header: 'ユーザープロパティ', key: 'userProps', width: 30, wrap: true },
    { header: '送信したページ', key: 'pageUrl', width: 34, wrap: true },
    { header: '遷移', key: 'nav', width: 30, wrap: true },
    { header: '遮断した通信', key: 'blocked', width: 30, wrap: true },
  ]);
  const dl = sheet(wb, 'dataLayer', [
    { header: '番号', key: 'index', width: 6 },
    { header: '要素の文字', key: 'text', width: 24, wrap: true },
    { header: 'モード', key: 'mode', width: 9 },
    { header: '回', key: 'run', width: 5 },
    { header: '経過ms', key: 't', width: 8 },
    { header: 'event', key: 'event', width: 24 },
    { header: '内容', key: 'entry', width: 80, wrap: true },
  ]);
  const evKey = (e: ObservedEvent) => `${e.name}\u0000${e.t}\u0000${JSON.stringify(e.params)}`;
  for (const r of results) {
    const text = clip(r.target.text || `<${r.target.tag}>`);
    // 遷移停止モードで「クリック後の別のきっかけ」として外したイベント
    const late = new Map(r.otherEvents.filter((e) => e.lateTrigger).map((e) => [evKey(e), e.lateTrigger!]));
    const clicked = r.runs.filter((x) => !x.error);
    const allMissed = clicked.length > 0 && clicked.every(unusableRun);
    const nth: Record<string, number> = {};
    for (const run of r.runs) {
      const n = (nth[run.mode] = (nth[run.mode] ?? 0) + 1);
      const base = { index: r.target.index, text, mode: MODE_LABEL[run.mode], run: n };
      const click = run.error ? `失敗: ${run.error}`
        : run.targetChanged ? `要素が入れ替わっていた: ${run.targetChanged.href ?? '（リンクなし）'}`
        : !run.clickHit ? '' : run.clickHit.ok ? '届いた' : `別の要素に当たった: ${run.clickHit.on ?? ''}`;
      const nav = clip(run.navigations.map((x) => (x.popup ? `[別タブ] ${x.url}` : x.url)).join('\n')) || undefined;
      const blocked = run.blockedCount ? clip(`${run.blockedCount}件: ${(run.blockedRequests ?? []).map((b) => `${b.method} ${b.url}`).join('\n')}`) : undefined;
      const use = (e: ObservedEvent) => {
        if (e.ignored) return '判定外（除外するイベント）';
        if (!e.onOrigin) return '判定外（遷移先のページ）';
        if (sentBeforePress(run, e)) return '判定外（要素を押す前に送信）';
        if (allMissed) return run.targetChanged ? '判定外（要素が入れ替わっていた）' : '判定外（クリックが別の要素に当たった）';
        if (run.mode === 'hold' && late.has(evKey(e))) return `判定外（クリック後の別のきっかけ: ${late.get(evKey(e))}）`;
        if (run.targetChanged) return '判定外（この回は要素が入れ替わっていた）';
        if (run.clickHit && !run.clickHit.ok) return '判定外（この回はクリックが外れた）';
        return run.mode === 'hold' ? '判定の基準' : '欠損の比較に使用';
      };
      if (!run.events.length) rs.addRow({ ...base, click, event: '（送信なし）', nav, blocked });
      for (const e of [...run.events].sort((a, b) => a.t - b.t)) {
        rs.addRow({
          ...base, click, event: e.name, t: Math.round(e.t), sources: e.sources.join(', '), use: use(e),
          params: json(e.params), userProps: json(e.userProps), pageUrl: clip(e.pageUrl), nav, blocked,
        });
      }
      for (const d of run.dataLayer) {
        const ev = d.entry && typeof d.entry === 'object' ? (typeof d.entry.event === 'string' ? d.entry.event : typeof d.entry[0] === 'string' ? `gtag(${d.entry[0]}${typeof d.entry[1] === 'string' ? `, ${d.entry[1]}` : ''})` : '') : '';
        let entry: string | undefined;
        try { entry = JSON.stringify(d.entry); } catch { entry = String(d.entry); }
        dl.addRow({ ...base, t: Math.round(d.t), event: ev, entry: clip(entry && entry.length > 2000 ? `${entry.slice(0, 2000)}…（以下省略）` : entry) });
      }
    }
  }
  finish(rs);
  if (dl.rowCount === 1) dl.addRow({ entry: 'dataLayer.push は観測されませんでした' });
  finish(dl);
}

/** 照合に使ったホワイトリストと、それぞれを観測した要素の数（仕様にあるのに一度も送られなかったものを見つける） */
function addWhitelistSheet(wb: ExcelJS.Workbook, input: XlsxInput, results: TargetResult[]) {
  const ws = sheet(wb, 'ホワイトリスト', [
    { header: 'イベント', key: 'event', width: 24 },
    { header: 'パラメータ', key: 'param', width: 24 },
    { header: '区分', key: 'kind', width: 9 },
    { header: '許可値', key: 'values', width: 40, wrap: true },
    { header: 'イベントを観測した要素数', key: 'eventSeen', width: 14 },
    { header: 'パラメータが付いていた要素数', key: 'paramSeen', width: 14 },
  ]);
  if (!input.whitelist) {
    ws.addRow({ event: input.observeOnly ? 'ホワイトリスト未指定（観測のみ）' : 'この実行の記録にはホワイトリストが含まれていません（古い実行）' });
    return;
  }
  // 要素ごとに、送られたイベント名と、そのイベントに付いていたパラメータ
  const seen = new Map<string, { n: number; params: Map<string, number> }>();
  for (const r of [...results, ...(input.pageLoad ? [input.pageLoad] : [])]) {
    const perEl = new Map<string, Set<string>>();
    for (const c of r.checks) {
      const s = perEl.get(c.event.name) ?? new Set<string>();
      for (const p of Object.keys(c.event.params)) s.add(p);
      perEl.set(c.event.name, s);
    }
    for (const [name, params] of perEl) {
      const e = seen.get(name) ?? { n: 0, params: new Map() };
      e.n++;
      for (const p of params) e.params.set(p, (e.params.get(p) ?? 0) + 1);
      seen.set(name, e);
    }
  }
  const kindLabel = { required: '必須', optional: '任意', global: '共通' } as const;
  for (const w of whitelistToRows(input.whitelist)) {
    let eventSeen: number;
    let paramSeen: number | undefined;
    if (w.event === '*') {
      eventSeen = [...seen.values()].reduce((a, e) => a + e.n, 0);
      paramSeen = [...seen.values()].reduce((a, e) => a + (e.params.get(w.param) ?? 0), 0);
    } else {
      eventSeen = seen.get(w.event)?.n ?? 0;
      paramSeen = w.param ? seen.get(w.event)?.params.get(w.param) ?? 0 : undefined;
    }
    const row = ws.addRow({ event: w.event, param: w.param, kind: kindLabel[w.kind], values: clip(w.values), eventSeen, paramSeen });
    if (eventSeen === 0 || paramSeen === 0) row.getCell(paramSeen === 0 && eventSeen > 0 ? 'paramSeen' : 'eventSeen').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL['要確認'] } };
  }
  finish(ws);
}

/** ダウンロード用のファイル名（Windows でも使えない文字を除く） */
export function xlsxFileName(input: { name?: string; startedAt: string; device?: string }): string {
  const d = new Date(input.startedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const base = (input.name || 'ga-click-audit').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 60) || 'ga-click-audit';
  return `${base}_${stamp}_${DEVICE_LABEL[input.device ?? 'pc'] ?? input.device ?? ''}.xlsx`;
}
