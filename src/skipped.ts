/** 初期表示と各シナリオで「安全のためクリックしなかった要素」を、重複を除いて1つの一覧にする */
export interface SkippedLike { reason: string; tag: string; text: string; href?: string }

export function mergeSkipped(initial: SkippedLike[] | undefined, scenarios: { skipped?: SkippedLike[] }[] | undefined): SkippedLike[] {
  const seen = new Set<string>();
  const out: SkippedLike[] = [];
  for (const x of [...(initial ?? []), ...(scenarios ?? []).flatMap((s) => s.skipped ?? [])]) {
    const key = `${x.tag}\u0000${x.text}\u0000${x.href ?? ''}\u0000${x.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
  }
  return out;
}
