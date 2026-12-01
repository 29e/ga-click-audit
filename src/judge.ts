import type { Whitelist } from './config.js';
import type { ObservedEvent, RunResult, Target } from './runner.js';
import { regexTest } from './safe-regex.js';

export type Level = 'ng' | 'warn' | 'info';
export type Status = 'ok' | 'warn' | 'ng';

export interface Issue {
  level: Level;
  code:
    | 'lost_on_navigation'   // 遷移で欠損: 遷移停止モードでは送られるのに通常モードで落ちる
    | 'not_on_network'       // 送信関数は呼ばれたが通信として出ていない
    | 'unknown_event'        // ホワイトリストに無いイベント名
    | 'missing_required'     // 必須パラメータ欠け
    | 'unlisted_param'       // 登録外パラメータ
    | 'invalid_value'        // 値の制約違反
    | 'over_limit'           // GA4 の収集上限（名前の長さ・パラメータ数・値の長さ・ユーザープロパティ）を超えている
    | 'duplicate'            // 1クリックで同じイベントが複数回
    | 'no_hit_gtm_click'     // gtm.click は出たが GA4 送信なし
    | 'no_hit'               // gtm.click も GA4 送信もなし
    | 'click_error'          // クリックできなかった
    | 'click_missed'         // クリックが別の要素に当たった（押した瞬間に要素が動いた等）
    | 'target_changed';      // 一覧を作ったときと押したときで、同じセレクタの要素が別物になっていた（新着一覧等）
  message: string;
  event?: string;
}

export type ParamRole = 'required' | 'optional' | 'global' | 'unlisted' | 'observed';

export interface ParamRow { name: string; value?: string | number; role: ParamRole; ok: boolean; note?: string }

export interface EventCheck { event: ObservedEvent; known: boolean; rows: ParamRow[] }

export interface TargetResult {
  target: Target;
  status: Status;
  issues: Issue[];
  /** 判定の基準にしたイベント（遷移停止モード＝送られるはずだった内容） */
  checks: EventCheck[];
  /** 判定外（ignoreEvents / 遷移先ページ由来） */
  otherEvents: ObservedEvent[];
  gtmClick: boolean;
  navigations: string[];
  runs: RunResult[];
}

/**
 * GA4 の収集の上限（https://support.google.com/analytics/answer/9267744 ・ 360 は answer/11202874）。
 * 標準と GA4 360 で違うのは、1イベントのパラメータ数（25 / 100）・パラメータ値の長さ（100 / 500 文字）・
 * ユーザープロパティの数（25 / 100）。イベント名・パラメータ名（40文字）、ユーザープロパティの名前（24文字）・
 * 値（36文字）は同じ。送信の中身からはプロパティが 360 かどうか分からないので、設定（ga360）で切り替える
 */
export interface Ga4Limits {
  paramValue: number;
  paramsPerEvent: number;
  userProps: number;
  eventName: number;
  paramName: number;
  userPropName: number;
  userPropValue: number;
}
export const ga4Limits = (ga360?: boolean): Ga4Limits => ({
  ...(ga360 ? { paramValue: 500, paramsPerEvent: 100, userProps: 100 } : { paramValue: 100, paramsPerEvent: 25, userProps: 25 }),
  eventName: 40, paramName: 40, userPropName: 24, userPropValue: 36,
});
/** 値の長さの上限が別に決まっているパラメータ（標準。360 はパラメータ値の上限の方が大きければそちら） */
const PARAM_VALUE_EXCEPTIONS: Record<string, number> = { page_location: 1000, page_referrer: 420, page_title: 300 };
export const paramValueMax = (name: string, limits: Ga4Limits) => Math.max(limits.paramValue, PARAM_VALUE_EXCEPTIONS[name] ?? 0);

