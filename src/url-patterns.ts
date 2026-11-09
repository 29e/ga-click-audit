/**
 * 巡回で集めたURLを「同じ作り（テンプレート）のページ」ごとのパターンにまとめる。
 *
 *   /news/123, /news/456          → /news/:num        （数字・ID・日付・ハッシュらしい部分）
 *   /blog/hello, /blog/world, …   → /blog/*            （同じ階層に同じ形の兄弟が minVariants 個以上）
 *
 * 兄弟をまとめるときは、開いたページの「作りの指紋」（要素のタグ・クラスの集合）も比べ、
 * 作りの違うページ（/about と /contact など）はまとめない。
 * どれか1ページを監査すれば同じパターンの他のページも同じ要素・同じタグの動きになる、という前提で、
 * パターンごとに代表のURLを1つ選ぶ。
 */

/** 計測用・広告用で、ページの中身を変えないクエリ */
const TRACKING_PARAM = /^(utm_[a-z]+|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|yclid|msclkid|twclid|ttclid|li_fat_id|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|igshid|srsltid)$/i;

export interface NormalizeOptions {
  /** true: クエリを全部無視する（?page=2 なども同じページとみなす） */
  ignoreQuery?: boolean;
}

/** 比べるためのURL: #以降と計測用のクエリを落とし、クエリはキー順に並べる */
export function normalizeUrl(raw: string, opts: NormalizeOptions = {}): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  u.username = '';
  u.password = '';
  if (opts.ignoreQuery) u.search = '';
  else {
    const kept = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    u.search = kept.length ? `?${new URLSearchParams(kept)}` : '';
  }
  return u.href;
}

// ---------------- パスの1区切りの分類 ----------------

export type Placeholder = ':num' | ':date' | ':uuid' | ':hash' | ':id';
export const PLACEHOLDERS: readonly string[] = [':num', ':date', ':uuid', ':hash', ':id'];
/** 兄弟をまとめた区切り */
export const WILDCARD = '*';

/** ページを表す拡張子（.html 等）。:num.html のように残す */
const PAGE_EXT = /^(.+?)(\.(?:s?html?|php\d?|aspx?|jsp|cgi|do))$/i;

function classifyStem(s: string): Placeholder | null {
  if (/^\d+$/.test(s)) return /^(19|20)\d{6}$/.test(s) ? ':date' : ':num';
  if (/^\d{4}[-_]\d{1,2}([-_]\d{1,2})?$/.test(s)) return ':date';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return ':uuid';
  if (/^[0-9a-f]{12,}$/i.test(s) && /\d/.test(s) && /[a-f]/i.test(s)) return ':hash';
  // 数字を3つ以上含む英数字（p12345, item_0042, abc-2024-001 など）
  if ((s.match(/\d/g)?.length ?? 0) >= 3 && /^[\w.~-]+$/.test(s)) return ':id';
  return null;
}

/** パスの1区切りが「中身ごとに変わる値」らしければ、その種類（:num など。拡張子つきは :num.html）を返す */
export function classifySegment(seg: string): string | null {
  const m = seg.match(PAGE_EXT);
  const stem = m ? m[1] : seg;
  const ph = classifyStem(stem);
  return ph ? `${ph}${m ? m[2].toLowerCase() : ''}` : null;
}

const isVariable = (tok: string) => tok === WILDCARD || PLACEHOLDERS.some((p) => tok.startsWith(p));

/** パスを区切りに分ける（空の区切り＝末尾の / は捨てる。/news/ と /news は同じページとみなす） */
export function pathSegments(pathname: string): string[] {
  return pathname.split('/').filter((s) => s !== '');
}

const tokenOf = (seg: string) => classifySegment(seg) ?? seg;

const queryKeys = (u: URL) => [...new Set([...u.searchParams.keys()])].sort();

// ---------------- 作りの指紋 ----------------

/**
 * 2つのページの作りがどれくらい似ているか（0〜1）。
 * 全ページに共通の要素（ヘッダー・フッター等）は common に入れて除く（入れないと、どのページも似て見える）
 */
