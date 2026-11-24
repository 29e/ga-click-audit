/*
 * ブラウザ内で動かすコードは文字列で持つ。
 * （TSの関数を page.evaluate に渡すと、トランスパイラが差し込む補助関数がブラウザ側に無くて落ちることがあるため）
 */

/**
 * ページ読み込み前に仕込むスクリプト。
 *  - sendBeacon / fetch / XHR / 画像ピクセルによるGA4送信を「送信を呼んだ瞬間」に通知する
 *    （本文が Blob・Request のときは読み終えてから通知する）
 *    （ネットワーク監視の取りこぼしに備えた二重化。ページが閉じかけていても呼び出し自体は捕まる）
 *  - dataLayer.push をフックして gtm.click 等を通知する（GTMが push を差し替えても追従する）
 */
/** ページ内フックが読む本文の上限（runner の受け取り上限と同じ。超えたものは読まずに null） */
const MAX_BODY = 64 * 1024;

export function initScript(opts: { patterns: string[]; dataLayerName: string }): string {
  return `(() => {
  if (window.__gaAuditInstalled) return;
  window.__gaAuditInstalled = true;
  // ドキュメントごとのID。送信がクリックしたページ（SPAならURLが変わっても同じドキュメント）から出たかの判定に使う
  const docId = Math.random().toString(36).slice(2);
  window.__gaAuditDocId = docId;
  const report = (p) => { try { if (window.__gaAuditReport) window.__gaAuditReport({ ...p, docId }); } catch (e) {} };
  const patterns = ${JSON.stringify(opts.patterns)}.map((s) => new RegExp(s));
  const toAbs = (u) => { try { return new URL(String(u), location.href).href; } catch (e) { return null; } };
  const isCollect = (u) => { const a = toAbs(u); if (!a) return false; const p = new URL(a).pathname; return patterns.some((r) => r.test(p)); };
  // 本文は通信側（Playwright の postData）と同じ文字列にそろえる。同じ送信を両経路で見たときに1件にまとめるため。
  // 文字列・URLSearchParams・バイト列はその場で、Blob・Request は非同期で読む。FormData など読めないものは null
  const MAX_BODY = ${MAX_BODY};
  const decode = (b) => { try { return new TextDecoder().decode(b); } catch (e) { return null; } };
  const readBody = (b, done) => {
    try {
      if (b == null) return done(null);
      if (typeof b === 'string') return done(b);
      if (b instanceof URLSearchParams) return done(b.toString());
      if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return done(b.byteLength > MAX_BODY ? null : decode(b));
      if (typeof Blob !== 'undefined' && b instanceof Blob) {
        if (b.size > MAX_BODY) return done(null);
        return b.text().then(done, () => done(null));
      }
      if (typeof Request !== 'undefined' && b instanceof Request) return b.text().then((t) => done(t.length > MAX_BODY ? null : t), () => done(null));
    } catch (e) {}
    done(null);
  };
  const hit = (via, url, b) => readBody(b, (body) => report({ kind: 'hit', via, url, body }));

  if (navigator.sendBeacon) {
    const orig = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      try { if (isCollect(url)) hit('sendBeacon', toAbs(url), data); } catch (e) {}
      return orig(url, data);
    };
  }
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const isReq = typeof Request !== 'undefined' && input instanceof Request;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
      if (url && isCollect(url)) {
        // init.body が無ければ Request の本文。fetch が本文を読み切る前に複製しておく
        const hasInit = init && init.body != null;
        hit('fetch', toAbs(url), hasInit ? init.body : isReq && !input.bodyUsed ? input.clone() : null);
      }
    } catch (e) {}
    return origFetch.apply(this, arguments);
  };
  const xOpen = XMLHttpRequest.prototype.open;
  const xSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__gaAuditUrl = u; return xOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    try { if (this.__gaAuditUrl && isCollect(this.__gaAuditUrl)) hit('xhr', toAbs(this.__gaAuditUrl), b); } catch (e) {}
    return xSend.apply(this, arguments);
  };
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (srcDesc && srcDesc.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...srcDesc,
      set(v) { try { if (isCollect(v)) report({ kind: 'hit', via: 'img', url: toAbs(v), body: null }); } catch (e) {} return srcDesc.set.call(this, v); },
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
  // dataLayer は push を差し替えずに「読むだけ」にする。
  // GTMコンテナが複数あると各コンテナが push を順に包むので、こちらが push に手を出すと処理の連鎖を壊す。
  // 配列の増えた分を短い間隔で読み、ページが閉じる直前にも読み切る。
  const name = ${JSON.stringify(opts.dataLayerName)};
  let seenArr = null;
  let seenLen = 0;
  const drain = () => {
    const arr = window[name];
    if (!Array.isArray(arr)) return;
    if (arr !== seenArr) { seenArr = arr; seenLen = 0; }
    while (seenLen < arr.length) {
      const it = arr[seenLen++];
      try { report({ kind: 'dl', entry: summarize(it, 0) }); } catch (e) {}
    }
  };
  setInterval(drain, 50);
  addEventListener('pagehide', drain, true);
  addEventListener('beforeunload', drain, true);
  document.addEventListener('visibilitychange', drain, true);
  // クリック直後の push を取りこぼさないよう、クリックの後処理でも読む
  addEventListener('click', () => setTimeout(drain, 0), true);
})();`;
}