/** GA4 の収集上限を超えているところ。超えた分は GA4 で切り捨てられるか、記録されない */
function limitIssues(ev: ObservedEvent, limits: Ga4Limits): { issues: Issue[]; tooLong: Map<string, string> } {
  const issues: Issue[] = [];
  const tooLong = new Map<string, string>();
  const add = (message: string) => issues.push({ level: 'ng', code: 'over_limit', event: ev.name, message: `${ev.name}: ${message}` });
  if (ev.name.length > limits.eventName) add(`イベント名が長すぎる（${ev.name.length}文字。GA4の上限は${limits.eventName}文字）`);
  const names = Object.keys(ev.params);
  if (names.length > limits.paramsPerEvent) add(`パラメータが多すぎる（${names.length}個。GA4の上限は1イベント${limits.paramsPerEvent}個で、超えた分は記録されない）`);
  for (const [name, value] of Object.entries(ev.params)) {
    if (name.length > limits.paramName) add(`パラメータ名「${name}」が長すぎる（${name.length}文字。GA4の上限は${limits.paramName}文字）`);
    const s = String(value);
    const max = paramValueMax(name, limits);
    if (s.length > max) {
      const note = `値が長すぎます（${s.length}文字。GA4の上限は${max}文字）`;
      tooLong.set(name, note);
      add(`「${name}」の値が長すぎる（${s.length}文字。GA4の上限は${max}文字で、超えた分は切り捨てられる）`);
    }
  }
  const ups = Object.entries(ev.userProps ?? {});
  if (ups.length > limits.userProps) add(`ユーザープロパティが多すぎる（${ups.length}個。GA4の上限は${limits.userProps}個）`);
  for (const [name, value] of ups) {
    if (name.length > limits.userPropName) add(`ユーザープロパティ名「${name}」が長すぎる（${name.length}文字。GA4の上限は${limits.userPropName}文字）`);
    const s = String(value);
    if (s.length > limits.userPropValue) add(`ユーザープロパティ「${name}」の値が長すぎる（${s.length}文字。GA4の上限は${limits.userPropValue}文字）`);
  }
  return { issues, tooLong };
}

const CLICK_EVENTS = new Set(['gtm.click', 'gtm.linkClick']);

export const DEFAULT_CLICK_WINDOW_MS = 500;

/**
 * 要素を押し始める前（pointerdown 等より前）に送られたイベントか。クリックが原因ではありえない。
 * Playwright はクリックの直前に要素を画面に入れるので、表示計測（GTM の要素の表示トリガー等）がそこで送られることがある
 */
export const sentBeforePress = (r: RunResult, e: ObservedEvent) => r.pressT !== undefined && e.t < r.pressT;

const relevant = (r: RunResult) => r.events.filter((e) => e.onOrigin && !e.ignored && !sentBeforePress(r, e));

/** その回の送信を、この要素の判定に使えない（クリックが外れた・押したのは別の要素だった） */
export const unusableRun = (r: RunResult) => !!(r.clickHit && !r.clickHit.ok) || !!r.targetChanged;

function countByName(evs: ObservedEvent[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of evs) m.set(e.name, (m.get(e.name) ?? 0) + 1);
  return m;
}

