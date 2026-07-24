import { contracts, categories, spreads, fxPairs, cash, news, microTicksOn, bySymbol } from "../data.js";
import { marketMode } from "../store.js";
import { feedStale } from "../live.js";
import { formatPct, formatPrice, direction, arrowSvg, esc, newsAgo } from "../format.js";
import { renderTerminalBoard, updateTerminalRow, renderTopMovers, renderHeatmap, tpanelHead, sessionInfo, asOfLine, boardSort, paintSimTags } from "../components.js";
import { basis, centsPerBuToUsdPerTonne, BU_PER_TONNE } from "../hedging.js";
import { pageSignal } from "../router.js";

// Provenance word for the densest board in the app — driven by marketMode(), the
// same resolver behind the topbar badge, so the two can never contradict each
// other. Mixed names the count and defers to the per-row SIM tags for WHICH rows.
// "~10 min" is only claimed while the feed is actually that fresh — past the
// stale threshold it degrades to a plain "delayed", matching the badge's
// STALE · Xm rather than contradicting it.
// Any summary that calls the tape real has to exempt the rows that aren't —
// same reason mixed carries it, so the snapshot wording carries it too.
const simSuffix = (n) => (n ? ` · ${n} sim ${n === 1 ? "row" : "rows"} tagged` : "");
const MODE_NOTE = {
  live: () => `delayed${feedStale() ? "" : " ~10 min"} · unofficial demo feed`,
  mixed: (n) => `delayed · unofficial demo feed${simSuffix(n)}`,
  sim: () => "simulated · settlement basis",
};
const boardNote = () => {
  const { state, simCount } = marketMode();
  // Snapshot builds are real data frozen at export — neither live nor simulated.
  const mode = window.__SHEAF_SNAPSHOT ? `snapshot · real data frozen at export${simSuffix(simCount)}`
    : state === "mixed" ? MODE_NOTE.mixed(simCount)
    : MODE_NOTE[state]();
  return mode
    + " · bid/ask indicative (last ± tick — no order book on delayed feeds)"
    + (microTicksOn() ? " · PRO preview ticks (sim)" : "");
};

