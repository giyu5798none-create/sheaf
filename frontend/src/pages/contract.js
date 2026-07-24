import { contracts, bySymbol, dailyBars, news, liveSymbols, specsFor } from "../data.js";
import { formatPrice, formatChange, formatPct, formatVolume, direction, arrowSvg, esc, newsAgo } from "../format.js";
import { renderCandles } from "../candles.js";
import { createDrawLayer } from "../chartdraw.js";
import { pageSignal } from "../router.js";
import { createAlert, removeAlert, alertsFor } from "../alerts.js";
import { failedBars, hydrateBars, getJSON } from "../live.js";
import { tier, isLoggedIn, org } from "../auth.js";
import { toggleStar, isOrgStarred, toggleOrgStar } from "../watchlist.js";
import { starBtnHtml, syncStars } from "../components.js";
import { proBadge, proLockCard, openUpgradeDialog } from "../paywall.js";
import { migrateKey } from "../storage.js";

const RANGES = [
  { key: "7D", days: 5 },
  { key: "1M", days: 22 },
  { key: "3M", days: 64 },
  { key: "6M", days: 128 },
  { key: "1Y", days: 260 },
];

// SMA toggle state — in-page persistence ONLY (survives redraws and contract
// switches within the session, never written to storage).
const SMA_PERIODS = [10, 20, 50];
const smaOn = new Set();

// "2026-07-14" → "Jul 14" (optionally with year for the left edge of a long
// series). Parsed at local midnight so the printed day never shifts by TZ.
function cotDate(iso, withYear) {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(+d)) return esc(iso); // iso is server data
  return d.toLocaleDateString("en-US", withYear ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" });
}

// Managed-money net → "net long 11k" / "net short 42k" (contracts, not $).
function netLabel(v) {
  const abs = Math.abs(v);
  const q = abs >= 1000 ? `${Math.round(abs / 1000)}k` : String(abs);
  return `${v < 0 ? "net short" : "net long"} ${q}`;
}

const impactTag = (impact) => {
  if (!impact) return ""; // real items carry no fabricated directional tag
  const label = impact === "bull" ? "Bullish" : impact === "bear" ? "Bearish" : "Neutral";
  const cls = impact === "bull" ? "bull" : impact === "bear" ? "bear" : "neutral";
  const arrow = impact === "bull" ? arrowSvg("up") : impact === "bear" ? arrowSvg("down") : arrowSvg("flat");
  return `<span class="tag ${cls}">${arrow}${label}</span>`;
};

// "Price alert" side panel (Pro sets levels here; free sees the nudge).
// The page sits behind the auth guard, so only free-vs-pro matters.
const alertPanelHtml = (c) => {
  if (tier() !== "pro") {
    return `
        <section class="panel alert-panel" aria-labelledby="alert-title">
          <div class="panel-head"><h2 id="alert-title">Price alert</h2>${proBadge()}</div>
          <div class="alert-body">
            ${proLockCard("alerts")}
          </div>
        </section>`;
  }
  return `
        <section class="panel alert-panel" aria-labelledby="alert-title">
          <div class="panel-head"><h2 id="alert-title">Price alert</h2>${proBadge()}</div>
          <div class="alert-body">
            <form class="alert-form" id="alert-page-form">
              <div class="al-line">
                <div class="seg" role="group" aria-label="Direction">
                  <button type="button" data-op="above" aria-pressed="true">Above</button>
                  <button type="button" data-op="below" aria-pressed="false">Below</button>
                </div>
                <input type="number" name="threshold" step="${esc(c.tick)}" value="${esc(c.last)}" required aria-label="Price level" />
              </div>
              <div class="al-line"><span class="al-hint"></span><button type="submit" class="btn-gold al-arm" id="alert-arm-btn">Arm alert</button></div>
              <p class="al-err" hidden></p>
            </form>
            <div id="alert-armed-list"></div>
          </div>
        </section>`;
};

