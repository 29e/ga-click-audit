/** ログイン状態（storageState）の絞り込み。対象サイト以外のセッション（IdP 等）を保存しない */
import type { StorageState } from './config.js';

/** 二段のSLD（co.jp など）を持つ主なTLD。簡易判定用 */
const SLD = new Set(['co', 'com', 'or', 'ne', 'ac', 'go', 'ed', 'gr', 'lg', 'org', 'net', 'gov', 'edu']);
/** ホスト名の「登録ドメイン相当」（簡易）。a.example.co.jp → example.co.jp。IP・localhost はそのまま */
export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/^\.+/, '').replace(/\.$/, '');
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':')) return h;
  const l = h.split('.');
  if (l.length <= 2) return h;
  const n = l[l.length - 1].length === 2 && SLD.has(l[l.length - 2]) ? 3 : 2;
  return l.slice(-n).join('.');
}

/** 対象サイト（と login.url・allowHosts）と同じ登録ドメインの Cookie・localStorage だけを残す（IdP 等の他サイトのセッションを保存しない） */
export function filterStorageState(state: StorageState, hosts: string[]): { state: StorageState; dropped: { cookies: number; origins: number } } {
  const keep = new Set(hosts.filter(Boolean).map(registrableDomain));
  const cookies = (state.cookies ?? []).filter((c) => keep.has(registrableDomain(c.domain)));
  const origins = (state.origins ?? []).filter((o) => { try { return keep.has(registrableDomain(new URL(o.origin).hostname)); } catch { return false; } });
  return {
    state: { ...state, cookies, origins },
    dropped: { cookies: (state.cookies ?? []).length - cookies.length, origins: (state.origins ?? []).length - origins.length },
  };
}
