// Grain Radar page (#/radar) — the FREE flagship, a full-bleed terminal. Left:
// a dense scan list of all 8 grain postures at once (price, tilt, a 5-arrow
// factor strip). Right: the selected commodity's full breakdown, ALWAYS visible
// beside the list — no scrolling past the board to read one. Market logic lives
// in radar.js; this is layout, selection, and progressive loading.
//
// It goes full-width via the `.view-wide` escape hatch (My Space's mechanism) so
// traders get information density instead of a centered column. Cards paint
// instantly from radarSync() (momentum + weather), then computeRadar() fills the
// backend-fed factors. Named single-line imports/exports — the share bundler rule.

import { RADAR_ROOTS, radarSync, computeRadar, tiltMeter, sparkline, leanStrip } from "../radar.js";
import { bySymbol, dailyBars, reportCalendar, news, liveSymbols } from "../data.js";
import { esc, formatPrice, formatPct, direction, monthTag, arrowSvg, newsAgo } from "../format.js";
import { asOfLine } from "../components.js";
import { renderCandles } from "../candles.js";
import { markRadarVisited } from "../onboarding.js";
import { pageSignal } from "../router.js";

// Selected root survives contract-page detours (the screener/positioning idiom).
const radState = { root: "ZC" };

const leanDir = (score) => (score == null ? "na" : score > 0.05 ? "up" : score < -0.05 ? "down" : "flat");
const tiltDir = (tilt) => (tilt == null ? "flat" : tilt > 11 ? "up" : tilt < -11 ? "down" : "flat");
const tiltNum = (tilt) => (tilt == null ? "—" : (tilt > 0 ? "+" : "") + esc(tilt));

/* ---------- left: scan-list row ---------- */

function rowHtml(read, selected) {
  const c = read.contract;
  const cmp = read.composite;
  return `
  <article class="rad-row${selected ? " sel" : ""}" data-root="${esc(read.root)}" tabindex="0" role="button" aria-pressed="${selected ? "true" : "false"}" aria-label="${esc(read.name)} — ${esc(cmp.band)} ${tiltNum(cmp.tilt)}">
    <div class="rad-row-top">
      <span class="rad-row-id"><b class="sym">${esc(read.root)}</b><span class="rad-row-name">${esc(read.name)}${monthTag(c)}</span></span>
      <span class="rad-row-px"><span class="rad-px" data-f="last">${formatPrice(c, c.last)}</span><span class="pct ${direction(c.chg)}" data-f="pct">${formatPct(c.pct)}</span></span>
    </div>
    <div class="rad-row-bot rad-${tiltDir(cmp.tilt)}">
      <span class="rad-row-tilt"><span class="rad-row-band">${esc(cmp.band)}</span><span class="rad-row-num">${tiltNum(cmp.tilt)}</span></span>
      ${leanStrip(read)}
    </div>
  </article>`;
}

/* ---------- right: focus (selected commodity) ---------- */

function compositeSentence(read) {
  const scored = read.dims.filter((d) => typeof d.score === "number");
  if (!scored.length) return "Not enough live factors to form a read yet — the backend feeds are still loading or unavailable.";
  const words = (arr) => arr.length <= 1 ? (arr[0] || "") : `${arr.slice(0, -1).join(", ")} and ${arr[arr.length - 1]}`;
  const bull = scored.filter((d) => d.score > 0.05).map((d) => d.label.toLowerCase());
  const bear = scored.filter((d) => d.score < -0.05).map((d) => d.label.toLowerCase());
  const parts = [];
  if (bull.length) parts.push(`${words(bull)} lean supportive`);
  if (bear.length) parts.push(`${words(bear)} lean bearish`);
  if (!parts.length) return `${read.composite.band} — all ${scored.length} live factors sit near neutral.`;
  return `${read.composite.band}: ${parts.join("; ")} (${read.composite.coverage} of ${read.composite.of} factors).`;
}