export function similarity(a: Set<string>, b: Set<string>, common: Set<string>): number {
  let inter = 0, union = 0;
  const seen = new Set<string>();
  for (const t of a) { if (common.has(t)) continue; seen.add(t); union++; if (b.has(t)) inter++; }
  for (const t of b) { if (common.has(t) || seen.has(t)) continue; union++; }
  return union === 0 ? 1 : inter / union;
}

/** 開いたページのうち share 以上に出てくる要素（サイト共通の枠） */
export function commonTokens(fps: Set<string>[], share = 0.8): Set<string> {
  const out = new Set<string>();
  if (fps.length < 5) return out; // 少ないと「共通」を決められない
  const df = new Map<string, number>();
  for (const fp of fps) for (const t of fp) df.set(t, (df.get(t) ?? 0) + 1);
  for (const [t, n] of df) if (n / fps.length >= share) out.add(t);
  return out;
}

// ---------------- パターンへのまとめ ----------------

export interface PatternPage {
  /** normalizeUrl 済みのURL */
  url: string;
  depth: number;
  visited: boolean;
  title?: string;
  /** クリック対象の数（targets.selector に当たる要素数） */
  targets?: number;
  /** 作りの指紋（要素の「タグ.クラス」の集合） */
  fingerprint?: Set<string>;
}

export interface PatternOptions {
  /** 同じ階層にこの数以上の同じ形の兄弟があれば * にまとめる（既定 5） */
  minVariants?: number;
  /** 作りがこれ以上似ていれば同じテンプレートとみなす（0〜1。既定 0.5） */
  similarity?: number;
  /** 渡すと、URL → 属するパターン（UrlPattern.pattern）を入れて返す */
  assign?: Map<string, string>;
}

export interface UrlPattern {
  /** https://example.com */
  origin: string;
  /** 表示用のパターン（例: /news/:num, /blog/*, /search?q=*） */
  pattern: string;
  /** パスの区切り（固定の文字 / :num 等 / *） */
  tokens: string[];
  /** クエリのキー（値は問わない） */
  query: string[];
  /** 見つけたページ数 */
  pages: number;
  /** 開いたページ数 */
  visited: number;
  /** 監査に使う代表のURL（開いたページのうちクリック対象が最も多いもの。開いていなければ最初に見つけたもの） */
  representative: string;
  title?: string;
  /** 代表のページのクリック対象の数 */
  targets?: number;
  /** 例（最大5件。開いたページが先） */
  samples: string[];
  /** トップからのリンクの深さ（最小） */
  depth: number;
  /** 開いたページどうしの作りがばらついている（別のテンプレートが混ざっているかもしれない） */
  mixed: boolean;
}

interface TrieNode {
  children: Map<string, TrieNode>;
  /** ここで終わるページ */
  ends: PatternPage[];
}
const newNode = (): TrieNode => ({ children: new Map(), ends: [] });

function mergeInto(dst: TrieNode, src: TrieNode) {
  dst.ends.push(...src.ends);
  for (const [k, c] of src.children) {
    const d = dst.children.get(k);
    if (d) mergeInto(d, c); else dst.children.set(k, c);
  }
}

/** 部分木の形（固定の文字も含む）。同じ形の兄弟だけをまとめる（/news と /products のように中身の違う区画をまとめない） */
function shape(n: TrieNode): string {
  const kids = [...n.children.entries()].map(([k, c]) => `${k}(${shape(c)})`).sort();
  return `${n.ends.length ? 'E' : ''}[${kids.join(',')}]`;
}

/** 部分木の入口のページ（作りの比較に使う）: その区切りで終わる開いたページ、なければ下の階層の開いたページ */
function probePage(n: TrieNode): PatternPage | undefined {
  const own = n.ends.find((p) => p.fingerprint);
  if (own) return own;
  for (const c of n.children.values()) { const p = probePage(c); if (p) return p; }
  return undefined;
}