// Advanced chart tools row (Pro): indicator toggles (RSI/MACD share one
// subgraph slot · Bollinger) + the drawing toolbar. Free users see the exact
// same controls, DISABLED, with a PRO chip + an inline upgrade nudge — the base
// chart (candles + SMA + crosshair + PNG) stays free above this row.
function advToolsHtml(pro, st) {
  const dis = pro ? "" : ` disabled aria-disabled="true"`;
  const indBtn = (id, label, on) => `<button type="button" class="ct-btn" data-ind="${esc(id)}" aria-pressed="${on ? "true" : "false"}"${/* safe: fixed disabled-attr fragment */ dis}>${esc(label)}</button>`;
  const toolBtn = (id, label, on) => `<button type="button" class="ct-btn dt-btn" data-tool="${esc(id)}" aria-pressed="${on ? "true" : "false"}"${/* safe: fixed disabled-attr fragment */ dis}>${esc(label)}</button>`;
  return `
        <div class="chart-tools chart-tools-adv${pro ? "" : " is-locked"}" id="chart-tools-adv" role="group" aria-label="Advanced chart tools (Pro)">
          <span class="cta-cluster" id="ind-group" role="group" aria-label="Indicators">
            ${indBtn("rsi", "RSI", st.sub === "rsi")}
            ${indBtn("macd", "MACD", st.sub === "macd")}
            ${indBtn("bands", "Bollinger", st.bands)}
          </span>
          <span class="cta-div" aria-hidden="true"></span>
          <span class="cta-cluster draw-toolbar" id="draw-toolbar" role="group" aria-label="Drawing tools">
            ${toolBtn("cursor", "Cursor", true)}
            ${toolBtn("trend", "Trendline", false)}
            ${toolBtn("hline", "H-Line", false)}
            <button type="button" class="ct-btn" data-draw-clear${dis}>Clear</button>
          </span>
          ${pro ? "" : `${proBadge()}<a class="adv-nudge" href="#/upgrade?feature=charts" data-upsell-charts>Unlock advanced tools</a>`}
        </div>`;
}

// Related-intelligence list body — esc() everything, real GDELT text is untrusted.
const intelHtml = (related) => related.length ? related.map((n) => `
  <article class="news-item">
    <h3 class="headline">${esc(n.h)}</h3>
    <div class="meta">${impactTag(n.impact)}${n.region ? `<span class="tag plain">${esc(n.region)}</span>` : ""}<span>${esc(n.src || "—")} · ${newsAgo(n)} ago</span></div>
  </article>`).join("") : `<p class="panel-note" style="padding-bottom:16px">No tagged headlines for this contract today.</p>`;

// Org "desk list" toggle chip — the shared-watchlist analogue of the personal
// star, rendered only for org members (org()). The aria-label is constant;
// state rides aria-pressed AND the visible label (+ / ✓), so color is never the
// only channel. Wired to the parallel org store in watchlist.js.
function deskChipHtml(sym) {
  const on = isOrgStarred(sym);
  return `<button type="button" class="qh-desk-chip${on ? " on" : ""}" data-desk-chip="${esc(sym)}" aria-pressed="${on ? "true" : "false"}" aria-label="Toggle ${esc(sym)} on the shared desk list">${on ? "✓ On desk list" : "+ Add to desk list"}</button>`;
}

