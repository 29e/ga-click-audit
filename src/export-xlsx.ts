/**
 * 監査結果を Excel（.xlsx）に書き出す。Google スプレッドシートにアップロードしてもそのまま開ける。
 *   概要 / 要素一覧 / パラメータ明細 / 問題一覧 の4シート
 */
import ExcelJS from 'exceljs';
import type { Issue, ParamRole, Status, TargetResult } from './judge.js';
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
  duplicate: '重複送信',
  no_hit_gtm_click: '送信なし（gtm.clickあり）',
  no_hit: '送信なし（gtm.clickもなし）',
  click_error: 'クリックできなかった',
  click_missed: 'クリックが別の要素に当たった',
};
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
  const count = (s: Status) => results.filter((r) => r.status === s).length;
  const summary = input.summary ?? { ng: count('ng'), warn: count('warn'), ok: count('ok'), targets: results.length };
  const blockedTotal = results.reduce((a, r) => a + r.runs.reduce((b, x) => b + (x.blockedCount ?? 0), 0), 0);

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
    ['NG', summary.ng],
    ['要確認', summary.warn],
    ['OK', summary.ok],
    ['遮断した通信（GET以外）', blockedTotal],
  ];
  ov.addRow(['GAクリック監査の結果']).font = { bold: true, size: 14 };
  ov.addRow([]);
  for (const [k, v] of kv) {
    const row = ov.addRow([k, v]);
    row.getCell(1).font = { bold: true };
    if (FILL[k]) row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[k] } };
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
    ['要素一覧', 'クリックした要素1つにつき1行。判定・送られたイベント・問題点'],
    ['パラメータ明細', 'イベントのパラメータ1つにつき1行。ピボットテーブルで「イベント×パラメータ」を集計できます'],
    ['問題一覧', '指摘1件につき1行。重大度・種類で絞り込めます'],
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
      other: clip([...new Set(r.otherEvents.map((e) => `${e.name}${e.lateTrigger ? '（クリック後の別のきっかけ）' : e.onOrigin ? '' : '（他）'}`))].join('\n')),
      blocked: r.runs.reduce((a, x) => a + (x.blockedCount ?? 0), 0) || undefined,
      selector: clip(t.selector),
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
  for (const r of results) {
    for (const c of r.checks) {
      const base = { index: r.target.index, text: clip(r.target.text), status: STATUS_LABEL[r.status], event: c.event.name, known: input.observeOnly ? '' : c.known ? 'はい' : 'いいえ' };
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
    { header: 'イベント', key: 'event', width: 22 },
    { header: '内容', key: 'message', width: 70, wrap: true },
  ]);
  const order: Record<Issue['level'], number> = { ng: 0, warn: 1, info: 2 };
  const all = results.flatMap((r) => r.issues.map((i) => ({ r, i })))
    .sort((a, b) => order[a.i.level] - order[b.i.level] || a.r.target.index - b.r.target.index);
  for (const { r, i } of all) {
    const row = is.addRow({ index: r.target.index, text: clip(r.target.text), level: LEVEL_LABEL[i.level], kind: ISSUE_LABEL[i.code] ?? i.code, event: i.event ?? '', message: clip(i.message) });
    paintStatus(row.getCell('level'));
  }
  if (!all.length) is.addRow({ message: '問題はありませんでした' });
  finish(is);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** ダウンロード用のファイル名（Windows でも使えない文字を除く） */
export function xlsxFileName(input: { name?: string; startedAt: string; device?: string }): string {
  const d = new Date(input.startedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  const base = (input.name || 'ga-click-audit').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 60) || 'ga-click-audit';
  return `${base}_${stamp}_${DEVICE_LABEL[input.device ?? 'pc'] ?? input.device ?? ''}.xlsx`;
}
