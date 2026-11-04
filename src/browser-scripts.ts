/*
 * ブラウザ内で動かすコードは文字列で持つ。
 * （TSの関数を page.evaluate に渡すと、トランスパイラが差し込む補助関数がブラウザ側に無くて落ちることがあるため）
 */

/**
 * ページ読み込み前に仕込むスクリプト。
 *  - sendBeacon / fetch / XHR / 画像ピクセルによるGA4送信を「送信を呼んだ瞬間」に通知する
 *    （ネットワーク監視の取りこぼしに備えた二重化。ページが閉じかけていても呼び出し自体は捕まる）
 *  - dataLayer.push をフックして gtm.click 等を通知する（GTMが push を差し替えても追従する）
 */
export function initScript(opts: { patterns: string[]; dataLayerName: string }): string {
  return `(() => {
  if (window.__gaAuditInstalled) return;
  window.__gaAuditInstalled = true;
  const report = (p) => { try { if (window.__gaAuditReport) window.__gaAuditReport(p); } catch (e) {} };
  const patterns = ${JSON.stringify(opts.patterns)}.map((s) => new RegExp(s));
  const toAbs = (u) => { try { return new URL(String(u), location.href).href; } catch (e) { return null; } };
  const isCollect = (u) => { const a = toAbs(u); if (!a) return false; const p = new URL(a).pathname; return patterns.some((r) => r.test(p)); };
  const bodyStr = (b) => (typeof b === 'string' ? b : b instanceof URLSearchParams ? b.toString() : null);

  if (navigator.sendBeacon) {
    const orig = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      if (isCollect(url)) report({ kind: 'hit', via: 'sendBeacon', url: toAbs(url), body: bodyStr(data) });
      return orig(url, data);
    };
  }
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
    if (url && isCollect(url)) report({ kind: 'hit', via: 'fetch', url: toAbs(url), body: bodyStr(init && init.body) });
    return origFetch.apply(this, arguments);
  };
  const xOpen = XMLHttpRequest.prototype.open;
  const xSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__gaAuditUrl = u; return xOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    if (this.__gaAuditUrl && isCollect(this.__gaAuditUrl)) report({ kind: 'hit', via: 'xhr', url: toAbs(this.__gaAuditUrl), body: bodyStr(b) });
    return xSend.apply(this, arguments);
  };
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (srcDesc && srcDesc.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...srcDesc,
      set(v) { if (isCollect(v)) report({ kind: 'hit', via: 'img', url: toAbs(v), body: null }); return srcDesc.set.call(this, v); },
    });
  }

  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || undefined,
    className: typeof el.className === 'string' && el.className ? el.className : undefined,
    text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
    href: el.getAttribute && el.getAttribute('href') || undefined,
  });
  const summarize = (v, depth) => {
    if (v instanceof Element) return { __element: describe(v) };
    if (typeof v === 'function') return '[function]';
    if (!v || typeof v !== 'object') return v;
    if (depth > 4) return '[...]';
    if (Object.prototype.toString.call(v) === '[object Arguments]') v = Array.from(v);
    if (Array.isArray(v)) return v.slice(0, 30).map((x) => summarize(x, depth + 1));
    const o = {};
    for (const k of Object.keys(v).slice(0, 60)) { try { o[k] = summarize(v[k], depth + 1); } catch (e) {} }
    return o;
  };
  const wrapPush = (arr) => {
    if (!Array.isArray(arr) || arr.__gaAuditWrapped) return;
    Object.defineProperty(arr, '__gaAuditWrapped', { value: true });
    let current = arr.push;
    let inPush = false;
    const ours = function (...items) {
      // GTMは元の push を保存して自分の push から呼び直すので、再入時は素の push で積むだけにする
      if (inPush) return Array.prototype.push.apply(this, items);
      inPush = true;
      try {
        for (const it of items) report({ kind: 'dl', entry: summarize(it, 0) });
        return current.apply(this, items);
      } finally { inPush = false; }
    };
    Object.defineProperty(arr, 'push', { configurable: true, get() { return ours; }, set(fn) { current = fn; } });
  };
  const name = ${JSON.stringify(opts.dataLayerName)};
  let dl = Array.isArray(window[name]) ? window[name] : [];
  wrapPush(dl);
  Object.defineProperty(window, name, {
    configurable: true,
    get() { return dl; },
    set(v) {
      if (Array.isArray(v) && v !== dl) { for (const it of v) report({ kind: 'dl', entry: summarize(it, 0) }); wrapPush(v); }
      dl = v;
    },
  });
})();`;
}

/** クリック対象の要素を列挙する。引数: { selector, exclude, max } */
export const ENUMERATE_JS = `(args) => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
  };
  const isUnique = (sel) => { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } };
  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id && isUnique('#' + CSS.escape(cur.id))) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const ex = args.exclude.length ? args.exclude.join(',') : null;
  const out = [];
  for (const el of document.querySelectorAll(args.selector)) {
    if (out.length >= args.max) break;
    if (!isVisible(el)) continue;
    if (ex && el.closest(ex)) continue;
    const r = el.getBoundingClientRect();
    out.push({
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.getAttribute('aria-label') || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
      href: el.getAttribute('href') || undefined,
      linkTarget: el.getAttribute('target') || undefined,
      box: { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height },
    });
  }
  return out;
}`;

/** 枠と番号の印を描く（null で消す）。引数: { marks: [{x,y,width,height,label,color}] } | null */
export const OVERLAY_JS = `(args) => {
  const old = document.getElementById('__ga_audit_overlay');
  if (old) old.remove();
  if (!args) return;
  const root = document.createElement('div');
  root.id = '__ga_audit_overlay';
  root.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  for (const m of args.marks) {
    const b = document.createElement('div');
    b.style.cssText = 'position:absolute;box-sizing:border-box;border:3px solid ' + m.color + ';border-radius:4px;box-shadow:0 0 0 2px rgba(255,255,255,.8);'
      + 'left:' + (m.x - 4) + 'px;top:' + (m.y - 4) + 'px;width:' + (m.width + 8) + 'px;height:' + (m.height + 8) + 'px;';
    const l = document.createElement('div');
    l.textContent = m.label;
    l.style.cssText = 'position:absolute;background:' + m.color + ';color:#fff;font:bold 13px/20px sans-serif;padding:0 6px;border-radius:3px;white-space:nowrap;'
      + 'left:' + (m.x - 4) + 'px;top:' + Math.max(0, m.y - 26) + 'px;';
    root.append(b, l);
  }
  document.documentElement.appendChild(root);
}`;

export const PAGE_SIZE_JS = `() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })`;