function factorRow(dim) {
  const d = leanDir(dim.score);
  const lean = dim.loading ? `<span class="rad-na">…</span>` : dim.score == null ? `<span class="rad-na">—</span>` : arrowSvg(d);
  return `
    <div class="rad-factor rad-${d}">
      <span class="rad-factor-lean" aria-hidden="true">${lean}</span>
      <span class="rad-factor-label">${esc(dim.label)}</span>
      <span class="rad-factor-val">${esc(dim.value)}</span>
      <span class="rad-factor-note">${esc(dim.note)}</span>
      <span class="rad-factor-src">${dim.source ? esc(dim.source) + (dim.mode ? ` · ${esc(dim.mode)}` : "") : ""}</span>
    </div>`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function catalystChip() {
  const r = reportCalendar()[0]; // soonest scheduled report
  if (!r) return "";
  return `<span class="rad-catalyst" title="${esc(r.src)}">Next catalyst · <b>${esc(r.name)}</b> · ${MONTHS[r.when.getMonth()]} ${r.when.getDate()}</span>`;
}

function newsList(read) {
  const key = read.name.split(" ")[0].toLowerCase(); // "Wheat (SRW)" → wheat, "Soybean meal" → soybean
  const items = news.filter((n) => (n.commodity || "").toLowerCase().includes(key)).slice(0, 3);
  if (!items.length) return `<p class="rad-news-empty">No tagged headlines for ${esc(read.name)} right now.</p>`;
  return `<ul class="rad-news">${items.map((n) => `<li><time>${esc(newsAgo(n))}</time><span>${esc(n.h)}</span></li>`).join("")}</ul>`;
}

function focusHtml(read) {
  const c = read.contract;
  const hasSeries = Array.isArray(read.series) && read.series.length >= 2;
  return `
    <div class="rad-focus-head">
      <div class="rad-focus-lead-col">
        <span class="rad-focus-id"><b class="sym">${esc(read.root)}</b><span class="rad-focus-name">${esc(read.name)}${monthTag(c)}</span></span>
        <div class="rad-keystats">
          <span><i>Last</i>${formatPrice(c, c.last)}</span>
          <span class="pct ${direction(c.chg)}"><i>Day</i>${formatPct(c.pct)}</span>
          <span><i>Range</i>${formatPrice(c, c.dayLow)}–${formatPrice(c, c.dayHigh)}</span>
        </div>
      </div>
      ${tiltMeter(read.composite)}
    </div>
    <p class="rad-focus-sentence">${esc(compositeSentence(read))}</p>
    <div class="rad-factors">${read.dims.map(factorRow).join("")}</div>
    <div class="rad-detail-grid">
      <section class="rad-viz" aria-label="Managed-money net position history">
        <span class="rad-viz-title">Managed money — net position${hasSeries ? ` <span class="rad-viz-sub">${read.series.length} weekly reports</span>` : ""}</span>
        ${hasSeries ? sparkline(read.series.map((s) => s.mmNet), { width: 320, height: 70, zeroLine: true }) : `<p class="rad-viz-empty">${read.offline ? "Needs the live backend." : read.seriesGated ? "Pro feature." : "No CFTC series on file for this root."}</p>`}
      </section>
      <section class="rad-viz" aria-label="Price history">
        <span class="rad-viz-title">Price · ${liveSymbols.has(read.root) ? "delayed" : "simulated"} <span class="rad-viz-sub">~3 months</span></span>
        <div class="rad-price" id="rad-price"></div>
      </section>
    </div>
    <div class="rad-detail-foot">
      ${catalystChip()}
      <div class="rad-news-wrap"><span class="rad-news-title">Related headlines</span>${newsList(read)}</div>
    </div>
    <p class="rad-adv-full">Grain Radar is a mechanical summary of public data (CFTC positioning, USDA balance sheets, NASA POWER / NASS weather, delayed exchange prices). Each factor is a cited number and the tilt is their plain average — it is <b>not a recommendation to buy or sell, and not investment advice</b>.</p>`;
}

/* ---------- render ---------- */

export function render(el, params = {}) {
  markRadarVisited(); // onboarding step 2 — a no-op unless a checklist is live
  // Full-bleed terminal — break out of the centered 1240px column (My Space's
  // mechanism); restore it when leaving so other pages stay centered.
  el.classList.add("view-wide");
  const sig = pageSignal();
  sig?.addEventListener("abort", () => el.classList.remove("view-wide"));

  el.innerHTML = `
    <header class="rad-head">
      <div class="rad-head-title"><span class="microlabel">Market-state synthesis</span><h1>Grain Radar</h1></div>
      <p class="rad-head-tag">Every grain's posture — momentum, fund positioning, the balance sheet, weather &amp; the curve — in one read. Built for a delayed tape: this is the picture, not the millisecond.</p>
      <div class="rad-head-meta"><span class="tp-asof" id="rad-asof">${asOfLine()}</span><span class="rad-adv">Mechanical synthesis of public data — not investment advice.</span></div>
    </header>
    <div class="rad-terminal">
      <section class="rad-list" id="rad-list" aria-label="Grain posture list">
        ${RADAR_ROOTS.map((root) => rowHtml(radarSync(root), root === radState.root)).join("")}
      </section>
      <section class="rad-focus" id="rad-focus" aria-live="polite">${focusHtml(radarSync(radState.root))}</section>
    </div>`;

  const list = el.querySelector("#rad-list");
  const focus = el.querySelector("#rad-focus");
  const reads = new Map(RADAR_ROOTS.map((root) => [root, radarSync(root)]));

  function paintRow(root) {
    const row = list.querySelector(`.rad-row[data-root="${root}"]`);
    if (row) row.outerHTML = rowHtml(reads.get(root), root === radState.root);
  }
  function paintFocus() {
    focus.innerHTML = focusHtml(reads.get(radState.root));
    drawPrice(radState.root);
  }
  function drawPrice(root) {
    const host = focus.querySelector("#rad-price");
    if (!host) return;
    const c = bySymbol(root);
    const w = Math.max(280, host.clientWidth || 360);
    renderCandles(host, c, dailyBars(root).slice(-64), { width: w, height: 220, overlays: [{ kind: "sma", n: 20 }] });
  }
  drawPrice(radState.root);

  // Selection (click / Enter / Space — canonical keyboard-operable).
  list.addEventListener("click", (ev) => { const r = ev.target.closest(".rad-row"); if (r) select(r.dataset.root); }, { signal: sig });
  list.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const r = ev.target.closest(".rad-row");
    if (!r) return;
    ev.preventDefault(); // Space must not scroll
    select(r.dataset.root);
  }, { signal: sig });
  function select(root) {
    if (root === radState.root) return;
    radState.root = root;
    list.querySelectorAll(".rad-row").forEach((r) => { const on = r.dataset.root === root; r.classList.toggle("sel", on); r.setAttribute("aria-pressed", String(on)); });
    paintFocus();
  }

  // Enrich the backend-fed factors; repaint each row (and the focus if selected)
  // as it lands. radar.js caches COT/PSD/curve so a re-run only recomputes the
  // in-memory factors. (`preview` is never set for the free radar route.)
  function enrichAll() {
    RADAR_ROOTS.forEach((root) => computeRadar(root).then((read) => {
      if (sig?.aborted) return;
      reads.set(root, read);
      paintRow(root);
      if (root === radState.root) paintFocus();
    }).catch(() => { /* row keeps its sync read; factors show "—"/"needs live backend" */ }));
  }
  if (!params.preview) enrichAll();

  // Live ticks → patch the row's price cells in place (no recompute).
  window.addEventListener("gf:tick", (ev) => {
    const root = ev.detail.symbol;
    if (!RADAR_ROOTS.includes(root)) return;
    const c = bySymbol(root);
    const row = list.querySelector(`.rad-row[data-root="${root}"]`);
    if (!row) return;
    const last = row.querySelector('[data-f="last"]');
    const pct = row.querySelector('[data-f="pct"]');
    if (last) last.textContent = formatPrice(c, c.last);
    if (pct) { pct.className = `pct ${direction(c.chg)}`; pct.textContent = formatPct(c.pct); }
  }, { signal: sig });

  // A live weather refresh can move a posture — re-enrich (cached fetches).
  window.addEventListener("gf:data", (ev) => { if (ev.detail.scope === "regions" && !params.preview) enrichAll(); }, { signal: sig });

  // Cheap 1 Hz "as of" repaint (markets-board idiom).
  const asof = el.querySelector("#rad-asof");
  const asofTimer = setInterval(() => { const s = asOfLine(); if (asof.textContent !== s) asof.textContent = s; }, 1000);
  sig?.addEventListener("abort", () => clearInterval(asofTimer));
}