/** 要素のCSSパス（idで一意になればそこまで、でなければ nth-of-type でたどる）。列挙と iframe の位置取りで共通 */
const CSS_PATH_SRC = `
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
  };`;

/** iframe 要素（のハンドル）のCSSパスを返す。locator.evaluate で使う */
export const FRAME_PATH_JS = `(el) => {
  ${CSS_PATH_SRC}
  return cssPath(el);
}`;

/** クリック対象の要素を列挙する。引数: { selector, exclude, max } */
export const ENUMERATE_JS = `(args) => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
  };
  ${CSS_PATH_SRC}
  const ex = args.exclude.length ? args.exclude.join(',') : null;
  // ログアウト・サインアウトはクリックしない（保存したログイン状態がサーバー側で無効になるため）
  const LOGOUT = /log[-_ ]?out|sign[-_ ]?out|ログアウト|サインアウト/i;
  const isLogout = (el) => [el.innerText, el.getAttribute('href'), el.getAttribute('aria-label'), el.id, typeof el.className === 'string' ? el.className : '', el.value]
    .some((v) => v && LOGOUT.test(v));
  // 退会・削除・購入などの副作用が大きそうな操作もクリックしない（本番データを壊さない）
  const DANGER = /退会|解約|削除|購入|注文|確定|申し?込|delete|remove|purchase|checkout|unsubscribe|cancel[-_ ]?(account|order|subscription|membership)/i;
  const isDanger = (el) => [el.innerText, el.getAttribute('href'), el.getAttribute('aria-label'), el.id, typeof el.className === 'string' ? el.className : '', el.value]
    .some((v) => v && DANGER.test(v));
  const out = [];
  const skipped = [];
  const skip = (el, reason) => {
    if (skipped.length >= 100) return;
    skipped.push({
      reason,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.getAttribute('aria-label') || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
      href: el.getAttribute('href') || undefined,
    });
  };
  // シナリオ: 範囲(scope)があればその中だけ、なければ「初期表示にはなかった（known に無い）要素」だけを対象にする
  const known = args.known ? new Set(args.known) : null;
  const roots = args.scope ? Array.from(document.querySelectorAll(args.scope)) : [document];
  const seen = new Set();
  const candidates = [];
  for (const root of roots) for (const el of root.querySelectorAll(args.selector)) { if (!seen.has(el)) { seen.add(el); candidates.push(el); } }
  for (const el of candidates) {
    if (out.length >= args.max) break;
    if (!isVisible(el)) continue;
    if (ex && el.closest(ex)) continue;
    if (args.excludeLogout && isLogout(el)) { skip(el, 'ログアウト・サインアウトらしい'); continue; }
    if (args.excludeDangerous && isDanger(el)) { skip(el, '退会・削除・購入などらしい'); continue; }
    const r = el.getBoundingClientRect();
    const path = cssPath(el);
    if (known && !args.scope && known.has(path)) continue;
    out.push({
      selector: path,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.getAttribute('aria-label') || el.value || '').trim().replace(/\\s+/g, ' ').slice(0, 80),
      href: el.getAttribute('href') || undefined,
      linkTarget: el.getAttribute('target') || undefined,
      box: { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height },
      // ビューポート上の位置（固定表示の要素・スクロール後の撮影用）
      vbox: { x: r.left, y: r.top, width: r.width, height: r.height },
    });
  }
  return { targets: out, skipped };
}`;

