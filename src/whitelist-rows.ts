/**
 * ホワイトリストの「行」表現。管理画面の表とCSVはこの形で扱う。
 *   event, param, kind(required/optional/global), values(候補を | 区切り、または /正規表現/)
 * 共通パラメータは event を "*" にする。パラメータを持たないイベントは param を空にする。
 */
import type { Whitelist } from './config.js';

export type RowKind = 'required' | 'optional' | 'global';
export interface WhitelistRow { event: string; param: string; kind: RowKind; values: string }

/** オブジェクトのキーに使うと Object.prototype を汚染しうる名前 */
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const checkName = (kind: string, v: string) => {
  if (FORBIDDEN_NAMES.has(v)) throw new Error(`${kind}「${v}」は使えない名前です（__proto__ / constructor / prototype）`);
};

const valuesToText = (v: string[] | { pattern: string } | undefined): string =>
  !v ? '' : Array.isArray(v) ? v.join('|') : `/${v.pattern}/`;

function textToValues(t: string): string[] | { pattern: string } | undefined {
  const s = t.trim();
  if (!s) return undefined;
  if (s.length > 2 && s.startsWith('/') && s.endsWith('/')) return { pattern: s.slice(1, -1) };
  return s.split('|').map((x) => x.trim()).filter(Boolean);
}

export function whitelistToRows(wl: Whitelist | null): WhitelistRow[] {
  if (!wl) return [];
  const rows: WhitelistRow[] = [];
  for (const p of wl.globalParams ?? []) rows.push({ event: '*', param: p, kind: 'global', values: '' });
  for (const [event, spec] of Object.entries(wl.events ?? {})) {
    const params = [...(spec.required ?? []).map((p) => [p, 'required'] as const), ...(spec.optional ?? []).map((p) => [p, 'optional'] as const)];
    if (!params.length) rows.push({ event, param: '', kind: 'required', values: '' });
    for (const [param, kind] of params) rows.push({ event, param, kind, values: valuesToText(spec.values && Object.hasOwn(spec.values, param) ? spec.values[param] : undefined) });
  }
  return rows;
}

export function rowsToWhitelist(rows: WhitelistRow[], allowUnlistedParams = false): Whitelist {
  // events / values は prototype を持たない入れ物にして、イベント名・パラメータ名で汚染されないようにする
  const wl: Whitelist = { globalParams: [], allowUnlistedParams, events: Object.create(null) };
  for (const raw of rows) {
    const event = String(raw.event ?? '').trim();
    const param = String(raw.param ?? '').trim();
    if (!event) continue;
    checkName('イベント名', event);
    checkName('パラメータ名', param);
    if (event === '*' || raw.kind === 'global') {
      if (param && !wl.globalParams!.includes(param)) wl.globalParams!.push(param);
      continue;
    }
    const spec = (wl.events[event] ??= {});
    if (!param) continue;
    const kind = raw.kind === 'optional' ? 'optional' : 'required';
    const list = (spec[kind] ??= []);
    if (!list.includes(param)) list.push(param);
    const v = textToValues(raw.values ?? '');
    if (v) (spec.values ??= Object.create(null))[param] = v;
  }
  return wl;
}

/** 既存の行に、無いもの（event+param の組）だけ足す */
export function mergeRows(base: WhitelistRow[], add: WhitelistRow[]): WhitelistRow[] {
  const key = (r: WhitelistRow) => `${r.event.trim()}\u0000${r.param.trim()}`;
  const seen = new Set(base.map(key));
  return [...base, ...add.filter((r) => !seen.has(key(r)))];
}

// ---- CSV ----

const FORMULA_START = /^[=+\-@\t\r]/;
/** rowsToCsv が付けた先頭の ' だけを外す（元の値が ' で始まる普通の文字列ならそのまま） */
const unescapeFormula = (v: string) => (v.startsWith("'") && FORMULA_START.test(v.slice(1)) ? v.slice(1) : v);

const HEADER = ['event', 'param', 'kind', 'values'];
const KIND_ALIASES: Record<string, RowKind> = {
  required: 'required', '必須': 'required', optional: 'optional', '任意': 'optional', global: 'global', '共通': 'global',
};

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x.trim() !== '')) out.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== '')) out.push(row);
  return out;
}

export function csvToRows(text: string): WhitelistRow[] {
  const table = parseCsv(text);
  if (!table.length) return [];
  const head = table[0].map((h) => h.trim().toLowerCase());
  const hasHeader = head.includes('event') || head.includes('イベント名');
  const idx = (names: string[], fallback: number) => {
    const i = head.findIndex((h) => names.includes(h));
    return hasHeader ? i : fallback;
  };
  const ie = idx(['event', 'イベント名', 'イベント'], 0);
  const ip = idx(['param', 'パラメータ', 'パラメータ名'], 1);
  const ik = idx(['kind', '区分'], 2);
  const iv = idx(['values', '許可値', '値'], 3);
  const body = hasHeader ? table.slice(1) : table;
  return body.map((r, n) => {
    const kindRaw = (ik >= 0 ? r[ik] ?? '' : '').trim().toLowerCase();
    const kind = KIND_ALIASES[kindRaw] ?? (kindRaw === '' ? 'required' : undefined);
    if (!kind) throw new Error(`CSV ${n + (hasHeader ? 2 : 1)} 行目: 区分「${kindRaw}」は required / optional / global（必須 / 任意 / 共通）のどれかにしてください`);
    const event = unescapeFormula(ie >= 0 ? r[ie] ?? '' : '').trim();
    const param = unescapeFormula(ip >= 0 ? r[ip] ?? '' : '').trim();
    try { checkName('イベント名', event); checkName('パラメータ名', param); } catch (e: any) { throw new Error(`CSV ${n + (hasHeader ? 2 : 1)} 行目: ${e.message}`); }
    return {
      event,
      param,
      kind,
      values: unescapeFormula(iv >= 0 ? r[iv] ?? '' : '').trim(),
    };
  }).filter((r) => r.event);
}

export function rowsToCsv(rows: WhitelistRow[]): string {
  // Excel で開いたときに数式として評価されないよう、= + - @ タブ CR で始まるセルの先頭に ' を付ける（読み込み時に外す）
  const esc = (raw: string) => {
    const v = FORMULA_START.test(raw) ? `'${raw}` : raw;
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  // Excel で文字化けしないよう BOM を付ける
  return '﻿' + [HEADER, ...rows.map((r) => [r.event, r.param, r.kind, r.values])].map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n';
}