export function checkEvent(ev: ObservedEvent, wl: Whitelist | null, limits: Ga4Limits = ga4Limits()): { check: EventCheck; issues: Issue[] } {
  // GA4 の上限はホワイトリストが無くても判定する（超えた分は GA4 側で失われるので）
  const lim = limitIssues(ev, limits);
  if (!wl) {
    // ホワイトリスト未指定: 観測した内容を並べるだけ
    const rows = Object.entries(ev.params).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => ({ name, value, role: 'observed' as const, ok: !lim.tooLong.has(name), note: lim.tooLong.get(name) }));
    return { check: { event: ev, known: true, rows }, issues: lim.issues };
  }
  const spec = Object.hasOwn(wl.events, ev.name) ? wl.events[ev.name] : undefined;
  const issues: Issue[] = [...lim.issues];
  if (!spec) {
    issues.push({ level: 'ng', code: 'unknown_event', event: ev.name, message: `未登録のイベント名「${ev.name}」` });
    const rows = Object.entries(ev.params).map(([name, value]) => ({ name, value, role: 'unlisted' as const, ok: false, note: lim.tooLong.get(name) }));
    return { check: { event: ev, known: false, rows }, issues };
  }
  const required = new Set(spec.required ?? []);
  const optional = new Set(spec.optional ?? []);
  const global = new Set(wl.globalParams ?? []);
  const rows: ParamRow[] = [];
  for (const [name, value] of Object.entries(ev.params)) {
    const role: ParamRole = required.has(name) ? 'required' : optional.has(name) ? 'optional' : global.has(name) ? 'global' : 'unlisted';
    let ok = role !== 'unlisted' || !!wl.allowUnlistedParams;
    let note = lim.tooLong.get(name);
    if (note) ok = false;
    if (role === 'unlisted' && !wl.allowUnlistedParams) {
      issues.push({ level: 'ng', code: 'unlisted_param', event: ev.name, message: `${ev.name}: 登録外のパラメータ「${name}」` });
    }
    const rule = spec.values && Object.hasOwn(spec.values, name) ? spec.values[name] : undefined;
    if (rule) {
      const s = String(value);
      // 正規表現は監査対象が送った値に対して動かすので、GA4のパラメータ値の上限を超えるものは実行しない（ReDoS対策）。
      // 上限超えは limitIssues で over_limit として報告済み
      const tooLong = lim.tooLong.has(name);
      // 100文字以内でも ^(a+)+$ のようなパターンは終わらなくなるので、正規表現は時間制限つきで動かす
      let regexError: string | undefined;
      let valid = false;
      if (!tooLong) {
        if (Array.isArray(rule)) valid = rule.map(String).includes(s);
        else { try { valid = regexTest(rule.pattern, s); } catch (e: any) { regexError = e.message; } }
      }
      if (regexError) {
        ok = false;
        note = regexError;
        issues.push({ level: 'ng', code: 'invalid_value', event: ev.name, message: `${ev.name}: 「${name}」の値を判定できない（${regexError}）` });
      } else if (!tooLong && !valid) {
        ok = false;
        note = Array.isArray(rule) ? `許可値: ${rule.join(', ')}` : `パターン: ${rule.pattern}`;
        issues.push({ level: 'ng', code: 'invalid_value', event: ev.name, message: `${ev.name}: 「${name}」の値「${s}」が許可されていない（${note}）` });
      }
    }
    rows.push({ name, value, role, ok, note });
  }
  for (const name of required) {
    if (!(name in ev.params)) {
      rows.push({ name, role: 'required', ok: false, note: '未送信' });
      issues.push({ level: 'ng', code: 'missing_required', event: ev.name, message: `${ev.name}: 必須パラメータ「${name}」が無い` });
    }
  }
  const order: Record<ParamRole, number> = { required: 0, optional: 1, global: 2, unlisted: 3, observed: 4 };
  rows.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  return { check: { event: ev, known: true, rows }, issues };
}

/** dataLayer は初期スクリプトが50ms間隔で読むので、記録した時刻は実際の push より遅れる。その分の余裕 */
const DL_POLL_SLACK_MS = 150;

const eventKey = (e: ObservedEvent) => e.name + JSON.stringify(e.params);

function describeEntry(entry: any): string {
  if (entry && typeof entry === 'object') {
    if (typeof entry.event === 'string') return entry.event;
    // gtag('event', 'name', ...) は arguments がそのまま積まれる
    if (typeof entry[0] === 'string') return `gtag(${[entry[0], entry[1]].filter((x) => typeof x === 'string').join(', ')})`;
  }
  return 'dataLayer.push';
}

/**
 * 遷移停止モードはページを残したままにするので、カルーセルの自動切り替え・タイマー・表示計測など、
 * クリックと関係なく時間で送られるイベントまで拾ってしまう。それを基準に入れると、通常モード（すぐ遷移する）で
 * 「欠損」、遷移停止モードで「1クリックで複数回送信」と誤って判定される。
 * GA4のイベントは（GTMのトリガーも gtag() も）dataLayer の push をきっかけに送られるので、
 * クリックから windowMs 以上経ってからの push があれば、それ以降に送られて通常モードで一度も見られなかったイベントは
 * クリック由来でないとみなして基準から外す。通常モードでも送られていたもの（GA4のまとめ送信で遅れて出たもの等）は外さない。
 */
export function splitLateEvents(hold: RunResult, normals: RunResult[], windowMs: number): { base: ObservedEvent[]; late: ObservedEvent[] } {
  const evs = relevant(hold);
  const trigger = windowMs > 0 && normals.length ? hold.dataLayer.find((d) => d.t >= windowMs) : undefined;
  if (!trigger) return { base: evs, late: [] };
  const inNormal = new Set(normals.flatMap(relevant).map(eventKey));
  const label = `${describeEntry(trigger.entry)}（${trigger.t}ms）`;
  const base: ObservedEvent[] = [];
  const late: ObservedEvent[] = [];
  for (const e of evs) {
    if (e.t >= trigger.t - DL_POLL_SLACK_MS && !inNormal.has(eventKey(e))) late.push({ ...e, lateTrigger: label });
    else base.push(e);
  }
  return { base, late };
}