/** 枠と番号の印を描く（null で消す）。引数: { marks: [{x,y,width,height,label,color}] } | null */
export const OVERLAY_JS = `(args) => {
  const old = document.getElementById('__ga_audit_overlay');
  if (old) old.remove();
  if (!args) return;
  const root = document.createElement('div');
  root.id = '__ga_audit_overlay';
  root.style.cssText = 'position:' + (args.fixed ? 'fixed' : 'absolute') + ';left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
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

/** ページが隠れた・閉じる合図を出す（gtag のたまった送信を吐き出させる） */
export const FLUSH_JS = `() => {
  try { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); } catch (e) {}
  try { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); } catch (e) {}
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
}`;

/** FLUSH_JS で隠した状態を元に戻す */
export const UNFLUSH_JS = `() => {
  try { delete document.visibilityState; } catch (e) {}
  try { delete document.hidden; } catch (e) {}
  document.dispatchEvent(new Event('visibilitychange'));
}`;

/**
 * クリックが本当にその要素に届いたかを確かめる（locator.evaluate で要素を受け取る）。
 * 押した瞬間に要素が動く（カルーセルが押されたスライドを寄せる等）と、mousedown と mouseup が別の要素に当たり、
 * click は両方の共通の親（スライドの並び全体など）で起きてリンクは開かない。Playwright のクリックは成功扱いになるので、
 * 最初の本物の click がその要素（か中身）を通ったかを __gaAuditReport で知らせる
 */
export const CLICK_PROBE_JS = `(el) => {
  try { delete window.__gaAuditClickTarget; } catch (e) {}
  if (!el) return;
  const describe = (n) => {
    if (!n || !n.tagName) return (n && n.nodeName) || '?';
    let s = n.tagName.toLowerCase();
    if (n.id) s += '#' + n.id;
    else if (typeof n.className === 'string' && n.className.trim()) s += '.' + n.className.trim().split(/\\s+/).slice(0, 2).join('.');
    return s.slice(0, 120);
  };
  const onClick = (e) => {
    if (!e.isTrusted) return;
    window.removeEventListener('click', onClick, true);
    const ok = e.composedPath().includes(el);
    try { if (window.__gaAuditReport) window.__gaAuditReport({ kind: 'clickHit', ok, on: ok ? undefined : describe(e.target), docId: window.__gaAuditDocId }); } catch (err) {}
  };
  window.addEventListener('click', onClick, true);
  // 押し始め。これより前の送信（要素が画面に入ったときの表示計測等）はクリックが原因ではない
  const presses = ['pointerdown', 'mousedown', 'touchstart'];
  const onPress = (e) => {
    if (!e.isTrusted) return;
    presses.forEach((t) => window.removeEventListener(t, onPress, true));
    try { if (window.__gaAuditReport) window.__gaAuditReport({ kind: 'press', docId: window.__gaAuditDocId }); } catch (err) {}
  };
  presses.forEach((t) => window.addEventListener(t, onPress, true));
}`;
