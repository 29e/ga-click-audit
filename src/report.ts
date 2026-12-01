import type { AuditConfig } from './config.js';
import type { EventCheck, PageLoadResult, ParamRole, Status, TargetResult } from './judge.js';
import type { ObservedEvent, RunResult, ScenarioInfo, SkippedElement } from './runner.js';
import { DEVICE_LABEL } from './devices.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const img = (b: Buffer) => `data:image/jpeg;base64,${b.toString('base64')}`;

const STATUS_LABEL: Record<Status, string> = { ok: 'OK', warn: '要確認', ng: 'NG' };
const ROLE_LABEL: Record<ParamRole, string> = { required: '必須', optional: '任意', global: '共通', unlisted: '登録外', observed: '観測' };

function runSummary(r: RunResult, i: number): string {
  const label = r.mode === 'hold' ? '遷移停止' : `通常${i}`;
  const evs = r.events.filter((e) => e.onOrigin && !e.ignored);
  const names = evs.length ? evs.map((e) => `${esc(e.name)}<small>(${e.t}ms${e.sources.includes('network') ? '' : '・通信なし'})</small>`).join(', ') : '<span class="muted">なし</span>';
  return `<tr><th>${label}</th><td>${r.error ? `<span class="bad">失敗: ${esc(r.error)}</span>` : names}</td></tr>`;
}

function eventTable(r: { checks: EventCheck[] }): string {
  if (!r.checks.length) return '';
  return r.checks.map((c) => `
    <div class="ev">
      <div class="ev-name">${esc(c.event.name)} ${c.known ? '' : '<span class="tag ng">未登録</span>'}</div>
      <table class="params">
        <thead><tr><th>パラメータ</th><th>値</th><th>区分</th><th></th></tr></thead>
        <tbody>${c.rows.map((p) => `
          <tr class="${p.ok ? '' : 'row-bad'}">
            <td><code>${esc(p.name)}</code></td>
            <td>${p.value === undefined ? '<span class="muted">—</span>' : `<code>${esc(p.value)}</code>`}</td>
            <td>${ROLE_LABEL[p.role]}</td>
            <td>${p.ok ? '✓' : `✗ ${esc(p.note ?? '')}`}</td>
          </tr>`).join('') || '<tr><td colspan="4" class="muted">パラメータなし</td></tr>'}
        </tbody>
      </table>
      ${Object.keys(c.event.userProps).length ? `<div class="muted small">user_properties: <code>${esc(JSON.stringify(c.event.userProps))}</code></div>` : ''}
    </div>`).join('');
}

function others(evs: ObservedEvent[]): string {
  if (!evs.length) return '';
  const why = (e: ObservedEvent) => e.lateTrigger ? `（クリック後の別のきっかけ ${esc(e.lateTrigger)} の後に送信）` : e.beforePress ? '（押す前に送信）' : e.onOrigin ? '' : '（遷移先）';
  return `<div class="muted small">判定外: ${evs.map((e) => `${esc(e.name)}${why(e)}`).join(', ')}</div>`;
}

function card(r: TargetResult, crop: Buffer | undefined): string {
  const t = r.target;
  let n = 0;
  const runs = r.runs.map((x) => runSummary(x, x.mode === 'normal' ? ++n : 0)).join('');
  const dl = r.runs.find((x) => x.mode === 'hold')?.dataLayer ?? r.runs[0]?.dataLayer ?? [];
  return `
  <article class="card st-${r.status}" data-status="${r.status}" id="t${t.index}">
    <div class="shot">${crop ? `<img src="${img(crop)}" alt="#${t.index}" loading="lazy">`
      : t.offscreen ? '<div class="noshot">画面の外にある要素のため画像なし<br><span>横スライドの先・開閉メニューの中など</span></div>' : ''}</div>
    <div class="body">
      ${t.scenario ? `<div class="scn">シナリオ: ${esc(t.scenario)}</div>` : ''}
      <h3><span class="num">#${t.index}</span> <span class="tag ${r.status}">${STATUS_LABEL[r.status]}</span> ${esc(t.text || `<${t.tag}>`)}</h3>
      <div class="meta"><code>${esc(t.selector)}</code>${t.href ? ` → <code>${esc(t.href)}</code>` : ''}${t.linkTarget ? ` <span class="muted">(target=${esc(t.linkTarget)})</span>` : ''}</div>
      ${r.issues.length ? `<ul class="issues">${r.issues.map((i) => `<li class="${i.level}">${esc(i.message)}</li>`).join('')}</ul>` : ''}
      ${eventTable(r)}
      ${others(r.otherEvents)}
      <details><summary>実行ごとの送信・遷移・dataLayer</summary>
        <table class="runs">${runs}</table>
        ${r.navigations.length ? `<div class="small">遷移: ${r.navigations.map((u) => `<code>${esc(u)}</code>`).join(' ')}</div>` : '<div class="small muted">遷移なし</div>'}
        <pre>${esc(JSON.stringify(dl.map((d) => ({ t: d.t, ...d.entry })), null, 2))}</pre>
      </details>
    </div>
  </article>`;
}