export interface JudgeOptions {
  /** クリックからこの時間(ms)以上後の dataLayer の push をきっかけに送られたイベントは、クリック由来とみなさない。0で無効 */
  clickWindowMs?: number;
  /** GA4 360 のプロパティ（パラメータ値 500 文字・1イベント100個・ユーザープロパティ100個になる） */
  ga360?: boolean;
}

export function judge(target: Target, runs: RunResult[], wl: Whitelist | null, opts: JudgeOptions = {}): TargetResult {
  const issues: Issue[] = [];
  const hold = runs.find((r) => r.mode === 'hold');
  const normals = runs.filter((r) => r.mode === 'normal' && !r.error);

  for (const r of runs) {
    if (r.error) issues.push({ level: 'warn', code: 'click_error', message: `${r.mode === 'hold' ? '遷移停止' : '通常'}モードでクリック失敗: ${r.error}` });
  }
  // クリックが別の要素に当たった回（その回に見えた送信は、この要素のものではない）
  const clicked = runs.filter((r) => !r.error);
  const missed = clicked.filter((r) => r.clickHit && !r.clickHit.ok);
  if (missed.length) {
    const on = [...new Set(missed.map((r) => r.clickHit!.on).filter(Boolean))].join(', ');
    issues.push({
      level: 'warn', code: 'click_missed',
      message: `クリックがこの要素ではなく ${on || '別の要素'} に当たった（${missed.length}/${clicked.length} 回）→ 押した瞬間に要素が動いた（カルーセル等）か、画面の外にある。手で確認してください`,
    });
  }
  // 一覧を作ったときと押したときで、同じセレクタの要素が別物だった回（新着一覧が入れ替わった等）
  const changed = clicked.filter((r) => r.targetChanged);
  if (changed.length) {
    const now = [...new Set(changed.map((r) => r.targetChanged!.href ?? '（リンクなし）'))].join(', ');
    issues.push({
      level: 'warn', code: 'target_changed',
      message: `押すときにはこの位置の要素が入れ替わっていた（リンク先 ${target.href ?? ''} → ${now}、${changed.length}/${clicked.length} 回）→ 新着一覧など、読み込むたびに中身が変わる場所。この回の送信は別の要素のものなので判定に使っていない。手で確認してください`,
    });
  }
  // 全部の回で外れた（か入れ替わっていた）ら、送信の有無やパラメータはこの要素の判定に使えない
  const allMissed = clicked.length > 0 && clicked.every(unusableRun);

  // 基準 = 遷移停止モードで観測した内容（失敗していたら通常モードの和集合で代用）
  const split = hold && !hold.error ? splitLateEvents(hold, normals, opts.clickWindowMs ?? DEFAULT_CLICK_WINDOW_MS) : null;
  const observed = split ? split.base : normals.flatMap(relevant);
  // 全部の回で外れたときに見えた送信は判定に使わず、判定外として見せる
  const base = allMissed ? [] : observed;
  const baseCount = countByName(base);

  // 遷移で欠損
  for (const [name, expected] of baseCount) {
    const lost = normals.filter((r) => (countByName(relevant(r)).get(name) ?? 0) < expected).length;
    if (lost > 0) {
      issues.push({
        level: 'ng', code: 'lost_on_navigation', event: name,
        message: `${name}: 通常モード ${normals.length} 回中 ${lost} 回で欠損（遷移停止モードでは送信される）→ 送信前にページが閉じている`,
      });
    }
  }
  // 送信関数は呼ばれたのに通信が出ていない
  const hookOnly = new Set((allMissed ? [] : normals.flatMap(relevant)).filter((e) => !e.sources.includes('network')).map((e) => e.name));
  for (const name of hookOnly) {
    issues.push({ level: 'ng', code: 'not_on_network', event: name, message: `${name}: 送信処理は呼ばれたが通信として出ていない（ページ終了で破棄された可能性）` });
  }
  // 重複
  for (const [name, n] of baseCount) {
    if (n > 1) issues.push({ level: 'warn', code: 'duplicate', event: name, message: `${name}: 1クリックで ${n} 回送信` });
  }

  // パラメータ検査（同じ名前・同じ内容は1回だけ）
  const checks: EventCheck[] = [];
  const seen = new Set<string>();
  for (const ev of base) {
    const key = ev.name + JSON.stringify(ev.params);
    if (seen.has(key)) continue;
    seen.add(key);
    const r = checkEvent(ev, wl, ga4Limits(opts.ga360));
    checks.push(r.check);
    issues.push(...r.issues);
  }

  const gtmClick = runs.some((r) => r.dataLayer.some((d) => CLICK_EVENTS.has(d.entry?.event)));
  if (base.length === 0 && !allMissed && !issues.some((i) => i.code === 'click_error')) {
    issues.push(gtmClick
      ? { level: 'warn', code: 'no_hit_gtm_click', message: 'GA4送信なし（gtm.click は発生）→ タグ未設定かトリガー条件外' }
      : { level: 'warn', code: 'no_hit', message: 'GA4送信なし・gtm.click もなし → GTMのクリックリスナーが動いていない' });
  }

  const ref = hold ?? runs[0];
  const otherEvents = [
    ...(ref?.events.filter((e) => !e.onOrigin || e.ignored) ?? []),
    ...(ref?.events.filter((e) => e.onOrigin && !e.ignored && sentBeforePress(ref, e)).map((e) => ({ ...e, beforePress: true })) ?? []),
    ...(split?.late ?? []), ...(allMissed ? observed : []),
  ];
  const navigations = [...new Set(runs.flatMap((r) => r.navigations.map((n) => (n.popup ? `[別タブ] ${n.url}` : n.url))))];
  const status: Status = issues.some((i) => i.level === 'ng') ? 'ng' : issues.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  return { target, status, issues, checks, otherEvents, gtmClick, navigations, runs };
}