export function extractPatterns(pages: PatternPage[], opts: PatternOptions = {}): UrlPattern[] {
  const minVariants = Math.max(2, opts.minVariants ?? 5);
  const threshold = opts.similarity ?? 0.5;
  const common = commonTokens(pages.filter((p) => p.fingerprint).map((p) => p.fingerprint!));
  const sim = (a: PatternPage, b: PatternPage) => similarity(a.fingerprint!, b.fingerprint!, common);

  // オリジンごとに木を作る
  const roots = new Map<string, TrieNode>();
  for (const p of pages) {
    const u = new URL(p.url);
    let node: TrieNode | undefined = roots.get(u.origin);
    if (!node) roots.set(u.origin, node = newNode());
    for (const seg of pathSegments(u.pathname)) {
      const tok = tokenOf(seg);
      let next: TrieNode | undefined = node.children.get(tok);
      if (!next) node.children.set(tok, next = newNode());
      node = next;
    }
    node.ends.push(p);
  }

  const generalize = (node: TrieNode) => {
    for (const c of node.children.values()) generalize(c);
    const literals = [...node.children.entries()].filter(([k]) => !isVariable(k));
    if (literals.length < minVariants) return;
    const byShape = new Map<string, [string, TrieNode][]>();
    for (const e of literals) {
      const s = shape(e[1]);
      byShape.set(s, [...(byShape.get(s) ?? []), e]);
    }
    let group = [...byShape.values()].filter((g) => g.length >= minVariants).flat();
    if (group.length < minVariants) return;

    // 開いたページの作りが似ているものだけをまとめる（いちばん大きい群＋開いていないもの）
    const known = group.map((e) => ({ e, p: probePage(e[1]) })).filter((x) => x.p);
    if (known.length >= 2) {
      const clusters: { seed: PatternPage; members: typeof known }[] = [];
      for (const k of known) {
        const c = clusters.find((cl) => sim(cl.seed, k.p!) >= threshold);
        if (c) c.members.push(k); else clusters.push({ seed: k.p!, members: [k] });
      }
      const biggest = clusters.reduce((a, b) => (b.members.length > a.members.length ? b : a));
      // 開いたページがみな別々の作り（/about, /contact, /privacy …）ならまとめない
      if (biggest.members.length < 2 || biggest.members.length * 2 < known.length) return;
      const out = new Set(known.filter((k) => !biggest.members.includes(k)).map((k) => k.e[0]));
      group = group.filter(([k]) => !out.has(k));
      if (group.length < minVariants) return;
    }
    const star = node.children.get(WILDCARD) ?? newNode();
    for (const [k, c] of group) { node.children.delete(k); mergeInto(star, c); }
    node.children.set(WILDCARD, star);
    generalize(star); // まとめた結果、下の階層にも同じ形の兄弟がそろうことがある
  };

  const out: UrlPattern[] = [];
  const walk = (origin: string, node: TrieNode, tokens: string[]) => {
    // クエリのキーの組み合わせごとに別のパターンにする（/news と /news?page=* は別）
    const byQuery = new Map<string, PatternPage[]>();
    for (const p of node.ends) {
      const k = queryKeys(new URL(p.url)).join('&');
      byQuery.set(k, [...(byQuery.get(k) ?? []), p]);
    }
    for (const [qk, list] of byQuery) {
      const pat = summarize(origin, tokens, qk ? qk.split('&') : [], list, sim, threshold);
      out.push(pat);
      if (opts.assign) for (const p of list) opts.assign.set(p.url, pat.pattern);
    }
    for (const [k, c] of node.children) walk(origin, c, [...tokens, k]);
  };
  for (const [origin, root] of roots) {
    generalize(root);
    walk(origin, root, []);
  }
  // パスの順に並べる（/news・/news/:num・/news?page=* のように、同じ区画のパターンが並ぶ）
  return out.sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0));
}

const displaySeg = (tok: string) => { try { return decodeURIComponent(tok); } catch { return tok; } };

export function patternString(tokens: string[], query: string[]): string {
  return `/${tokens.map(displaySeg).join('/')}${query.length ? `?${query.map((k) => `${k}=*`).join('&')}` : ''}`;
}

