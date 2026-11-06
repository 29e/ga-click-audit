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
