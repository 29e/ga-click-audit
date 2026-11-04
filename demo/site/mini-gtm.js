// デモ用の「GTMもどき」。本物のGTM/gtagは読み込まず、同じ形のdataLayerとGA4送信を再現する。
//   - クリックのたびに gtm.click / gtm.linkClick を dataLayer に積む（GTMのクリックリスナー相当）
//   - data-ga-event を持つ要素なら GA4 形式で /g/collect に送る（GA4イベントタグ相当）
//   - data-ga-delay: タグ発火の遅延(ms)。遷移リンクで遅延があると送信前にページが閉じる
//   - data-ga-times + data-ga-batch: 1回のPOSTに複数イベントを詰める（GA4のバッチ送信）
(function () {
  var dl = (window.dataLayer = window.dataLayer || []);
  var seq = 0;
  function base(en) {
    seq++;
    return new URLSearchParams({ en: en, _s: String(seq) });
  }
  function addParams(q, params) {
    Object.keys(params).forEach(function (k) {
      var v = params[k];
      q.set((typeof v === 'number' ? 'epn.' : 'ep.') + k, String(v));
    });
    return q;
  }
  function shared() {
    return new URLSearchParams({ v: '2', tid: 'G-DEMO000000', cid: '1234567890.1700000000', dl: location.href, dt: document.title });
  }
  function send(lines) {
    if (lines.length === 1) {
      var q = shared();
      lines[0].forEach(function (v, k) { q.set(k, v); });
      navigator.sendBeacon('/g/collect?' + q.toString());
    } else {
      navigator.sendBeacon('/g/collect?' + shared().toString(), lines.map(function (l) { return l.toString(); }).join('\n'));
    }
  }

  send([base('page_view')]);

  document.addEventListener('click', function (e) {
    var el = e.target.closest('a,button,[role=button]') || e.target;
    dl.push({ event: el.closest('a') ? 'gtm.linkClick' : 'gtm.click', 'gtm.element': el, 'gtm.elementText': (el.innerText || '').trim() });
    var t = el.closest('[data-ga-event]');
    if (!t) return;
    var params = JSON.parse(t.getAttribute('data-ga-params') || '{}');
    var delay = Number(t.getAttribute('data-ga-delay') || 0);
    var times = Number(t.getAttribute('data-ga-times') || 1);
    var fire = function () {
      var lines = [];
      for (var i = 0; i < times; i++) lines.push(addParams(base(t.getAttribute('data-ga-event')), params));
      if (t.hasAttribute('data-ga-batch')) send(lines);
      else lines.forEach(function (l) { send([l]); });
    };
    delay ? setTimeout(fire, delay) : fire();
  }, true);
})();