const perfChip = (pct) => {
  const dir = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
  return `<span class="chgfill ${dir}">${arrowSvg(dir)}${pct > 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
};

// esc() is mandatory: real GDELT headlines are untrusted text in innerHTML.
const wireRow = (n) => `<div class="wire-row"><time>${newsAgo(n)}</time><p>${esc(n.h)}</p></div>`;

// Forex rows derive from the live contract objects at render time (fxPairs()
// computes fresh) and re-render on gf:tick for these symbols.
const FX_SYMS = new Set(fxPairs().map((f) => f.sym));
const fxRow = (f) => `
  <div class="trow">
    <span class="t-name">${esc(f.pair)}</span>
    <span style="display:flex;align-items:center;gap:10px">
      <span class="t-val">${esc(f.last)}</span>${perfChip(f.pct)}
    </span>
  </div>`;

// Cash fixture → reference future, so the panel shows the PHYSICAL price against
// the live board (implied cash = futures + basis). Mirrors tools.js BASIS_MAP:
//   basis           — fixture value IS a ¢/bu basis; implied cash = fut + basis
//   eurt            — fixture value is an outright €/t cash; basis = cash − fut
//   usdt_from_cents — outright $/t cash; fut ¢/bu → $/t (×BU_PER_TONNE) first
const CASH_REF = {
  "Corn CIF NOLA":           { sym: "ZC",  kind: "basis" },
  "SRW FOB US Gulf":         { sym: "ZW",  kind: "basis" },
  "Soybeans CIF NOLA":       { sym: "ZS",  kind: "basis" },
  "Milling wheat FOB Rouen": { sym: "EBM", kind: "eurt" },
  "Corn FOB Bordeaux":       { sym: "EMA", kind: "eurt" },
  "Wheat 11.5% FOB Odesa":   { sym: "ZW",  kind: "usdt_from_cents", crop: "wheat" },
};
const CASH_REF_SYMS = new Set(Object.values(CASH_REF).map((r) => r.sym));

// One cash row tied to the live futures. Falls back to the plain outright print
// if the fixture isn't mapped or its reference contract isn't loaded.
function cashRow(r) {
  const ref = CASH_REF[r.name];
  const c = ref ? bySymbol(ref.sym) : null;
  const v = parseFloat(r.val);
  if (!ref || !c || !isFinite(v)) {
    return `<div class="trow"><span class="t-name">${esc(r.name)}<span class="t-sub">${esc(r.sub)}</span></span><span class="t-val">${esc(r.val)}<span class="t-unit"> ${esc(r.unit)}</span></span></div>`;
  }
  let cashOut, basisOut, futLabel;
  if (ref.kind === "basis") {                              // fixture = basis (¢/bu)
    cashOut = formatPrice(c, c.last + v);                  // implied cash, eighths
    basisOut = `${v > 0 ? "+" : ""}${v}¢`;
    futLabel = `vs ${esc(ref.sym)} ${formatPrice(c, c.last)}`;
  } else if (ref.kind === "eurt") {                        // fixture = outright €/t
    const b = basis(v, c.last);
    cashOut = v.toFixed(2);
    basisOut = b == null ? "—" : `${b > 0 ? "+" : ""}${b.toFixed(2)}`;
    futLabel = `vs ${esc(ref.sym)} ${c.last.toFixed(2)} €/t`;
  } else {                                                 // outright $/t vs ¢/bu future
    const futUsdT = centsPerBuToUsdPerTonne(c.last, BU_PER_TONNE[ref.crop]);
    const b = basis(v, futUsdT);
    cashOut = v.toFixed(2);
    basisOut = b == null ? "—" : `${b > 0 ? "+" : ""}${b.toFixed(1)}`;
    futLabel = futUsdT == null ? `vs ${esc(ref.sym)}` : `vs ${esc(ref.sym)} ${futUsdT.toFixed(1)} $/t`;
  }
  return `
    <div class="trow" data-cash="${esc(r.name)}">
      <span class="t-name">${esc(r.name)}<span class="t-sub">${futLabel}</span></span>
      <span class="cash-vals">
        <span class="t-val">${cashOut}<span class="t-unit"> ${esc(r.unit)}</span></span>
        <span class="cash-basis">basis ${basisOut}</span>
      </span>
    </div>`;
}
const cashRowsHtml = () => cash.map(cashRow).join("");

export function render(el) {
  el.innerHTML = `
    <header class="term-head">
      <h1>Markets desk</h1>
      <div class="term-meta">
        ${sessionInfo().map((s) => `
        <span class="status-chip ${s.open ? "open" : ""}">
          <span class="dot" aria-hidden="true"></span>${esc(s.name)}
          <span class="state">${s.open ? "Open" : "Closed"}</span>
          <span class="until">· ${esc(s.label)}</span>
        </span>`).join("")}
      </div>
    </header>

    <div class="term-grid">
      <div class="term-col">
        <section class="tpanel" aria-label="Futures board">
          ${tpanelHead("Futures", boardNote(),
            `<button type="button" class="tp-flat" id="board-flat" aria-pressed="${esc(boardSort.flat)}" title="Ignore category grouping — sort every row as one list">Flat</button>`)}
          <p class="tp-asof" id="board-asof">${asOfLine()}</p>
          <div id="term-board" class="board-skel" aria-busy="true"></div>
        </section>

        <section class="tpanel" aria-label="Spreads">
          ${tpanelHead("Spreads", "calendar · quality · arb · simulated")}
          <div class="trows">
            ${spreads.map((s) => {
              const dir = s.chg > 0 ? "up" : s.chg < 0 ? "down" : "flat";
              return `
              <div class="trow">
                <span class="t-name">${esc(s.name)}<span class="t-sub">${esc(s.sub)}</span></span>
                <span style="display:flex;align-items:center;gap:10px">
                  <span class="t-val">${s.last > 0 ? "+" : ""}${esc(s.last)}<span class="t-unit"> ${esc(s.unit)}</span></span>
                  <span class="chgfill ${dir}">${arrowSvg(dir)}${s.chg > 0 ? "+" : ""}${esc(s.chg)}</span>
                </span>
              </div>`;
            }).join("")}
          </div>
        </section>
      </div>

      <div class="term-col">
        <section class="tpanel" aria-label="Foreign exchange">
          ${tpanelHead("Forex", "grain-trade pairs")}
          <div class="trows" id="fx-rows">
            ${fxPairs().map(fxRow).join("")}
          </div>
        </section>

        <section class="tpanel" aria-label="Cash and basis">
          ${tpanelHead("Cash &amp; basis", "implied cash = futures + basis · basis simulated")}
          <div class="trows" id="cash-rows">${cashRowsHtml()}</div>
        </section>

        <section class="tpanel" aria-label="Day change heatmap">
          ${tpanelHead("Day change", "% vs settle")}
          <div id="heatmap"></div>
        </section>

        <section class="tpanel" aria-label="Top movers">
          ${tpanelHead("Top movers")}
          <div id="top-movers"></div>
        </section>

        <section class="tpanel" aria-label="News wire">
          ${tpanelHead("Wire", `<a href="#/news" style="color:var(--accent);text-decoration:none">all news ↗</a>`)}
          <div class="trows">
            ${news.slice(0, 5).map(wireRow).join("")}
          </div>
        </section>
      </div>
    </div>`;

  renderTerminalBoard(el.querySelector("#term-board"), contracts, categories, { sortable: true });
  renderHeatmap(el.querySelector("#heatmap"), contracts);

  // Flat-view toggle: grouping off, one sorted list across all 42 rows.
  const flatBtn = el.querySelector("#board-flat");
  flatBtn.addEventListener("click", () => {
    boardSort.flat = !boardSort.flat;
    flatBtn.setAttribute("aria-pressed", String(boardSort.flat));
    renderTerminalBoard(el.querySelector("#term-board"), contracts, categories, { sortable: true });
  }, { signal: pageSignal() });
  renderTopMovers(el.querySelector("#top-movers"), contracts);

  // Board "as of" line + provenance note: cheap 1 Hz repaint of just those two
  // text nodes (gf:tick can fire ~10×/s in PRO preview — no need to track it
  // directly). The note rides this timer, NOT gf:tick: the mode can change with
  // no tick at all (a dead backend clears liveSymbols, and the sim loop is
  // session-gated), so a tick-driven note could keep claiming "delayed" long
  // after the feed died. This page already owns a 1 Hz timer, so it diffs the
  // string here instead of listening for gf:data {scope:"mode"}.
  const asofEl = el.querySelector("#board-asof");
  const noteEl = el.querySelector('[aria-label="Futures board"] .tp-note');
  const asofTimer = setInterval(() => {
    const s = asOfLine();
    if (asofEl.textContent !== s) asofEl.textContent = s;
    const n = boardNote();
    if (noteEl && noteEl.textContent !== n) noteEl.textContent = n;
  }, 1000);
  pageSignal().addEventListener("abort", () => clearInterval(asofTimer));

  // Live ticks → repaint the owned cells with a directional flash. Rows stay
  // wherever the current sort put them: micro-tick updates rewrite cells in
  // place, and re-sorting live on every tick would make rows jump under the
  // cursor. Order changes only on a header click or a full board render.
  window.addEventListener("gf:tick", (ev) => {
    const c = contracts.find((k) => k.symbol === ev.detail.symbol);
    if (!c) return; // unknown symbols must never throw in the tick hot path
    if (FX_SYMS.has(c.symbol)) {
      const rows = el.querySelector("#fx-rows");
      if (rows) rows.innerHTML = fxPairs().map(fxRow).join("");
    }
    // Implied cash / basis moves with its reference future — recompute in place.
    if (CASH_REF_SYMS.has(c.symbol)) {
      const cr = el.querySelector("#cash-rows");
      if (cr) cr.innerHTML = cashRowsHtml();
    }
    const tr = el.querySelector(`tr[data-sym="${c.symbol}"]`);
    if (!tr) return;
    updateTerminalRow(tr, c);
    tr.classList.remove("flash-up", "flash-down");
    void tr.offsetWidth;
    tr.classList.add(ev.detail.dir === "up" ? "flash-up" : "flash-down");
  }, { signal: pageSignal() });

  // Provenance flip → the per-row tags the header's summary refers to.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "mode") paintSimTags(el.querySelector("#term-board"));
  }, { signal: pageSignal() });

  // Real headlines → swap the Wire panel.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "news") {
      const wrap = el.querySelector('[aria-label="News wire"] .trows');
      if (wrap) wrap.innerHTML = news.slice(0, 5).map(wireRow).join("");
    }
  }, { signal: pageSignal() });
}
