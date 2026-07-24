// My Space widget registry. Every type wraps an existing renderer — widgets add
// chrome and config, never new data logic. Contract per type:
//   { title, icon, w, h, minW, minH, defaults(), mount(el, widget, ctx),
//     resizeRemount?: true,           — remount on resize end (px-baked SVGs)
//     onTick?(el, widget, detail) }   — called from the page's single gf:tick listener
// ctx = { signal (per-widget AbortSignal), save(), remount() }.

import { contracts, bySymbol, dailyBars, categories, spreads, fxPairs, cash, news, reportCalendar, microTicksOn } from "./data.js";
import { renderCandles } from "./candles.js";
import { renderTerminalBoard, updateTerminalRow, renderHeatmap, renderTopMovers, paintSimTags } from "./components.js";
import { formatPrice, formatPct, direction, arrowSvg, esc, newsAgo, untilLabel } from "./format.js";
import { isStarred, starredSymbols } from "./watchlist.js";
import { RADAR_ROOTS, radarSync, computeRadar, tiltMeter, dimChip } from "./radar.js";
import { startStamps, tsAttr, untilAttr } from "./stamps.js";

const icon = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${/* safe: fixed path fragments from the WIDGETS table below */ paths}</svg>`;

const RANGES = [["7D", 5], ["1M", 22], ["3M", 64], ["6M", 128], ["1Y", 260]];

const flash = (el, dir) => {
  el.classList.remove("flash-up", "flash-down");
  void el.offsetWidth;
  el.classList.add(dir === "up" ? "flash-up" : "flash-down");
};

/* ---------- shared row templates (Sitagri side-panel look) ---------- */

const perfChip = (pct) => {
  const dir = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
  return `<span class="chgfill ${dir}">${arrowSvg(dir)}${pct > 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
};

// fxPairs() reads the live contract objects at call time, so every render is
// current; the widget re-renders on gf:tick for these symbols (see onTick).
const FX_SYMS = new Set(fxPairs().map((f) => f.sym));
const fxRows = () => fxPairs().map((f) => `
  <div class="trow">
    <span class="t-name">${esc(f.pair)}</span>
    <span style="display:flex;align-items:center;gap:10px"><span class="t-val">${esc(f.last)}</span>${perfChip(f.pct)}</span>
  </div>`).join("");

const cashRows = () => cash.map((r) => `
  <div class="trow">
    <span class="t-name">${esc(r.name)}<span class="t-sub">${esc(r.sub)}</span></span>
    <span class="t-val">${esc(r.val)}<span class="t-unit"> ${esc(r.unit)}</span></span>
  </div>`).join("");

const spreadRows = () => spreads.map((s) => {
  const dir = s.chg > 0 ? "up" : s.chg < 0 ? "down" : "flat";
  return `
  <div class="trow">
    <span class="t-name">${esc(s.name)}<span class="t-sub">${esc(s.sub)}</span></span>
    <span style="display:flex;align-items:center;gap:10px">
      <span class="t-val">${s.last > 0 ? "+" : ""}${esc(s.last)}<span class="t-unit"> ${esc(s.unit)}</span></span>
      <span class="chgfill ${dir}">${arrowSvg(dir)}${s.chg > 0 ? "+" : ""}${esc(s.chg)}</span>
    </span>
  </div>`;
}).join("");

// Stamped time nodes (stamps.js): these two widgets relabel in place on the
// 60 s tick instead of re-rendering their bodies. untilLabel now comes from
// format.js — the copy that lived here was identical to news.js's countdown().
const wireRows = (n = 8) => news.slice(0, n).map((x) => `
  <div class="wire-row"><time${tsAttr(x.t)}>${newsAgo(x)}</time><p>${esc(x.h)}</p></div>`).join("");

// Watchlist rows — starred symbols with last/chg%; each row opens the contract.
// bySymbol().filter(Boolean) guards a stored symbol the universe no longer has.
const wlVals = (c) => `<span class="t-val">${formatPrice(c, c.last)}</span>${perfChip(c.pct)}`;
const watchRows = () => {
  const list = starredSymbols().map(bySymbol).filter(Boolean);
  if (!list.length) return `<div class="wl-empty">Star contracts from the board to build your list.</div>`;
  return `<div class="trows">${list.map((c) => `
  <a class="trow wl-row" href="#/contract/${esc(c.symbol)}" data-wl="${esc(c.symbol)}">
    <span class="t-name">${esc(c.symbol)}<span class="t-sub">${esc(c.name)}${c.month ? ` · ${esc(c.month)}` : ""}</span></span>
    <span class="wl-vals">${wlVals(c)}</span>
  </a>`).join("")}</div>`;
};

