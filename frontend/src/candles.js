// Candlestick chart: hand-rolled SVG. Up/down candles use the validated mark
// tokens; hairline gridlines; crosshair + OHLC readout on pointer hover and on
// ArrowLeft/Right when the wrapper is focused (the hover layer is default per
// the data-viz method). The quote board/spec list is the accessible table view
// of the same data.
//
// Phase 4 extensions (all optional, zero-config callers unchanged):
//   opts.overlays — [{kind:"sma", n:10}, …] computed from the bars' closes,
//     drawn as thin polylines; a point exists only once n bars do (no fake
//     leading values). Strokes are silver-monochrome + dash-differentiated so
//     the three lines stay distinguishable without color vision.
//   volume subgraph — renders ONLY if every bar carries a numeric `v` field;
//     current bar sources ({t,o,h,l,c}, sim and Yahoo alike) have none, so the
//     strip is honestly absent rather than fabricated.
//
// Phase 5.3 (TradingView-lite, all opt-in — markets & other callers unaffected):
//   opts.bands — {n,k} draws Bollinger bands (upper/mid/lower + subtle fill) as
//     a price-pane overlay, BEHIND the candles.
//   opts.subgraph — "rsi" | "macd" adds ONE lower pane (~22% height) below the
//     price/volume area by EXTENDING the viewBox height, so the price-pane
//     geometry (and every zero-config caller) is unchanged when it's absent.
//     The crosshair reads the subgraph value too.
//   el._chartGeom — after each render, the live bar→x / price→y / time↔x mapping
//     is stashed on the host so the chartdraw.js overlay maps to the same scale.

import { esc, formatPrice, formatVolume } from "./format.js";
import { sma, rsi, macd, bollinger } from "./indicators.js";

const PAD = { top: 14, right: 56, bottom: 26, left: 10 };

// Overlay strokes, by position in opts.overlays: brightest solid → dashed →
// dotted muted. Monochrome-friendly on the chrome theme by design.
const OVERLAY_STROKES = [
  { stroke: "var(--accent-strong)", dash: "" },
  { stroke: "var(--accent)", dash: "6 3" },
  { stroke: "var(--text-muted)", dash: "2 3" },
];

// One keyboard controller per chart host — re-renders must not stack keydown
// listeners on the same wrapper (renderCandles reruns on every range change).
const hostCtrls = new WeakMap();

function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1;
  const step0 = span / n;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || mag * 10;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) ticks.push(+v.toFixed(6));
  return ticks;
}