function summarize(origin: string, tokens: string[], query: string[], list: PatternPage[], sim: (a: PatternPage, b: PatternPage) => number, threshold: number): UrlPattern {
  const visited = list.filter((p) => p.visited);
  // 代表: 開いたページのうちクリック対象が最も多いもの（多くの要素を確かめられる）。同じなら浅いもの
  const rep = [...visited].sort((a, b) => (b.targets ?? 0) - (a.targets ?? 0) || a.depth - b.depth)[0]
    ?? [...list].sort((a, b) => a.depth - b.depth)[0];
  const withFp = visited.filter((p) => p.fingerprint);
  const mixed = withFp.length >= 2 && withFp.some((p) => p !== rep && rep.fingerprint && sim(rep, p) < threshold);
  const samples = [...visited, ...list.filter((p) => !p.visited)].slice(0, 5).map((p) => p.url);
  return {
    origin,
    pattern: patternString(tokens, query),
    tokens, query,
    pages: list.length,
    visited: visited.length,
    representative: rep.url,
    title: rep.title,
    targets: rep.visited ? rep.targets : undefined,
    samples,
    depth: Math.min(...list.map((p) => p.depth)),
    mixed,
  };
}

/** URL がパターンに当てはまるか（既存の設定がどのパターンを監査しているかを調べる） */
export function matchesPattern(p: Pick<UrlPattern, 'origin' | 'tokens' | 'query'>, url: string, opts: NormalizeOptions = {}): boolean {
  const n = normalizeUrl(url, opts);
  if (!n) return false;
  const u = new URL(n);
  if (u.origin !== p.origin) return false;
  const segs = pathSegments(u.pathname);
  if (segs.length !== p.tokens.length) return false;
  for (let i = 0; i < segs.length; i++) {
    const t = p.tokens[i];
    if (t === WILDCARD) continue;
    if (isVariable(t)) { if (classifySegment(segs[i]) !== t) return false; continue; }
    if (segs[i] !== t) return false;
  }
  return queryKeys(u).join('&') === p.query.join('&');
}

// ---------------- 巡回中の「形」（同じ形のページを開きすぎないため） ----------------

/**
 * 巡回中に、URLがどのパターンになりそうかを手早く求める。
 * 数字などの区切りは :num 等に、最後の区切りは同じ階層に minVariants 個以上の兄弟があれば * にする。
 * 作りの比較はしない（巡回の順番を決めるだけなので粗くてよい）
 */
export interface ShapeParts { prefix: string; last: string; q: string }

export class ShapeIndex {
  private kids = new Map<string, Set<string>>();
  constructor(private minVariants = 5) {}

  add(url: string) {
    const u = new URL(url);
    const segs = pathSegments(u.pathname);
    if (!segs.length) return;
    const tok = tokenOf(segs[segs.length - 1]);
    if (isVariable(tok)) return;
    const prefix = this.prefixOf(u.origin, segs);
    let set = this.kids.get(prefix);
    if (!set) this.kids.set(prefix, set = new Set());
    if (set.size < 10_000) set.add(tok);
  }

  /** 最後の区切りより前（数字などは :num 等にする。兄弟の数ではまとめない） */
  private prefixOf(origin: string, segs: string[]) {
    return origin + segs.slice(0, -1).map((s) => `/${tokenOf(s)}`).join('');
  }

  /** URLを形の計算に使う部分に分ける（巡回中に何度も計算するので、URLごとに1回だけ） */
  partsOf(url: string): ShapeParts {
    const u = new URL(url);
    const segs = pathSegments(u.pathname);
    const q = `?${queryKeys(u).join('&')}`;
    if (!segs.length) return { prefix: u.origin, last: '', q };
    return { prefix: this.prefixOf(u.origin, segs), last: tokenOf(segs[segs.length - 1]), q };
  }

  /**
   * shape: 形の文字列 / byCardinality: 最後の区切りを兄弟の数で * にした（作りの違うページが混ざりうる）。
   * 兄弟の数でまとめるのは最後の区切りだけにする（/news と /products のような区画を同じ形にしない）
   */
  shapeOf(x: string | ShapeParts): { shape: string; byCardinality: boolean } {
    const { prefix, last, q } = typeof x === 'string' ? this.partsOf(x) : x;
    if (!last) return { shape: `${prefix}/${q}`, byCardinality: false };
    const many = !isVariable(last) && (this.kids.get(prefix)?.size ?? 0) >= this.minVariants;
    return { shape: `${prefix}/${many ? WILDCARD : last}${q}`, byCardinality: many };
  }
}
