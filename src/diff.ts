/** 2回の実行結果（results.json）を比べる */
import type { Status, TargetResult } from './judge.js';

export interface RunResultsFile {
  url: string;
  startedAt: string;
  summary?: { ng: number; warn: number; ok: number; targets: number };
  results: TargetResult[];
}

export interface EventDiff {
  name: string;
  change: 'added' | 'removed' | 'changed';
  addedParams: string[];
  removedParams: string[];
  /** そのイベントを出した要素数（前回 → 今回） */
  count: [number, number];
}

export interface TargetChange {
  index: number;
  text: string;
  selector: string;
  before: { status: Status; events: string[] } | null;
  after: { status: Status; events: string[] } | null;
}

export interface RunDiff {
  before: { startedAt: string; summary: RunResultsFile['summary'] };
  after: { startedAt: string; summary: RunResultsFile['summary'] };
  events: EventDiff[];
  /** 状態や送信イベントが変わった要素（セレクタで突き合わせ） */
  targets: TargetChange[];
  /** 片方にしかない要素の数（記事の入れ替わり等） */
  unmatched: { onlyBefore: number; onlyAfter: number };
}

function eventStats(f: RunResultsFile) {
  const m = new Map<string, { params: Set<string>; targets: number }>();
  for (const r of f.results) {
    const names = new Set<string>();
    for (const c of r.checks) {
      const e = m.get(c.event.name) ?? { params: new Set<string>(), targets: 0 };
      for (const p of Object.keys(c.event.params)) e.params.add(p);
      m.set(c.event.name, e);
      names.add(c.event.name);
    }
    for (const n of names) m.get(n)!.targets++;
  }
  return m;
}

const eventsOf = (r: TargetResult) => [...new Set(r.checks.map((c) => c.event.name))].sort();
const RANK: Record<Status, number> = { ok: 0, warn: 1, ng: 2 };

export function diffRuns(before: RunResultsFile, after: RunResultsFile): RunDiff {
  const a = eventStats(before);
  const b = eventStats(after);
  const events: EventDiff[] = [];
  for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const x = a.get(name);
    const y = b.get(name);
    const addedParams = y ? [...y.params].filter((p) => !x?.params.has(p)).sort() : [];
    const removedParams = x ? [...x.params].filter((p) => !y?.params.has(p)).sort() : [];
    const change = !x ? 'added' : !y ? 'removed' : addedParams.length || removedParams.length ? 'changed' : null;
    if (change) events.push({ name, change, addedParams, removedParams, count: [x?.targets ?? 0, y?.targets ?? 0] });
  }

  const key = (r: TargetResult) => r.target.selector;
  const prev = new Map(before.results.map((r) => [key(r), r]));
  const targets: TargetChange[] = [];
  let matched = 0;
  for (const r of after.results) {
    const p = prev.get(key(r));
    if (!p) continue;
    matched++;
    const ev0 = eventsOf(p);
    const ev1 = eventsOf(r);
    if (p.status !== r.status || ev0.join() !== ev1.join()) {
      targets.push({
        index: r.target.index, text: r.target.text, selector: r.target.selector,
        before: { status: p.status, events: ev0 }, after: { status: r.status, events: ev1 },
      });
    }
  }
  // 悪化したものを先に
  targets.sort((x, y) => (RANK[y.after!.status] - RANK[y.before!.status]) - (RANK[x.after!.status] - RANK[x.before!.status]) || x.index - y.index);
  return {
    before: { startedAt: before.startedAt, summary: before.summary },
    after: { startedAt: after.startedAt, summary: after.summary },
    events,
    targets,
    unmatched: { onlyBefore: before.results.length - matched, onlyAfter: after.results.length - matched },
  };
}