const fmtDate = (t) =>
  new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const fmtDateFull = (t) =>
  new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function renderCandles(el, contract, bars, { width = 720, height = 340, overlays = [], bands = null, subgraph = null } = {}) {
  const w = width, h = height;
  const iw = w - PAD.left - PAD.right;
  const ih = h - PAD.top - PAD.bottom;

  // Volume subgraph is data-driven: only when EVERY bar carries a numeric v.
  // Neither the sim nor the Yahoo daily bars do today — no strip, no fakery.
  const hasVol = bars.length > 0 && bars.every((b) => Number.isFinite(b.v));
  const volH = hasVol ? Math.round(ih * 0.18) : 0;
  const ihp = ih - (hasVol ? volH + 8 : 0); // price-pane height

  const lo = Math.min(...bars.map((b) => b.l));
  const hi = Math.max(...bars.map((b) => b.h));
  const span = hi - lo || 1;
  const y = (v) => PAD.top + ihp - ((v - lo) / span) * ihp;
  const slot = iw / bars.length;
  const bw = Math.max(2, Math.min(9, slot - 2)); // thin bodies, 2px surface gap
  const x = (i) => PAD.left + i * slot + slot / 2;

  const closes = bars.map((b) => b.c);
  const priceBottom = PAD.top + ihp;   // bottom of the price plot area
  const chartBottom = PAD.top + ih;    // bottom of price + volume

  // Lower subgraph (RSI or MACD) is appended BELOW the price/volume area by
  // extending the viewBox height, so nothing above it moves — zero-config
  // callers get a byte-identical price pane.
  const sub = subgraph === "rsi" || subgraph === "macd" ? subgraph : null;
  const subGap = sub ? 10 : 0;
  const subH = sub ? Math.round(ih * 0.22) : 0;
  const subTop = sub ? chartBottom + subGap : 0;
  const subBottom = sub ? subTop + subH : 0;
  const H = sub ? subBottom + 22 : h;  // extra band for the date axis under the subgraph
  const dateY = sub ? subBottom + 15 : h - 8;

  // Build an SVG path from an indicator array, skipping leading nulls (a point
  // exists only once the indicator does).
  const pathFrom = (arr, mapY) => {
    let d = "", started = false;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] == null) continue;
      d += `${started ? "L" : "M"}${x(i).toFixed(1)} ${mapY(arr[i]).toFixed(1)} `;
      started = true;
    }
    return d.trim();
  };

  const ticks = niceTicks(lo, hi);
  const grid = ticks.map((v) => // safe: numeric geometry + formatPrice
    `<line x1="${PAD.left}" x2="${w - PAD.right}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--gridline)" stroke-width="1"/>
     <text x="${w - PAD.right + 8}" y="${(y(v) + 4).toFixed(1)}" font-size="11" fill="var(--text-muted)" font-family="var(--font-num)">${formatPrice(contract, v)}</text>`
  ).join("");

  // ~6 date labels
  const dateEvery = Math.max(1, Math.round(bars.length / 6));
  const dates = bars.map((b, i) =>
    i % dateEvery === 0
      ? `<text x="${x(i).toFixed(1)}" y="${dateY}" font-size="11" fill="var(--text-muted)" text-anchor="middle" font-family="var(--font-num)">${fmtDate(b.t)}</text>` // safe: numeric geometry + Intl date
      : ""
  ).join("");

  const candles = bars.map((b, i) => {
    const up = b.c >= b.o;
    const col = up ? "var(--up-mark)" : "var(--down-mark)";
    const cx = x(i);
    const top = y(Math.max(b.o, b.c));
    const bot = y(Math.min(b.o, b.c));
    const bh = Math.max(1.5, bot - top);
    // safe: numeric candle geometry (template below)
    return `<g>
      <line x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${y(b.h).toFixed(1)}" y2="${y(b.l).toFixed(1)}" stroke="${col}" stroke-width="1.5"/>
      <rect x="${(cx - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw}" height="${bh.toFixed(1)}" rx="1" fill="${col}"/>
    </g>`;
  }).join("");

  // Bollinger bands — price-pane overlay drawn BEHIND the candles. Upper/lower
  // are dashed hairlines, mid is a differentiated dash, with a subtle fill
  // between the bands. Warm-up nulls are skipped (bands start at bar n−1).
  let bbG = "";
  if (bands) {
    const bn = bands.n || 20, bk = bands.k || 2;
    const bb = bollinger(closes, bn, bk);
    const upPts = [], loPts = [], midPts = [];
    for (let i = 0; i < closes.length; i++) {
      if (bb.upper[i] == null) continue;
      upPts.push(`${x(i).toFixed(1)} ${y(bb.upper[i]).toFixed(1)}`);
      loPts.push(`${x(i).toFixed(1)} ${y(bb.lower[i]).toFixed(1)}`);
      midPts.push(`${x(i).toFixed(1)} ${y(bb.mid[i]).toFixed(1)}`);
    }
    if (upPts.length > 1) {
      const fillD = `M${upPts.join(" L")} L${loPts.slice().reverse().join(" L")} Z`; // safe: numeric band geometry (this + template below)
      bbG = `
      <path d="${fillD}" fill="var(--accent-soft)" stroke="none"/>
      <path d="M${upPts.join(" L")}" fill="none" stroke="var(--text-secondary)" stroke-width="1" stroke-dasharray="3 3" opacity="0.75"/>
      <path d="M${loPts.join(" L")}" fill="none" stroke="var(--text-secondary)" stroke-width="1" stroke-dasharray="3 3" opacity="0.75"/>
      <path d="M${midPts.join(" L")}" fill="none" stroke="var(--accent)" stroke-width="1.2" stroke-dasharray="5 3" opacity="0.85"/>`;
    }
  }

  // SMA overlays — computed via indicators.sma(); the polyline STARTS at bar n−1
  // (no leading segment invented from a partial window).
  const overlayLines = overlays.filter((o) => o.kind === "sma" && o.n > 0).slice(0, 3).map((o, k) => {
    const d = pathFrom(sma(closes, o.n), y);
    if (!d) return ""; // fewer than n bars in range — draw nothing
    const st = OVERLAY_STROKES[k % OVERLAY_STROKES.length];
    return `<path d="${d}" fill="none" stroke="${st.stroke}" stroke-width="1.5" stroke-linejoin="round"${st.dash ? ` stroke-dasharray="${st.dash}"` : ""} opacity="0.95"/>`; // safe: numeric path + fixed stroke consts
  }).join("");

  // Lower subgraph: RSI (0–100 with 30/70 guides) OR MACD (histogram + macd/
  // signal lines). subReader(i) feeds the crosshair the subgraph value.
  let subG = "";
  let subReader = null;
  if (sub === "rsi") {
    const arr = rsi(closes, 14);
    const ry = (v) => subTop + subH - (Math.max(0, Math.min(100, v)) / 100) * subH;
    const guide = (v) => // safe: numeric RSI guide geometry
      `<line x1="${PAD.left}" x2="${w - PAD.right}" y1="${ry(v).toFixed(1)}" y2="${ry(v).toFixed(1)}" stroke="var(--gridline)" stroke-width="1"${v === 50 ? ` opacity="0.6"` : ` stroke-dasharray="3 3"`}/>
       <text x="${w - PAD.right + 8}" y="${(ry(v) + 4).toFixed(1)}" font-size="10" fill="var(--text-muted)" font-family="var(--font-num)">${v}</text>`;
    subG = // safe: numeric RSI pane geometry (template below)
    `
      <rect x="${PAD.left}" y="${subTop.toFixed(1)}" width="${iw.toFixed(1)}" height="${subH}" fill="var(--surface-2)" opacity="0.45"/>
      ${guide(70)}${guide(50)}${guide(30)}
      <path d="${pathFrom(arr, ry)}" fill="none" stroke="var(--accent-strong)" stroke-width="1.4" stroke-linejoin="round"/>
      <text x="${PAD.left + 2}" y="${(subTop + 12).toFixed(1)}" font-size="10.5" fill="var(--text-muted)" font-family="var(--font-num)">RSI 14</text>`;
    subReader = (i) => arr[i] == null ? null : `RSI ${arr[i].toFixed(1)}`;
  } else if (sub === "macd") {
    const { macd: m, signal: s, hist: hst } = macd(closes, 12, 26, 9);
    const finite = [...m, ...s, ...hst].filter((v) => Number.isFinite(v));
    const mlo = Math.min(0, ...finite), mhi = Math.max(0, ...finite);
    const mspan = mhi - mlo || 1;
    const my = (v) => subTop + subH - ((v - mlo) / mspan) * subH;
    const zeroY = my(0);
    const histBars = hst.map((v, i) => v == null ? "" : // safe: numeric MACD bars
      `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${Math.min(zeroY, my(v)).toFixed(1)}" width="${bw}" height="${Math.max(1, Math.abs(my(v) - zeroY)).toFixed(1)}" fill="${v >= 0 ? "var(--up-mark)" : "var(--down-mark)"}" opacity="0.5"/>`).join("");
    subG = // safe: numeric MACD pane geometry (template below)
    `
      <rect x="${PAD.left}" y="${subTop.toFixed(1)}" width="${iw.toFixed(1)}" height="${subH}" fill="var(--surface-2)" opacity="0.45"/>
      ${histBars}
      <line x1="${PAD.left}" x2="${w - PAD.right}" y1="${zeroY.toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="4 3"/>
      <path d="${pathFrom(m, my)}" fill="none" stroke="var(--accent-strong)" stroke-width="1.4" stroke-linejoin="round"/>
      <path d="${pathFrom(s, my)}" fill="none" stroke="var(--accent)" stroke-width="1.2" stroke-dasharray="5 3" stroke-linejoin="round"/>
      <text x="${PAD.left + 2}" y="${(subTop + 12).toFixed(1)}" font-size="10.5" fill="var(--text-muted)" font-family="var(--font-num)">MACD 12·26·9</text>`;
    subReader = (i) => m[i] == null ? null
      : `MACD ${m[i].toFixed(2)}${s[i] != null ? ` · sig ${s[i].toFixed(2)}` : ""}`;
  }

  // Volume strip under the price pane (only when bars carry v — see above).
  let volume = "";
  if (hasVol) {
    const vmax = Math.max(...bars.map((b) => b.v)) || 1;
    const vy0 = PAD.top + ihp + 8;
    volume = bars.map((b, i) => {
      const vh = Math.max(1, (b.v / vmax) * volH);
      const col = b.c >= b.o ? "var(--up-mark)" : "var(--down-mark)";
      return `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(vy0 + volH - vh).toFixed(1)}" width="${bw}" height="${vh.toFixed(1)}" fill="${col}" opacity="0.55"/>`; // safe: numeric volume bars
    }).join("");
  }

  const lastBar = bars[bars.length - 1];
  const lastY = y(lastBar.c); // safe: numeric last-price marker (template below)
  const lastLabel = `
    <line x1="${PAD.left}" x2="${w - PAD.right}" y1="${lastY.toFixed(1)}" y2="${lastY.toFixed(1)}" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="none" opacity="0.9"/>
    <rect x="${w - PAD.right + 2}" y="${(lastY - 10).toFixed(1)}" width="${PAD.right - 4}" height="20" rx="4" fill="var(--surface-3)" stroke="var(--border-strong)"/>
    <text x="${w - PAD.right + (PAD.right - 4) / 2 + 2}" y="${(lastY + 4).toFixed(1)}" font-size="11" font-weight="600" fill="var(--text-primary)" text-anchor="middle" font-family="var(--font-num)">${formatPrice(contract, lastBar.c)}</text>`;

  const summary = `${esc(contract.name)} ${esc(contract.month)}: ${bars.length} daily bars from ${esc(fmtDateFull(bars[0].t))} to ${esc(fmtDateFull(lastBar.t))}, close ${formatPrice(contract, lastBar.c)} ${esc(contract.unit)}, range ${formatPrice(contract, lo)}–${formatPrice(contract, hi)}.`;

  // safe: SVG scene — numeric viewport/crosshair geometry composing the audited templates above
  el.innerHTML = `
    <svg viewBox="0 0 ${w} ${H}" role="img" aria-label="${summary}">
      ${grid}${dates}${bbG}${volume}${candles}${overlayLines}${subG}${lastLabel}
      <line id="xhair" x1="0" x2="0" y1="${PAD.top}" y2="${sub ? subBottom : PAD.top + ih}" stroke="var(--border-strong)" stroke-width="1" opacity="0"/>
      <line id="yhair" x1="${PAD.left}" x2="${w - PAD.right}" y1="0" y2="0" stroke="var(--border-strong)" stroke-width="1" opacity="0"/>
    </svg>
    <div class="chart-tip" role="status"></div>`;

  const svg = el.querySelector("svg");
  const tip = el.querySelector(".chart-tip");
  const xhair = el.querySelector("#xhair");
  const yhair = el.querySelector("#yhair");

  // Bar↔pixel mapping, stashed for the chartdraw.js overlay so its trendlines /
  // horizontal levels land on the exact same scale the candles use. Time↔x is
  // index-spaced (matching the candle x), so drawings survive range changes.
  const times = bars.map((b) => b.t);
  const timeToX = (t) => {
    if (bars.length === 1) return x(0);
    const last = times.length - 1;
    if (t <= times[0]) { const dt = times[1] - times[0] || 1; return PAD.left + (0.5 + (t - times[0]) / dt) * slot; }
    if (t >= times[last]) { const dt = times[last] - times[last - 1] || 1; return PAD.left + (0.5 + last + (t - times[last]) / dt) * slot; }
    let a = 0, b = last;
    while (b - a > 1) { const mid = (a + b) >> 1; if (times[mid] <= t) a = mid; else b = mid; }
    const dt = times[b] - times[a] || 1;
    return PAD.left + (0.5 + a + (t - times[a]) / dt) * slot;
  };
  const xToTime = (vx) => {
    const f = (vx - PAD.left) / slot - 0.5;
    const last = times.length - 1;
    if (bars.length === 1) return times[0];
    if (f <= 0) { const dt = times[1] - times[0] || 1; return times[0] + f * dt; }
    if (f >= last) { const dt = times[last] - times[last - 1] || 1; return times[last] + (f - last) * dt; }
    const i = Math.floor(f);
    return times[i] + (f - i) * (times[i + 1] - times[i]);
  };
  el._chartGeom = {
    w, h: H,
    plot: { x0: PAD.left, y0: PAD.top, x1: w - PAD.right, y1: priceBottom },
    priceToY: (p) => y(p),
    yToPrice: (vy) => lo + ((priceBottom - vy) / ihp) * span,
    timeToX, xToTime,
    domainLo: lo, domainHi: hi,
  };

  // The OHLC readout chip is PINNED top-left (stable read point for both
  // pointer and keyboard inspection) — it no longer chases the pointer.
  tip.style.left = "14px";
  tip.style.top = "12px";
  tip.style.right = "auto";

  let hoverI = null;
  function setCrosshair(i) {
    const b = bars[i];
    if (!b) return;
    hoverI = i;
    const cx = x(i).toFixed(1);
    const cy = y(b.c).toFixed(1);
    xhair.setAttribute("x1", cx);
    xhair.setAttribute("x2", cx);
    xhair.setAttribute("opacity", "1");
    yhair.setAttribute("y1", cy);
    yhair.setAttribute("y2", cy);
    yhair.setAttribute("opacity", "1");
    const subTxt = subReader ? subReader(i) : null;
    tip.innerHTML = `<span class="tip-date">${esc(fmtDateFull(b.t))}</span>
      O ${formatPrice(contract, b.o)} · H ${formatPrice(contract, b.h)}<br>
      L ${formatPrice(contract, b.l)} · C <b>${formatPrice(contract, b.c)}</b>${hasVol ? `<br>V ${formatVolume(b.v)}` : ""}${subTxt ? `<br>${/* safe: toFixed text from subReader */ subTxt}` : ""}`;
    tip.style.opacity = "1";
  }
  function clearCrosshair() {
    hoverI = null;
    tip.style.opacity = "0";
    xhair.setAttribute("opacity", "0");
    yhair.setAttribute("opacity", "0");
  }

  svg.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const sx = ((ev.clientX - rect.left) / rect.width) * w;
    setCrosshair(Math.max(0, Math.min(bars.length - 1, Math.floor((sx - PAD.left) / slot))));
  });
  svg.addEventListener("pointerleave", clearCrosshair);

  // Keyboard inspection: focus the wrapper, ArrowLeft/Right walk the bars.
  // Listeners hang on a per-host AbortController so re-renders never stack.
  el.tabIndex = 0;
  el.setAttribute("aria-label", "Price chart, use arrow keys to inspect bars");
  hostCtrls.get(el)?.abort();
  const ctrl = new AbortController();
  hostCtrls.set(el, ctrl);
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    const step = ev.key === "ArrowRight" ? 1 : -1;
    setCrosshair(hoverI == null ? bars.length - 1 : Math.max(0, Math.min(bars.length - 1, hoverI + step)));
  }, { signal: ctrl.signal });
  el.addEventListener("blur", clearCrosshair, { signal: ctrl.signal });
}