const calRows = () => reportCalendar().map((r) => `
  <div class="cal-item" style="padding:8px 0">
    <div class="what"><span class="name">${esc(r.name)}</span><span class="src">${esc(r.src)}</span></div>
    <div class="when">
      <span class="date">${r.when.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}</span>
      <span class="in"${untilAttr(r.when)}>${esc(untilLabel(r.when))}</span>
    </div>
  </div>`).join("");

const body = (el) => el.querySelector(".ms-body");
const tools = (el) => el.querySelector(".ms-tools");

const throttled = (fn, ms) => {
  let last = 0;
  return (...a) => { const t = Date.now(); if (t - last >= ms) { last = t; fn(...a); } };
};

/* ---------- registry ---------- */

export const WIDGETS = {
  radar: {
    title: "Grain Radar",
    icon: icon(`<path d="M12 12 19 5"/><path d="M12 3a9 9 0 1 0 9 9"/><path d="M12 7.5a4.5 4.5 0 1 0 4.5 4.5"/>`),
    w: 320, h: 380, minW: 260, minH: 300,
    defaults: () => ({ root: "ZC" }),
    mount(el, widget, ctx) {
      const cfg = widget.config;
      tools(el).innerHTML = `
        <select class="ms-select" data-k="root" aria-label="Commodity">
          ${RADAR_ROOTS.map((r) => `<option value="${esc(r)}" ${r === cfg.root ? "selected" : ""}>${esc(r)} · ${esc(bySymbol(r).name)}</option>`).join("")}
        </select>`;
      const draw = (read) => {
        body(el).innerHTML = `<div class="rad-w">${tiltMeter(read.composite)}<div class="rad-w-chips">${read.dims.map(dimChip).join("")}</div><p class="rad-w-adv">Mechanical synthesis · not investment advice</p></div>`;
      };
      // Instant sync read (momentum + weather), then enrich with the cached
      // backend factors. cfg.root guard drops a stale async draw after a switch.
      const load = () => {
        const root = cfg.root;
        draw(radarSync(root));
        computeRadar(root).then((read) => { if (!ctx.signal.aborted && cfg.root === root) draw(read); }).catch(() => { /* sync read stands */ });
      };
      tools(el).addEventListener("change", (ev) => {
        if (!ev.target.closest("[data-k]")) return;
        cfg.root = ev.target.value;
        ctx.save();
        load();
      }, { signal: ctx.signal });
      // A live weather refresh can move the posture — re-read (cached fetches).
      window.addEventListener("gf:data", (ev) => { if (ev.detail.scope === "regions") load(); }, { signal: ctx.signal });
      // Own-root ticks nudge momentum; throttled full redraw off the radar.js cache.
      widget._radarTick = throttled(() => {
        computeRadar(cfg.root).then((read) => { if (!ctx.signal.aborted) draw(read); }).catch(() => {});
      }, 1200);
      load();
    },
    onTick(el, widget, detail) {
      if (detail.symbol === widget.config.root) widget._radarTick?.();
    },
  },

  chart: {
    title: "Price chart",
    icon: icon(`<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>`),
    w: 600, h: 400, minW: 320, minH: 220,
    defaults: () => ({ symbol: "ZC", days: 64 }),
    resizeRemount: true,
    mount(el, widget, ctx) {
      const cfg = widget.config;
      tools(el).innerHTML = `
        <select class="ms-select" data-k="symbol" aria-label="Contract">
          ${contracts.map((c) => `<option value="${esc(c.symbol)}" ${c.symbol === cfg.symbol ? "selected" : ""}>${esc(c.symbol)} · ${esc(c.name)}</option>`).join("")}
        </select>
        <select class="ms-select" data-k="days" aria-label="Range">
          ${RANGES.map(([k, d]) => `<option value="${Number(d)}" ${d === +cfg.days ? "selected" : ""}>${esc(k)}</option>`).join("")}
        </select>
        <span class="ms-live" data-live></span>`;
      const draw = () => {
        const c = bySymbol(cfg.symbol) ?? contracts[0]; // never blank on stale config
        const b = body(el);
        const w = Math.max(300, b.clientWidth - 4);
        const h = Math.max(170, b.clientHeight - 4);
        renderCandles(b, c, dailyBars(cfg.symbol).slice(-cfg.days), { width: w, height: h });
        const live = tools(el).querySelector("[data-live]");
        const dir = direction(c.chg);
        live.className = `ms-live ${dir}`;
        live.textContent = `${formatPrice(c, c.last)} ${formatPct(c.pct)}`;
      };
      tools(el).addEventListener("change", (ev) => {
        const sel = ev.target.closest("[data-k]");
        if (!sel) return;
        cfg[sel.dataset.k] = sel.dataset.k === "days" ? +sel.value : sel.value;
        ctx.save();
        draw();
      }, { signal: ctx.signal });
      draw(); // synchronous — rAF freezes in hidden tabs and layout is already available
    },
    onTick(el, widget, detail) {
      if (detail.symbol !== widget.config.symbol) return;
      const c = bySymbol(detail.symbol);
      const live = tools(el).querySelector("[data-live]");
      if (!live) return;
      const dir = direction(c.chg);
      live.className = `ms-live ${dir}`;
      live.textContent = `${formatPrice(c, c.last)} ${formatPct(c.pct)}`;
      flash(live, detail.dir);
    },
  },

  board: {
    title: "Quote board",
    icon: icon(`<path d="M3 5h18M3 10h18M3 15h18M3 20h12"/>`),
    w: 560, h: 320, minW: 320, minH: 180,
    defaults: () => ({ exchange: "All" }),
    mount(el, widget, ctx) {
      const cfg = widget.config;
      tools(el).innerHTML = `
        <select class="ms-select" data-k="exchange" aria-label="Exchange">
          ${["All", ...categories].map((x) => `<option ${x === cfg.exchange ? "selected" : ""}>${esc(x)}</option>`).join("")}
        </select>`;
      const draw = () => {
        const exs = cfg.exchange === "All" ? categories : [cfg.exchange];
        const list = contracts.filter((c) => exs.includes(c.exchange));
        renderTerminalBoard(body(el), list, exs);
      };
      tools(el).addEventListener("change", (ev) => {
        if (!ev.target.closest("[data-k]")) return;
        cfg.exchange = ev.target.value;
        ctx.save();
        draw();
      }, { signal: ctx.signal });
      // Same paint-time-split problem as the Markets board: repaint the SIM
      // tags when the feed's provenance changes (see components.paintSimTags).
      window.addEventListener("gf:data", (ev) => {
        if (ev.detail.scope === "mode") paintSimTags(body(el));
      }, { signal: ctx.signal });
      draw();
    },
    onTick(el, widget, detail) {
      const c = bySymbol(detail.symbol);
      if (!c) return; // unknown symbols must never throw in the tick hot path
      const tr = body(el).querySelector(`tr[data-sym="${c.symbol}"]`);
      if (!tr) return;
      updateTerminalRow(tr, c);
      flash(tr, detail.dir);
    },
  },

  heatmap: {
    title: "Day change",
    icon: icon(`<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="8" height="8" rx="1"/><rect x="13" y="13" width="8" height="8" rx="1"/>`),
    w: 300, h: 260, minW: 220, minH: 160,
    defaults: () => ({}),
    mount(el, widget, ctx) {
      renderHeatmap(body(el), contracts);
      widget._redraw = throttled(() => renderHeatmap(body(el), contracts), microTicksOn() ? 500 : 1000);
    },
    onTick(el, widget) { widget._redraw?.(); },
  },

  movers: {
    title: "Top movers",
    icon: icon(`<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>`),
    w: 280, h: 300, minW: 220, minH: 180,
    defaults: () => ({}),
    mount(el, widget, ctx) {
      renderTopMovers(body(el), contracts);
      widget._redraw = throttled(() => renderTopMovers(body(el), contracts), microTicksOn() ? 500 : 1000);
    },
    onTick(el, widget) { widget._redraw?.(); },
  },

  watchlist: {
    title: "Watchlist",
    icon: icon(`<path d="m12 3.6 2.5 5.06 5.6.82-4.05 3.95.96 5.57L12 16.37 6.99 19l.96-5.57L3.9 9.48l5.6-.82Z"/>`),
    w: 300, h: 300, minW: 220, minH: 160,
    defaults: () => ({}),
    mount(el, widget, ctx) {
      const draw = () => { body(el).innerHTML = watchRows(); };
      draw();
      // Star/unstar anywhere (board, screener, contract hero) → re-list.
      window.addEventListener("gf:watchlist", draw, { signal: ctx.signal });
    },
    onTick(el, widget, detail) {
      if (!isStarred(detail.symbol)) return; // O(1) exit for non-starred ticks
      const row = body(el).querySelector(`[data-wl="${detail.symbol}"]`);
      if (!row) return;
      row.querySelector(".wl-vals").innerHTML = wlVals(bySymbol(detail.symbol));
      flash(row, detail.dir);
    },
  },

  fx: {
    title: "Forex",
    icon: icon(`<path d="M4 10c2-4 6-4 8 0s6 4 8 0"/><path d="M4 16c2-4 6-4 8 0s6 4 8 0"/>`),
    w: 300, h: 260, minW: 220, minH: 160,
    defaults: () => ({}),
    mount(el) { body(el).innerHTML = `<div class="trows">${fxRows()}</div>`; },
    onTick(el, widget, detail) {
      if (!FX_SYMS.has(detail.symbol)) return;
      body(el).innerHTML = `<div class="trows">${fxRows()}</div>`;
    },
  },

  cash: {
    title: "Cash prices",
    icon: icon(`<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/>`),
    w: 340, h: 300, minW: 240, minH: 160,
    defaults: () => ({}),
    mount(el) { body(el).innerHTML = `<div class="trows">${cashRows()}</div>`; },
  },

  spreads: {
    title: "Spreads",
    icon: icon(`<path d="M4 7h10M4 12h16M4 17h7"/>`),
    w: 360, h: 300, minW: 260, minH: 160,
    defaults: () => ({}),
    mount(el) { body(el).innerHTML = `<div class="trows">${spreadRows()}</div>`; },
  },

  wire: {
    title: "News wire",
    icon: icon(`<path d="M4 5h13v14H4z"/><path d="M17 8h3v11H6"/><path d="M7 9h7M7 12h7M7 15h4"/>`),
    w: 380, h: 320, minW: 260, minH: 160,
    defaults: () => ({}),
    mount(el, widget, ctx) {
      const draw = () => { body(el).innerHTML = `<div class="trows">${wireRows()}</div>`; };
      draw();
      window.addEventListener("gf:data", (ev) => {
        if (ev.detail.scope === "news") draw();
      }, { signal: ctx.signal });
      // Ages relabel in place — a headline the user is reading (or has
      // selected) is never swapped out just to move "8 min" to "9 min".
      startStamps(body(el), ctx.signal);
    },
  },

  calendar: {
    title: "Report calendar",
    icon: icon(`<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/>`),
    w: 340, h: 300, minW: 260, minH: 180,
    defaults: () => ({}),
    mount(el, widget, ctx) {
      const draw = () => { body(el).innerHTML = `<div class="cal-list" style="padding:4px 16px 8px">${calRows()}</div>`; };
      draw();
      // Countdowns relabel in place; a full redraw only when one hits zero and
      // the list itself needs requerying (same rule as the news page).
      startStamps(body(el), ctx.signal, draw);
    },
  },

  note: {
    title: "Note",
    icon: icon(`<path d="M5 4h11l3 3v13H5z"/><path d="M16 4v3h3"/><path d="M8 11h8M8 15h5"/>`),
    w: 280, h: 220, minW: 200, minH: 140,
    defaults: () => ({ text: "" }),
    mount(el, widget, ctx) {
      const b = body(el);
      b.innerHTML = `<textarea class="ms-note" maxlength="5000" placeholder="Write…" aria-label="Note"></textarea>`;
      const ta = b.querySelector("textarea");
      ta.value = widget.config.text || "";
      ta.addEventListener("input", () => {
        widget.config.text = ta.value;
        ctx.save();
      }, { signal: ctx.signal });
    },
  },
};