/** ページを開いたときの送信（page_view など）の判定 */
function loadCard(r: PageLoadResult): string {
  const sent = r.events.length
    ? r.events.map((e) => `${esc(e.name)}<small>(${e.t}ms${e.sources.includes('network') ? '' : '・通信なし'})</small>`).join(', ')
    : '<span class="muted">なし</span>';
  return `
  <article class="card load st-${r.status}" data-status="${r.status}" id="pageload">
    <div class="body">
      <h3><span class="tag ${r.status}">${STATUS_LABEL[r.status]}</span> ページを開いたとき</h3>
      <div class="meta">ページを開いてから落ち着くまでに送られたイベント（page_view など）。クリックとは別に判定しています</div>
      ${r.issues.length ? `<ul class="issues">${r.issues.map((i) => `<li class="${i.level}">${esc(i.message)}</li>`).join('')}</ul>` : ''}
      ${eventTable(r)}
      ${r.otherEvents.length ? `<div class="muted small">判定外: ${r.otherEvents.map((e) => `${esc(e.name)}${e.onOrigin ? '' : '（別のフレーム）'}`).join(', ')}</div>` : ''}
      <details><summary>送信の順番</summary><div class="small">${sent}</div></details>
    </div>
  </article>`;
}

function scenarioNotice(list: ScenarioInfo[] | undefined): string {
  const bad = (list ?? []).filter((x) => x.error);
  if (!bad.length) return '';
  return `<div class="notice"><b>手順が失敗したシナリオがあります。そのシナリオの要素は確認できていません。</b><ul>${bad.map((x) => `<li>「${esc(x.name)}」: ${esc(x.error)}</li>`).join('')}</ul></div>`;
}

function skippedNotice(list: SkippedElement[] | undefined): string {
  if (!list || !list.length) return '';
  return `<details class="overview"><summary>安全のためクリックしなかった要素（${list.length}件）</summary><ul>${list.map((x) => `<li>${esc(x.text || `<${x.tag}>`)}${x.href ? ` <code>${esc(x.href)}</code>` : ''} <span class="muted">— ${esc(x.reason)}</span></li>`).join('')}</ul><div class="muted small">「退会・削除・購入」などらしい要素は、実行すると本番のデータが変わるおそれがあるため押しません（設定で変えられます）。</div></details>`;
}

