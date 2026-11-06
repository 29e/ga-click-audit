/** GA4 Measurement Protocol (/g/collect) のリクエストをイベント単位に分解する */

export interface ParsedEvent {
  name: string;
  params: Record<string, string | number>;
  userProps: Record<string, string | number>;
  /** dl: 送信元ページのURL */
  pageUrl?: string;
  measurementId?: string;
  /** _s: ヒットの連番（同じ送信を複数宛先に送ったものの名寄せに使う） */
  hitSeq?: string;
}

/**
 * gtag は 1 回の POST に複数イベントを詰めることがある（本文が1行1イベント）。
 * URLのクエリが共通部分、本文の各行がイベント固有部分なので、行ごとに重ねて読む。
 */
export function parseCollect(url: string, body: string | null | undefined): ParsedEvent[] {
  // ページ内フックから来た値は信用できない。文字列以外は空として扱い、例外は投げない
  if (typeof url !== 'string') return [];
  if (typeof body !== 'string') body = '';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  const lines = body.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const chunks = lines.length ? lines : [''];
  const out: ParsedEvent[] = [];
  for (const line of chunks) {
    const merged = new URLSearchParams(u.search);
    for (const [k, v] of new URLSearchParams(line)) merged.set(k, v);
    const name = merged.get('en');
    if (!name) continue;
    const params: ParsedEvent['params'] = {};
    const userProps: ParsedEvent['userProps'] = {};
    for (const [k, v] of merged) {
      if (k.startsWith('ep.')) params[k.slice(3)] = v;
      else if (k.startsWith('epn.')) params[k.slice(4)] = Number(v);
      else if (k.startsWith('up.')) userProps[k.slice(3)] = v;
      else if (k.startsWith('upn.')) userProps[k.slice(4)] = Number(v);
    }
    out.push({ name, params, userProps, pageUrl: merged.get('dl') ?? undefined, measurementId: merged.get('tid') ?? undefined, hitSeq: merged.get('_s') ?? undefined });
  }
  return out;
}
