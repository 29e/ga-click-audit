/**
 * 利用者が書いた正規表現を、監査対象ページが決める文字列に当てるための関数（ReDoS対策）。
 * `^(a+)+$` のようなパターンは100文字程度でも終わらなくなり、管理画面のサーバー全体が固まるので、
 * vm の実行時間制限つきで動かす（通常のパターンなら1回あたり0.1ms未満）。
 */
import vm from 'node:vm';

const ctx = vm.createContext(Object.create(null));

export class RegexTimeoutError extends Error {
  constructor(pattern: string, ms: number) { super(`正規表現 ${pattern} の判定が ${ms}ms で終わりませんでした（パターンを見直してください）`); }
}

/** pattern を s に当てる。時間切れなら RegexTimeoutError、正規表現として読めなければ SyntaxError 相当の例外を投げる */
export function regexTest(pattern: string, s: string, timeoutMs = 100): boolean {
  ctx.p = String(pattern);
  ctx.s = String(s);
  try {
    return vm.runInContext('new RegExp(p).test(s)', ctx, { timeout: timeoutMs }) === true;
  } catch (e: any) {
    if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new RegexTimeoutError(pattern, timeoutMs);
    throw new Error(String(e?.message ?? e));
  } finally {
    ctx.p = ctx.s = undefined;
  }
}

/** 試し打ちに使う文字列（よくある「終わらなくなる」入力の形） */
// 長さは、速いマシンでも「入れ子の繰り返し」なら50msを確実に超える程度（40文字で1億回級）にしてある。
// 時間制限（50ms）があるので、危ないパターンでも1回の試し打ちで止まる
const PROBES = ['a', '0', ' ', '-', '/', '.', 'x1'].flatMap((c) => [`${c.repeat(40)}!`, `${c.repeat(40)}`]);

/**
 * 保存しようとしている正規表現が、判定のときに遅くなる（ReDoS）おそれがあれば理由を返す。止めはせず警告だけ出す。
 *  - 量指定子の入れ子（`(a+)+`・`(.*)*`・`(\w+\s?)+`）
 *  - 実際に試し打ちして時間がかかる
 */
export function regexRisk(pattern: string): string | null {
  try { new RegExp(pattern); } catch { return '正規表現として読めません'; }
  if (pattern.length > 200) return '長すぎます（200文字以内を推奨）';
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(pattern)) {
    return '繰り返し（+ や *）の中にさらに繰り返しがあります（例: (a+)+）。値によっては判定が終わらなくなります';
  }
  for (const s of PROBES) {
    try { regexTest(pattern, s, 50); } catch (e) {
      if (e instanceof RegexTimeoutError) return '試しに判定したら時間がかかりました。値によっては判定が終わらなくなります';
    }
  }
  return null;
}