/** ページを開いたときの送信の判定（クリックの判定とは別に、ページに1つ） */
export interface PageLoadResult {
  status: Status;
  issues: Issue[];
  /** 判定したイベント（同じ名前・同じ内容は1つ） */
  checks: EventCheck[];
  /** 判定外（判定から外すイベント・広告などの別フレームからの送信） */
  otherEvents: ObservedEvent[];
  /** 判定したイベントの送信（同じものの重複も含む） */
  events: ObservedEvent[];
}

/** ページを開いてから落ち着くまでに送られたイベント（page_view など）を、ホワイトリストと GA4 の上限で判定する */
export function judgePageLoad(events: ObservedEvent[], wl: Whitelist | null, opts: JudgeOptions = {}): PageLoadResult {
  const issues: Issue[] = [];
  const base = events.filter((e) => e.onOrigin && !e.ignored);
  for (const [name, n] of countByName(base)) {
    if (n > 1) issues.push({ level: 'warn', code: 'duplicate', event: name, message: `${name}: ページを開いたときに ${n} 回送信` });
  }
  const checks: EventCheck[] = [];
  const seen = new Set<string>();
  for (const ev of base) {
    const key = eventKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    const r = checkEvent(ev, wl, ga4Limits(opts.ga360));
    checks.push(r.check);
    issues.push(...r.issues);
  }
  if (!base.some((e) => e.name === 'page_view')) {
    issues.push({ level: 'warn', code: 'no_hit', event: 'page_view', message: 'ページを開いたときに page_view が送られていない → GA4 の設定タグが動いていないか、送信が遅れている（「読み込み後の待ち時間」を延ばすと見える場合があります）' });
  }
  const status: Status = issues.some((i) => i.level === 'ng') ? 'ng' : issues.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  return { status, issues, checks, otherEvents: events.filter((e) => !e.onOrigin || e.ignored), events: base };
}

/**
 * 観測したイベントからホワイトリストの下書きを作る。
 * 毎回付いていたパラメータを required、一部でだけ付いていたものを optional にする。
 */
export function draftWhitelist(results: TargetResult[], pageLoad?: PageLoadResult | null): Whitelist {
  const seen = new Map<string, { n: number; params: Map<string, number> }>();
  for (const r of [...results, ...(pageLoad ? [pageLoad] : [])]) {
    for (const c of r.checks) {
      const e = seen.get(c.event.name) ?? { n: 0, params: new Map() };
      e.n++;
      for (const p of Object.keys(c.event.params)) e.params.set(p, (e.params.get(p) ?? 0) + 1);
      seen.set(c.event.name, e);
    }
  }
  const events: Whitelist['events'] = {};
  for (const [name, e] of [...seen].sort(([a], [b]) => a.localeCompare(b))) {
    const all = [...e.params].sort(([a], [b]) => a.localeCompare(b));
    const required = all.filter(([, n]) => n === e.n).map(([p]) => p);
    const optional = all.filter(([, n]) => n < e.n).map(([p]) => p);
    events[name] = { ...(required.length ? { required } : {}), ...(optional.length ? { optional } : {}) };
  }
  return { globalParams: [], allowUnlistedParams: false, events };
}
