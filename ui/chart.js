// 実行ごとの判定件数の推移（積み上げ縦棒）。
// 状態の色は予約された状態色（NG=critical / 要確認=warning / OK=good）。凡例・ツールチップには文字とアイコンを添え、色だけで区別させない。
import { h, fmtDate, DEVICE, devOf } from './lib.js';

const ORDER = [['ok', 'OK'], ['warn', '要確認'], ['ng', 'NG']]; // 下から OK → 要確認 → NG

export function trendChart(runs, { onSelect } = {}) {
  const data = runs.filter((r) => r.status === 'done' && r.summary);
  if (data.length < 2) return h('div', { class: 'chart-empty muted' }, data.length ? '実行が2回以上になると推移を表示します' : 'まだ完了した実行がありません');
  const W = 640, H = 200, PAD_L = 34, PAD_R = 8, PAD_T = 10, PAD_B = 26;
  const max = Math.max(...data.map((r) => r.summary.targets || r.summary.ng + r.summary.warn + r.summary.ok), 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const iw = W - PAD_L - PAD_R, ih = H - PAD_T - PAD_B;
  const slot = iw / data.length;
  const bw = Math.max(6, Math.min(28, slot * 0.6));
  const y = (v) => PAD_T + ih - (v / top) * ih;

  // 同じ日の実行ばかりなら時刻、日をまたぐなら日付を目盛りにする
  const days = new Set(data.map((r) => new Date(r.startedAt).toDateString()));
  const xLabel = (s) => (days.size === 1
    ? new Date(s).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : new Date(s).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }));
  const tip = h('div', { class: 'chart-tip', role: 'status' });
  const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': '実行ごとの判定件数の推移' });
  // 目盛り（控えめな横線）
  for (let v = 0; v <= top; v += step) {
    svg.append(h('line', { x1: PAD_L, x2: W - PAD_R, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }));
    svg.append(h('text', { x: PAD_L - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }, v));
  }
  data.forEach((r, i) => {
    const cx = PAD_L + slot * i + slot / 2;
    const g = h('g', { class: 'bar', tabindex: 0, 'aria-label': `${fmtDate(r.startedAt)} NG ${r.summary.ng} 要確認 ${r.summary.warn} OK ${r.summary.ok}` });
    let acc = 0;
    const segs = ORDER.map(([k]) => [k, r.summary[k]]).filter(([, v]) => v > 0);
    segs.forEach(([k, v], j) => {
      const y0 = y(acc), y1 = y(acc + v);
      acc += v;
      const isTop = j === segs.length - 1;
      // 積み上げの境目は2pxの隙間、データ端（最上段）だけ角丸
      const hgt = Math.max(0, y0 - y1 - (isTop ? 0 : 2));
      g.append(h('path', { d: roundedTop(cx - bw / 2, y1, bw, hgt, isTop ? Math.min(4, bw / 2, hgt) : 0), class: `seg seg-${k}` }));
    });
    // ホバー用の当たり判定（棒より広く）
    g.append(h('rect', { x: PAD_L + slot * i, y: PAD_T, width: slot, height: ih, class: 'hit' }));
    if (i === 0 || i === data.length - 1 || data.length <= 8 || i % Math.ceil(data.length / 6) === 0) {
      svg.append(h('text', { x: cx, y: H - 8, class: 'tick', 'text-anchor': 'middle' }, xLabel(r.startedAt)));
    }
    const show = () => {
      g.classList.add('on');
      tip.replaceChildren(
        h('div', { class: 'tip-head' }, fmtDate(r.startedAt), ' ・ ', DEVICE[devOf(r)]),
        ...[['ng', 'NG'], ['warn', '要確認'], ['ok', 'OK']].map(([k, l]) => h('div', { class: 'tip-row' }, h('span', { class: `key key-${k}` }), l, h('b', {}, r.summary[k]))));
      const left = ((cx / W) * 100);
      tip.style.left = `${left}%`;
      tip.classList.toggle('flip', left > 70);
      tip.classList.add('show');
    };
    const hide = () => { g.classList.remove('on'); tip.classList.remove('show'); };
    g.addEventListener('mouseenter', show);
    g.addEventListener('focus', show);
    g.addEventListener('mouseleave', hide);
    g.addEventListener('blur', hide);
    if (onSelect) {
      g.addEventListener('click', () => onSelect(r));
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSelect(r); });
    }
    svg.append(g);
  });
  const legend = h('div', { class: 'legend' }, [['ng', 'NG'], ['warn', '要確認'], ['ok', 'OK']].map(([k, l]) => h('span', {}, h('span', { class: `key key-${k}` }), l)));
  return h('div', { class: 'chart-wrap' }, legend, h('div', { class: 'chart-box' }, svg, tip));
}

/** 小さな推移（一覧カード用）。NG件数を棒で */
export function miniTrend(runs) {
  const data = runs.filter((r) => r.status === 'done' && r.summary).slice(-12);
  if (!data.length) return null;
  const max = Math.max(...data.map((r) => r.summary.ng + r.summary.warn), 1);
  const W = 120, H = 28, bw = 6, gap = (W - bw * 12) / 11;
  const svg = h('svg', { viewBox: `0 0 ${W} ${H}`, class: 'mini', 'aria-hidden': 'true' });
  data.forEach((r, i) => {
    const x = W - (data.length - i) * (bw + gap) + gap;
    const ng = r.summary.ng, wn = r.summary.warn;
    const hn = (ng / max) * (H - 2), hw = (wn / max) * (H - 2);
    if (!ng && !wn) svg.append(h('rect', { x, y: H - 2, width: bw, height: 2, rx: 1, class: 'seg-ok' }));
    if (wn) svg.append(h('rect', { x, y: H - hw, width: bw, height: Math.max(hw - (ng ? 1 : 0), 1), rx: 1.5, class: 'seg-warn' }));
    if (ng) svg.append(h('rect', { x, y: H - hw - hn, width: bw, height: Math.max(hn - 1, 1), rx: 1.5, class: 'seg-ng' }));
  });
  return svg;
}

function niceStep(max) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) || p * 10;
}
function roundedTop(x, y, w, hgt, r) {
  if (hgt <= 0) return '';
  if (!r) return `M${x},${y}h${w}v${hgt}h${-w}z`;
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}z`;
}