export function renderReport(opts: {
  config: AuditConfig;
  results: TargetResult[];
  /** ページを開いたときの送信の判定（チェックしたときだけ） */
  pageLoad?: PageLoadResult | null;
  overview: Buffer;
  scenarios?: ScenarioInfo[];
  skipped?: SkippedElement[];
  crops: Map<number, Buffer>;
  startedAt: Date;
  durationMs: number;
  observeOnly: boolean;
}): string {
  const { config, results } = opts;
  const judged: { status: Status }[] = [...results, ...(opts.pageLoad ? [opts.pageLoad] : [])];
  const count = (s: Status) => judged.filter((r) => r.status === s).length;
  const order: Record<Status, number> = { ng: 0, warn: 1, ok: 2 };
  const sorted = [...results].sort((a, b) => order[a.status] - order[b.status] || a.target.index - b.target.index);
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GAクリック監査レポート</title>
<style>
  :root { --bg:#f5f6f8; --card:#fff; --fg:#1d2330; --muted:#6b7280; --line:#e3e6eb; --ng:#d93025; --warn:#b26a00; --ok:#188038; --ng-bg:#fdecea; --warn-bg:#fff4e0; --ok-bg:#e6f4ea; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.6 -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
  header { background:var(--card); border-bottom:1px solid var(--line); padding:16px 24px; position:sticky; top:0; z-index:1; }
  h1 { font-size:18px; margin:0 0 4px; }
  .summary { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px; }
  .filter { border:1px solid var(--line); background:var(--card); border-radius:999px; padding:4px 12px; cursor:pointer; font:inherit; }
  .filter.on { background:var(--fg); color:#fff; border-color:var(--fg); }
  main { max-width:1200px; margin:0 auto; padding:16px; }
  .overview { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:12px; margin-bottom:16px; }
  .overview img { max-width:100%; max-height:70vh; display:block; margin:8px auto 0; border:1px solid var(--line); }
  .card { display:grid; grid-template-columns:minmax(0,380px) minmax(0,1fr); gap:16px; background:var(--card); border:1px solid var(--line); border-left:6px solid var(--line); border-radius:8px; padding:16px; margin-bottom:12px; }
  .card.st-ng { border-left-color:var(--ng); } .card.st-warn { border-left-color:var(--warn); } .card.st-ok { border-left-color:var(--ok); }
  .card.load { grid-template-columns:minmax(0,1fr); }
  .shot img { width:100%; border:1px solid var(--line); border-radius:4px; }
  .noshot { border:1px dashed var(--line); border-radius:4px; padding:24px 12px; text-align:center; color:var(--muted); font-size:13px; }
  .noshot span { font-size:11px; }
  h3 { margin:0 0 4px; font-size:16px; }
  .num { color:var(--muted); }
  .scn { display:inline-block; font-size:12px; background:#eaf0fb; color:#27457a; border-radius:4px; padding:0 8px; margin-bottom:4px; }
  .notice { background:var(--warn-bg); border:1px solid var(--line); border-radius:8px; padding:8px 12px; margin-bottom:12px; font-size:13px; }
  .notice ul { margin:4px 0 0; padding-left:20px; }
  .tag { display:inline-block; font-size:12px; font-weight:bold; padding:0 8px; border-radius:4px; vertical-align:middle; }
  .tag.ng { background:var(--ng-bg); color:var(--ng); } .tag.warn { background:var(--warn-bg); color:var(--warn); } .tag.ok { background:var(--ok-bg); color:var(--ok); }
  .meta { font-size:12px; color:var(--muted); word-break:break-all; margin-bottom:8px; }
  code { font:12px/1.4 ui-monospace, Menlo, monospace; background:#f0f2f5; padding:1px 4px; border-radius:3px; word-break:break-all; }
  .issues { margin:8px 0; padding-left:20px; }
  .issues li.ng { color:var(--ng); } .issues li.warn { color:var(--warn); }
  .ev { margin:10px 0; } .ev-name { font-weight:bold; }
  table { border-collapse:collapse; width:100%; }
  .params th, .params td, .runs th, .runs td { border-bottom:1px solid var(--line); padding:4px 8px; text-align:left; vertical-align:top; }
  .params th { font-size:12px; color:var(--muted); font-weight:normal; }
  .runs th { width:80px; white-space:nowrap; font-weight:normal; color:var(--muted); }
  .row-bad td { background:var(--ng-bg); }
  .muted { color:var(--muted); } .small { font-size:12px; } .bad { color:var(--ng); }
  details { margin-top:8px; } summary { cursor:pointer; color:var(--muted); font-size:12px; }
  pre { max-height:240px; overflow:auto; background:#f0f2f5; padding:8px; border-radius:4px; font-size:11px; }
  @media (max-width: 760px) { .card { grid-template-columns:1fr; } header { position:static; } }
</style>
</head>
<body>
<header>
  <h1>GAクリック監査レポート</h1>
  <div class="small muted"><code>${esc(config.url)}</code> ・ <b>${DEVICE_LABEL[config.device]}</b> ・ ${opts.startedAt.toLocaleString('ja-JP')} ・ ${(opts.durationMs / 1000).toFixed(1)}秒 ・ 通常モード ${config.normalRuns} 回 + 遷移停止モード 1 回 / 要素${opts.observeOnly ? ' ・ <b>ホワイトリスト未指定（パラメータは観測のみ・照合なし）</b>' : ''}</div>
  <div class="summary">
    <button class="filter on" data-f="all">すべて ${judged.length}</button>
    <button class="filter" data-f="ng">NG ${count('ng')}</button>
    <button class="filter" data-f="warn">要確認 ${count('warn')}</button>
    <button class="filter" data-f="ok">OK ${count('ok')}</button>
  </div>
</header>
<main>
  ${scenarioNotice(opts.scenarios)}
  ${skippedNotice(opts.skipped)}
  <details class="overview"><summary>ページ全体（番号＝下の各カード）</summary><img src="${img(opts.overview)}" alt="全体図"></details>
  ${(opts.scenarios ?? []).filter((x) => x.overview).map((x) => `<details class="overview"><summary>シナリオ「${esc(x.name)}」の画面（${x.targets}件）</summary><img src="${img(x.overview!)}" alt="${esc(x.name)}"></details>`).join('')}
  ${opts.pageLoad ? loadCard(opts.pageLoad) : ''}
  ${sorted.map((r) => card(r, opts.crops.get(r.target.index))).join('')}
</main>
<script>
  document.querySelectorAll('.filter').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.filter').forEach((x) => x.classList.toggle('on', x === b));
    const f = b.dataset.f;
    document.querySelectorAll('.card').forEach((c) => { c.style.display = f === 'all' || c.dataset.status === f ? '' : 'none'; });
  }));
</script>
</body>
</html>`;
}
