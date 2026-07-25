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

import { RADAR_ROOTS, radarSync, computeRadar, tiltMeter, sparkline, leanStrip, radarFlips } from "../radar.js";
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

/* ---------- posture flips (server snapshots — the app has no memory) ---------- */

const FLIP_WINDOW_DAYS = 7;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Whole days between a snapshot date and today. Both sides are anchored at
// local noon so a DST shift or a UTC-vs-local boundary can't slide the count.
function flipAgeDays(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const then = new Date(y, m - 1, d, 12);
  const now = new Date();
  return Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12) - then) / 86400000);
}

function flipWhen(iso) {
  const age = flipAgeDays(iso);
  if (age <= 0) return "today";
  if (age === 1) return "yesterday";
  const [y, m, d] = iso.split("-").map(Number);
  return DAYS[new Date(y, m - 1, d, 12).getDay()];
}

// "Flipped Mon · Neutral → Lean bullish". Absent when there's no recent flip —
// silence, never a claim that nothing moved (see radarFlips' null contract).
//
// The bands come from the server's daily snapshot, which always scores every
// factor the DATA allows. A free account's live read is deliberately narrower
// (positioning/fundamentals/curve are Pro), so its tilt can legitimately differ
// from the flip's — the title says which posture this is so the two numbers
// sitting side by side never read as the product contradicting itself.
function flipChip(flip, read) {
  if (!flip) return "";
  const dir = flip.score > flip.from_score ? "up" : flip.score < flip.from_score ? "down" : "flat";
  const cov = read ? read.composite.coverage : null;
  const scope = cov != null && cov < flip.coverage
    ? ` Scored from ${esc(flip.coverage)} factors; your view shows ${esc(cov)}.`
    : "";
  return `<span class="rad-flip rad-${esc(dir)}" title="Posture change on ${esc(flip.date)}, from Sheaf's daily snapshot.${scope}">
    <b>Flipped ${esc(flipWhen(flip.date))}</b> · ${esc(flip.from_band)} → ${esc(flip.to_band)}</span>`;
}

// The focus panel's one line of context under the chip. When the reader's live
// coverage is narrower than the snapshot's, say so plainly — a free account
// comparing its own tilt against the flip deserves the reason, not a mystery.
function flipScopeNote(flip, read) {
  const cov = read ? read.composite.coverage : null;
  if (cov != null && cov < flip.coverage) {
    return `Sheaf's daily snapshot scored this from ${flip.coverage} factors; your view shows ${cov}, so the tilt above can differ.`;
  }
  return "Posture changed from the previous session's snapshot — the factor detail below is today's.";
}

/* ---------- left: scan-list row ---------- */

function rowHtml(read, selected, flip) {
  const c = read.contract;
  const cmp = read.composite;
  return `
  <article class="rad-row${selected ? " sel" : ""}" data-root="${esc(read.root)}" tabindex="0" role="button" aria-pressed="${selected ? "true" : "false"}" aria-label="${esc(read.name)} — ${esc(cmp.band)} ${tiltNum(cmp.tilt)}${flip ? `, flipped ${esc(flipWhen(flip.date))} from ${esc(flip.from_band)}` : ""}">
    <div class="rad-row-top">
      <span class="rad-row-id"><b class="sym">${esc(read.root)}</b><span class="rad-row-name">${esc(read.name)}${monthTag(c)}</span></span>
      <span class="rad-row-px"><span class="rad-px" data-f="last">${formatPrice(c, c.last)}</span><span class="pct ${direction(c.chg)}" data-f="pct">${formatPct(c.pct)}</span></span>
    </div>
    <div class="rad-row-bot rad-${tiltDir(cmp.tilt)}">
      <span class="rad-row-tilt"><span class="rad-row-band">${esc(cmp.band)}</span><span class="rad-row-num">${tiltNum(cmp.tilt)}</span></span>
      ${leanStrip(read)}
    </div>
    ${flip ? `<div class="rad-row-flip">${flipChip(flip, read)}</div>` : ""}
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

function focusHtml(read, flip) {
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
    ${flip ? `<div class="rad-focus-flip">${flipChip(flip, read)}<span class="rad-flip-sub">${esc(flipScopeNote(flip, read))}</span></div>` : ""}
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
  const flips = new Map(); // root → its most recent flip inside the window

  function paintRow(root) {
    const row = list.querySelector(`.rad-row[data-root="${root}"]`);
    if (row) row.outerHTML = rowHtml(reads.get(root), root === radState.root, flips.get(root));
  }
  function paintFocus() {
    focus.innerHTML = focusHtml(reads.get(radState.root), flips.get(radState.root));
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
  function enrichOne(root) {
    return computeRadar(root).then((read) => {
      if (sig?.aborted) return;
      reads.set(root, read);
      paintRow(root);
      if (root === radState.root) paintFocus();
    }).catch(() => { /* row keeps its sync read; factors show "—"/"needs live backend" */ });
  }
  function enrichAll() {
    RADAR_ROOTS.forEach(enrichOne);
  }
  if (!params.preview) enrichAll();

  // Recent posture changes (server snapshots). Free for every tier, and purely
  // additive: a null feed leaves every row exactly as it is.
  if (!params.preview) {
    radarFlips().then((list) => {
      if (sig?.aborted || !list) return;
      for (const f of list) {
        if (flipAgeDays(f.date) > FLIP_WINDOW_DAYS) continue;
        const seen = flips.get(f.root);
        if (!seen || f.date > seen.date) flips.set(f.root, f);
      }
      if (!flips.size) return; // nothing recent — don't repaint for nothing
      flips.forEach((_f, root) => paintRow(root));
      if (flips.has(radState.root)) paintFocus();
    }).catch(() => { /* flips are additive — the board stands without them */ });
  }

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

  // Data that MOVES a posture → recompute it. Both cases matter:
  //   regions — a weather refresh feeds the weather factor.
  //   bars    — momentum is computed from daily bars, and at first paint those
  //             are still the SIMULATED fixture history: live.js swaps in the
  //             real ~260 bars per symbol asynchronously. Without this the page
  //             keeps a posture derived from simulated history all session, and
  //             then contradicts both the flip feed and /api/radar/history.
  //             (Price ticks deliberately do NOT recompute — they only patch
  //             the price cells; a 300ms micro-tick can't move a factor.)
  window.addEventListener("gf:data", (ev) => {
    if (params.preview) return;
    if (ev.detail.scope === "regions") enrichAll();
    else if (ev.detail.scope === "bars" && RADAR_ROOTS.includes(ev.detail.symbol)) enrichOne(ev.detail.symbol);
  }, { signal: sig });

  // Cheap 1 Hz "as of" repaint (markets-board idiom).
  const asof = el.querySelector("#rad-asof");
  const asofTimer = setInterval(() => { const s = asOfLine(); if (asof.textContent !== s) asof.textContent = s; }, 1000);
  sig?.addEventListener("abort", () => clearInterval(asofTimer));
}