export function render(el, { symbol }) {
  const c = bySymbol((symbol || "").toUpperCase());
  if (!c) { location.hash = "#/markets"; return; }
  const spec = specsFor(c.symbol); // static reference specs (null-safe: unknown symbols just omit the rows)
  const dir = direction(c.chg);
  let all = dailyBars(c.symbol); // reassigned if real bars arrive (gf:data)
  // n.commodity guard is load-bearing: real items may be untagged (null).
  const relatedOf = () => news.filter((n) => n.commodity && (c.name.toLowerCase().includes(n.commodity.toLowerCase()) || n.commodity.toLowerCase().includes(c.name.split(" ")[0].toLowerCase())));

  const idx = contracts.indexOf(c);
  const prev = contracts[(idx - 1 + contracts.length) % contracts.length];
  const next = contracts[(idx + 1) % contracts.length];

  // PRO gating: advanced indicators + drawing tools + saved views are Pro-only.
  // The base chart (candles + SMA + crosshair + PNG) is free for everyone.
  const pro = tier() === "pro";

  // Saved view (Pro): per-symbol {range, SMA set, Bollinger, subgraph} restored
  // on return. Free users always get the default view — nothing persisted.
  const viewKey = migrateKey(localStorage, `view-${c.symbol}`);
  const loadView = () => { if (!pro) return null; try { return JSON.parse(localStorage.getItem(viewKey) || "null"); } catch { return null; } };
  const saveView = () => { if (!pro) return; try { localStorage.setItem(viewKey, JSON.stringify({ days: curDays, sma: [...smaOn], bands: bandsOn, sub: subgraph })); } catch { /* private mode */ } };

  let curDays = 64;      // default 3M range
  let bandsOn = false;   // Bollinger overlay
  let subgraph = null;   // "rsi" | "macd" | null — the single subgraph slot
  const view = loadView();
  if (view) {
    if (RANGES.some((r) => r.days === view.days)) curDays = view.days;
    if (Array.isArray(view.sma)) { smaOn.clear(); view.sma.forEach((n) => SMA_PERIODS.includes(n) && smaOn.add(n)); }
    bandsOn = !!view.bands;
    subgraph = view.sub === "rsi" || view.sub === "macd" ? view.sub : null;
  }

  el.innerHTML = `
    <nav class="crumbs" aria-label="Breadcrumb">
      <a href="#/markets">Markets</a>
      <span aria-hidden="true">/</span>
      <span>${esc(c.symbol)} · ${esc(c.name)}</span>
      <div class="pager">
        <a href="#/contract/${esc(prev.symbol)}" aria-label="Previous contract, ${esc(prev.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>${esc(prev.symbol)}
        </a>
        <a href="#/contract/${esc(next.symbol)}" aria-label="Next contract, ${esc(next.name)}">
          ${esc(next.symbol)}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </a>
      </div>
    </nav>

    <div class="grid-main">
      <div class="chart-col">
      <section class="panel chart-panel" id="chart-panel" aria-labelledby="chart-title">
        <div class="panel-head">
          <h2 id="chart-title">Daily price</h2>
          <div class="seg" id="range-seg" role="group" aria-label="Chart range">
            ${RANGES.map((r) => `<button type="button" data-days="${esc(r.days)}" aria-pressed="${r.days === curDays}">${esc(r.key)}</button>`).join("")}
          </div>
        </div>
        <div class="chart-tools" id="chart-tools" role="group" aria-label="Chart tools">
          ${SMA_PERIODS.map((n) => `<button type="button" class="ct-btn" data-sma="${esc(n)}" aria-pressed="${smaOn.has(n) ? "true" : "false"}">SMA ${esc(n)}</button>`).join("")}
          <button type="button" class="ct-btn ct-right" id="fs-btn" aria-pressed="false">⛶ Fullscreen</button>
          <button type="button" class="ct-btn" id="png-btn" aria-label="Download chart as PNG">PNG</button>
        </div>
${advToolsHtml(pro, { sub: subgraph, bands: bandsOn })}
        <div class="chart-chip" id="bars-chip" hidden role="status">
          <span>live history unavailable — showing simulated bars</span>
          <button type="button" class="cc-retry">Retry</button>
        </div>
        <div class="ohlc-strip" id="ohlc-strip"></div>
        <div class="chart-wrap" id="chart"></div>
      </section>

      <section class="panel" id="curve-panel" hidden aria-labelledby="curve-title">
        <div class="panel-head">
          <h2 id="curve-title">Forward curve</h2>
          <div class="curve-tags">
            <span class="microlabel" id="curve-shape"></span>
            <span class="microlabel">delayed feed</span>
          </div>
        </div>
        <div class="chart-wrap" id="curve-chart"></div>
      </section>

      <section class="panel" id="cot-panel" hidden aria-labelledby="cot-title">
        <div class="panel-head">
          <h2 id="cot-title">Managed money (CFTC)</h2>
          <span class="microlabel">weekly · futures only</span>
        </div>
        <div class="cot-strip"><span class="cot-latest" id="cot-latest"></span></div>
        <div class="chart-wrap" id="cot-chart"></div>
      </section>
      </div>

      <div class="side-col">
        <section class="quote-hero" aria-label="${esc(c.name)} quote">
          <span class="microlabel">${esc(c.exchange)}${c.month ? ` · ${esc(c.month)} contract` : " · continuous front month"}</span>
          <p class="qh-name">${esc(c.name)}${isLoggedIn() ? starBtnHtml(c.symbol, "qh-star") : ""}${org() ? deskChipHtml(c.symbol) : ""}</p>
          <p class="qh-price" data-live-price>${formatPrice(c, c.last)}<span class="qh-unit">${esc(c.unit)}</span></p>
          <div class="qh-meta">
            <span class="pill ${dir === "up" ? "pill-up" : dir === "down" ? "pill-down" : "pill-glass"}" data-live-pill>${arrowSvg(dir)}${formatChange(c, c.chg)} · ${formatPct(c.pct)}</span>
            <span class="pill pill-glass">Prev settle ${formatPrice(c, c.prevSettle)}</span>
          </div>
        </section>
${alertPanelHtml(c)}
        <section class="panel" aria-labelledby="spec-title">
          <div class="panel-head"><h2 id="spec-title">Contract specs</h2></div>
          <dl class="spec-list">
            <div class="spec-row"><dt>Exchange</dt><dd>${esc(c.exchange)}</dd></div>
            <div class="spec-row"><dt>Delivery month</dt><dd>${c.month ? esc(c.month) : "— (continuous front month)"}</dd></div>
            ${spec ? `<div class="spec-row"><dt>Contract size</dt><dd>${esc(spec.size)}</dd></div>` : ""}
            <div class="spec-row"><dt>Quote unit</dt><dd>${esc(c.unit)}</dd></div>
            <div class="spec-row"><dt>Minimum tick</dt><dd>${esc(c.tick)} ${c.unit.includes("¢") ? "¢" : esc(c.unit.replace(/^[^A-Za-z€$]+/, ""))}</dd></div>
            ${spec ? `<div class="spec-row"><dt>Tick value</dt><dd>${esc(spec.tickValue)}</dd></div>
            <div class="spec-row"><dt>Trading hours</dt><dd>${esc(spec.hours)}</dd></div>` : ""}
            <div class="spec-row"><dt>Day volume</dt><dd>${formatVolume(c.volume)}</dd></div>
            <div class="spec-row"><dt>Open interest</dt><dd>${formatVolume(c.oi)}</dd></div>
          </dl>
          ${spec ? `<p class="panel-note">Size, tick value &amp; hours are static hand-checked reference data (≈ = approximate). No margins or expiries — those change on exchange schedules we don't track.</p>` : ""}
        </section>

        <section class="panel" aria-labelledby="intel-title">
          <div class="panel-head"><h2 id="intel-title">Related intelligence</h2></div>
          <div class="news-list">
            ${intelHtml(relatedOf())}
          </div>
        </section>
      </div>
    </div>`;

  const chartEl = el.querySelector("#chart");
  const strip = el.querySelector("#ohlc-strip");
  const seg = el.querySelector("#range-seg");

  // Drawing overlay (Pro only) — maps to the same scale via chartEl._chartGeom.
  const drawLayer = pro ? createDrawLayer(chartEl, {
    symbol: c.symbol,
    getGeometry: () => chartEl._chartGeom,
    formatValue: (v) => formatPrice(c, v),
    signal: pageSignal(),
  }) : null;

  function draw(days) {
    const bars = all.slice(-days);
    renderCandles(chartEl, c, bars, {
      overlays: SMA_PERIODS.filter((n) => smaOn.has(n)).map((n) => ({ kind: "sma", n })),
      bands: pro && bandsOn ? { n: 20, k: 2 } : null,
      subgraph: pro ? subgraph : null,
    });
    const first = bars[0], lastB = bars[bars.length - 1];
    const rangeChg = lastB.c - first.o;
    const rDir = direction(rangeChg);
    strip.innerHTML = `
      <span>O <b>${formatPrice(c, first.o)}</b></span>
      <span>H <b>${formatPrice(c, Math.max(...bars.map((b) => b.h)))}</b></span>
      <span>L <b>${formatPrice(c, Math.min(...bars.map((b) => b.l)))}</b></span>
      <span>C <b>${formatPrice(c, lastB.c)}</b></span>
      <span class="delta ${rDir}" style="display:inline-flex;align-items:center;gap:4px">${arrowSvg(rDir)}${formatChange(c, rangeChg)} over range</span>`;
    if (drawLayer) drawLayer.redraw(); // re-project drawings onto the fresh geometry
  }

  seg.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button");
    if (!btn) return;
    seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
    curDays = +btn.dataset.days;
    saveView();
    draw(curDays);
  });

  draw(curDays);

  // SMA toggle row — multi-select, aria-pressed, redraw in place (FREE). State
  // lives in module scope; saveView() persists it only for Pro (no-op for free).
  el.querySelector("#chart-tools").addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-sma]");
    if (!b) return;
    const n = +b.dataset.sma;
    if (smaOn.has(n)) smaOn.delete(n); else smaOn.add(n);
    b.setAttribute("aria-pressed", String(smaOn.has(n)));
    saveView();
    draw(curDays);
  }, { signal: pageSignal() });

  // Advanced tools (PRO only): indicator toggles + drawing toolbar. Free users
  // get the locked row + a charts-scoped upgrade dialog (see the else below).
  if (pro) {
    const advTools = el.querySelector("#chart-tools-adv");
    advTools.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-draw-clear]")) { drawLayer.clearAll(); return; }
      const t = ev.target.closest("[data-tool]");
      if (t) {
        drawLayer.setTool(t.dataset.tool);
        advTools.querySelectorAll("[data-tool]").forEach((x) => x.setAttribute("aria-pressed", String(x === t)));
        return;
      }
      const ind = ev.target.closest("[data-ind]");
      if (!ind) return;
      const kind = ind.dataset.ind;
      if (kind === "bands") {
        bandsOn = !bandsOn;
        ind.setAttribute("aria-pressed", String(bandsOn));
      } else { // rsi / macd share the single subgraph slot — toggle-exclusive
        subgraph = subgraph === kind ? null : kind;
        advTools.querySelectorAll("[data-ind='rsi'],[data-ind='macd']").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.ind === subgraph)));
      }
      saveView();
      draw(curDays);
    }, { signal: pageSignal() });
  } else {
    // Free tier: clicking anywhere in the locked advanced row (the disabled
    // controls read-only, or the "Unlock advanced tools" affordance) opens the
    // shared charts upgrade dialog in place. The nudge is a real link to
    // #/upgrade?feature=charts, so keyboard + no-JS both still work.
    el.querySelector("#chart-tools-adv").addEventListener("click", (ev) => {
      ev.preventDefault();
      openUpgradeDialog("charts");
    }, { signal: pageSignal() });
  }

  // Fullscreen: native requestFullscreen on the chart panel, with a class-based
  // fixed-overlay fallback (.chart-fs). Native Esc handling is the browser's;
  // the fallback listens for Escape itself.
  const chartPanel = el.querySelector("#chart-panel");
  const fsBtn = el.querySelector("#fs-btn");
  const paintFs = () => fsBtn.setAttribute("aria-pressed",
    String(document.fullscreenElement === chartPanel || chartPanel.classList.contains("chart-fs")));
  fsBtn.addEventListener("click", () => {
    if (document.fullscreenElement === chartPanel) {
      document.exitFullscreen();
    } else if (chartPanel.classList.contains("chart-fs")) {
      chartPanel.classList.remove("chart-fs");
      paintFs();
    } else if (chartPanel.requestFullscreen) {
      chartPanel.requestFullscreen().then(paintFs).catch(() => { chartPanel.classList.add("chart-fs"); paintFs(); });
    } else {
      chartPanel.classList.add("chart-fs");
      paintFs();
    }
  }, { signal: pageSignal() });
  document.addEventListener("fullscreenchange", paintFs, { signal: pageSignal() });
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && chartPanel.classList.contains("chart-fs")) {
      chartPanel.classList.remove("chart-fs");
      paintFs();
    }
  }, { signal: pageSignal() });

  // PNG export: the chart is SVG, so rasterize — serialize with the CSS-token
  // var() references resolved (an <img> can't see the page's custom props),
  // paint onto a 2x canvas over the panel surface, then toBlob → download.
  el.querySelector("#png-btn").addEventListener("click", () => {
    const svg = chartEl.querySelector("svg");
    if (!svg) return;
    const cs = getComputedStyle(svg);
    const xml = new XMLSerializer().serializeToString(svg)
      .replace(/var\((--[\w-]+)\)/g, (_, name) => (cs.getPropertyValue(name).trim() || "#888").replace(/"/g, "'"));
    const vb = svg.viewBox.baseVal;
    const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = vb.width * 2;
      canvas.height = vb.height * 2;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = cs.getPropertyValue("--surface-1").trim() || "#0c0c0d";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${c.symbol}-chart.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      }, "image/png");
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  }, { signal: pageSignal() });

  // Forward curve + COT positioning — grain roots only. Both panels start
  // hidden and only unhide on good data: the backend 404s non-grain roots and
  // network failures reject, so non-grain contracts simply never show them.
  // live.js-style guard: zero fetches over file://.
  if (location.protocol !== "file:") {
    getJSON(`/api/curve/${c.symbol}`).then(paintCurve).catch(() => {});
    getJSON(`/api/cot/${c.symbol}`).then(paintCot).catch(() => {});
  }

  function paintCurve(data) {
    const panel = el.querySelector("#curve-panel");
    if (!panel) return; // page navigated away mid-fetch
    const pts = (data.chain || []).filter((m) => m.last != null);
    if (pts.length < 2) return; // no drawable curve — stay hidden
    const carry = pts[pts.length - 1].last > pts[0].last;
    el.querySelector("#curve-shape").textContent = carry ? "carry ↗" : "inverted ↘";
    const w = 640, h = 170, pad = { top: 30, right: 30, bottom: 30, left: 30 };
    const iw = w - pad.left - pad.right, ih = h - pad.top - pad.bottom;
    const lo = Math.min(...pts.map((p) => p.last)), hi = Math.max(...pts.map((p) => p.last));
    const span = hi - lo || 1;
    const px = (i) => pad.left + (i / (pts.length - 1)) * iw;
    const py = (v) => pad.top + ih - ((v - lo) / span) * ih;
    const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${px(i).toFixed(1)} ${py(p.last).toFixed(1)}`).join(" ");
    const nodes = pts.map((p, i) => `
      <circle cx="${px(i).toFixed(1)}" cy="${py(p.last).toFixed(1)}" r="5" fill="var(--surface-1)"/>
      <circle cx="${px(i).toFixed(1)}" cy="${py(p.last).toFixed(1)}" r="3" fill="var(--accent-strong)"/>
      <text x="${px(i).toFixed(1)}" y="${(py(p.last) - 12).toFixed(1)}" font-size="10.5" fill="var(--text-secondary)" text-anchor="middle" font-family="var(--font-num)">${formatPrice(c, p.last)}</text>
      <text x="${px(i).toFixed(1)}" y="${h - 8}" font-size="11" fill="var(--text-muted)" text-anchor="middle" font-family="var(--font-num)">${esc(p.label || p.symbol)}</text>`).join("");
    const summary = `Forward curve for ${esc(c.symbol)}: ${pts.map((p) => `${esc(p.label || p.symbol)} ${formatPrice(c, p.last)}`).join(", ")} — ${carry ? "carry (back months above front)" : "inverted (back months below front)"}.`;
    // safe: numeric curve geometry composing the audited nodes/summary above
    el.querySelector("#curve-chart").innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${summary}">
        <line x1="${pad.left}" x2="${w - pad.right}" y1="${(pad.top + ih).toFixed(1)}" y2="${(pad.top + ih).toFixed(1)}" stroke="var(--gridline)" stroke-width="1"/>
        <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${nodes}
      </svg>`;
    panel.hidden = false;
  }

  function paintCot(data) {
    const panel = el.querySelector("#cot-panel");
    if (!panel) return; // page navigated away mid-fetch
    const series = (data.series || []).filter((r) => r.mmNet != null).slice(-156);
    if (series.length < 2) return; // no drawable series — stay hidden
    const latest = series[series.length - 1];
    el.querySelector("#cot-latest").textContent = `${netLabel(latest.mmNet)} · ${cotDate(latest.date)}`;
    const w = 640, h = 120, pad = { top: 10, right: 14, bottom: 20, left: 14 };
    const iw = w - pad.left - pad.right, ih = h - pad.top - pad.bottom;
    const vals = series.map((r) => r.mmNet);
    const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
    const span = hi - lo || 1;
    const px = (i) => pad.left + (i / (series.length - 1)) * iw;
    const py = (v) => pad.top + ih - ((v - lo) / span) * ih;
    const line = vals.map((v, i) => `${i === 0 ? "M" : "L"}${px(i).toFixed(1)} ${py(v).toFixed(1)}`).join(" ");
    const area = `${line} L${px(vals.length - 1).toFixed(1)} ${py(0).toFixed(1)} L${px(0).toFixed(1)} ${py(0).toFixed(1)} Z`;
    const ex = px(vals.length - 1).toFixed(1), ey = py(latest.mmNet).toFixed(1);
    const summary = `Managed money net position in ${esc(c.symbol)} futures, ${series.length} weekly CFTC reports from ${cotDate(series[0].date, true)}: latest ${netLabel(latest.mmNet)} contracts on ${cotDate(latest.date)}.`;
    // safe: numeric COT geometry composing the audited labels/summary above
    el.querySelector("#cot-chart").innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${summary}">
        <path d="${area}" fill="var(--accent-soft)"/>
        <line x1="${pad.left}" x2="${w - pad.right}" y1="${py(0).toFixed(1)}" y2="${py(0).toFixed(1)}" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="4 3"/>
        <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${ex}" cy="${ey}" r="5" fill="var(--surface-1)"/>
        <circle cx="${ex}" cy="${ey}" r="3" fill="var(--accent-strong)"/>
        <text x="${pad.left}" y="${h - 6}" font-size="10.5" fill="var(--text-muted)" font-family="var(--font-num)">${cotDate(series[0].date, true)}</text>
        <text x="${w - pad.right}" y="${h - 6}" font-size="10.5" fill="var(--text-muted)" text-anchor="end" font-family="var(--font-num)">${cotDate(latest.date)}</text>
      </svg>`;
    panel.hidden = false;
  }

  // Bars-failure chip: live.js tracks which symbols' real-history fetch died
  // (the old code swallowed it silently). Retry re-hydrates; success arrives
  // as gf:data {scope:"bars"} below, clearing the chip and redrawing.
  const barsChip = el.querySelector("#bars-chip");
  const paintBarsChip = () => { barsChip.hidden = !failedBars.has(c.symbol); };
  barsChip.querySelector(".cc-retry").addEventListener("click", () => {
    hydrateBars(c.symbol).then(paintBarsChip); // still failing → chip stays
  }, { signal: pageSignal() });
  paintBarsChip();

  // Watchlist star beside the contract name (paint-time login check above).
  // toggleStar is optimistic and announces gf:watchlist, which syncs the
  // button's class/aria-pressed in place — including the revert on API failure.
  const heroStar = el.querySelector(".qh-star");
  if (heroStar) {
    heroStar.addEventListener("click", () => toggleStar(c.symbol), { signal: pageSignal() });
    window.addEventListener("gf:watchlist", () => syncStars(el), { signal: pageSignal() });
  }

  // Org desk-list chip beside the personal star (org members only). Wired to
  // the parallel org store; repaints on gf:watchlist — including the optimistic
  // revert, since toggleOrgStar announces both the flip and its rollback.
  const deskChip = el.querySelector(".qh-desk-chip");
  if (deskChip) {
    deskChip.addEventListener("click", () => toggleOrgStar(c.symbol), { signal: pageSignal() });
    window.addEventListener("gf:watchlist", () => {
      const on = isOrgStarred(c.symbol);
      deskChip.classList.toggle("on", on);
      deskChip.setAttribute("aria-pressed", String(on));
      deskChip.textContent = on ? "✓ On desk list" : "+ Add to desk list";
    }, { signal: pageSignal() });
  }

  // Price-alert panel wiring (Pro only — the free panel is a static nudge).
  const alertForm = el.querySelector("#alert-page-form");
  if (alertForm) {
    const armBtn = alertForm.querySelector("#alert-arm-btn");
    const hint = alertForm.querySelector(".al-hint");
    const err = alertForm.querySelector(".al-err");
    const armedList = el.querySelector("#alert-armed-list");
    let alertOp = "above";
    const paintAlertHint = () => {
      const v = parseFloat(alertForm.threshold.value);
      hint.textContent = Number.isFinite(v) ? `= ${formatPrice(c, v)} ${c.unit}`.trim() : "";
    };
    const paintArmedList = () => {
      // liveSymbols fills on first quote hydration, after this page can render —
      // resolve the SIM tag at paint time, never in a closure snapshot.
      const sim = liveSymbols.has(c.symbol) ? "" : " · SIM";
      armedList.innerHTML = alertsFor(c.symbol).filter((a) => a.active).map((a) => `
        <div class="alert-row">
          <span class="a-sym">${esc(c.symbol)}${sim}</span>
          <span>${esc(a.op)} ${formatPrice(c, a.threshold)}</span>
          <button type="button" data-del="${esc(a.id)}" aria-label="Remove alert ${esc(a.op)} ${formatPrice(c, a.threshold)}">×</button>
        </div>`).join("");
    };
    alertForm.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-op]");
      if (!b) return;
      alertOp = b.dataset.op;
      alertForm.querySelectorAll("[data-op]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    }, { signal: pageSignal() });
    alertForm.addEventListener("input", paintAlertHint, { signal: pageSignal() });
    alertForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      err.hidden = true;
      createAlert({ symbol: c.symbol, op: alertOp, threshold: alertForm.threshold.value })
        .then(() => {
          paintArmedList();
          armBtn.textContent = "Armed ✓";
          setTimeout(() => { armBtn.textContent = "Arm alert"; }, 1200);
        })
        .catch((e) => {
          err.textContent = e.message || "Could not create the alert.";
          err.hidden = false;
        });
    }, { signal: pageSignal() });
    armedList.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-del]");
      if (!b) return;
      const id = /^\d+$/.test(b.dataset.del) ? +b.dataset.del : b.dataset.del;
      removeAlert(id).then(paintArmedList).catch(() => {});
    }, { signal: pageSignal() });
    paintAlertHint();
    paintArmedList();
    // Repaint when the engine fires/changes alerts elsewhere (bell, trigger, other tab of the form).
    window.addEventListener("gf:alert", paintArmedList, { signal: pageSignal() });
  }

  // Real headlines → refresh Related intelligence; real daily bars → redraw chart.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "news") {
      const list = el.querySelector('[aria-labelledby="intel-title"] .news-list');
      if (list) list.innerHTML = intelHtml(relatedOf());
      return;
    }
    if (ev.detail.scope !== "bars" || ev.detail.symbol !== c.symbol) return;
    paintBarsChip(); // real bars landed — retire the failure chip
    all = dailyBars(c.symbol);
    draw(curDays);
  }, { signal: pageSignal() });

  // Live quote in the hero panel.
  window.addEventListener("gf:tick", (ev) => {
    if (ev.detail.symbol !== c.symbol) return;
    const d = direction(c.chg);
    const hp = el.querySelector("[data-live-price]");
    if (!hp) return;
    hp.innerHTML = `${formatPrice(c, c.last)}<span class="qh-unit">${esc(c.unit)}</span>`;
    const pill = el.querySelector("[data-live-pill]");
    pill.className = `pill ${d === "up" ? "pill-up" : d === "down" ? "pill-down" : "pill-glass"}`;
    pill.innerHTML = `${arrowSvg(d)}${formatChange(c, c.chg)} · ${formatPct(c.pct)}`;
    hp.classList.remove("flash-up", "flash-down");
    void hp.offsetWidth;
    hp.classList.add(ev.detail.dir === "up" ? "flash-up" : "flash-down");
  }, { signal: pageSignal() });
}
