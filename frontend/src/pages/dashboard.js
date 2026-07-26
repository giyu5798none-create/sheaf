// Logged-in home — a dense ops-dashboard overview (Phase 5B). It exists so a
// trader lands on their desk, not a bare quote board. Assembled almost entirely
// from existing renderers: market-open status, a Grain Radar posture snapshot,
// top movers, the day-change heatmap, the user's watchlist, the news wire, and
// the next report catalysts — each panel deep-links to its full page. Full-bleed
// (view-wide). The logged-OUT landing stays home.js; main.js dispatches by auth.
// Named single-line imports/exports — the share bundler requires it.

import { contracts, bySymbol, reportCalendar, news } from "../data.js";
import { RADAR_ROOTS, radarSync, computeRadar, radarBandRead, tiltMeter, leanStrip, radarFlips } from "../radar.js";
import { renderTopMovers, renderHeatmap, sessionInfo, tpanelHead, asOfLine } from "../components.js";
import { formatPrice, formatPct, direction, monthTag, esc, newsAgo } from "../format.js";
import { currentUser, tier } from "../auth.js";
import { pinnedRoot } from "../pin.js";
import { starredSymbols } from "../watchlist.js";
import { mountOnboarding } from "../onboarding.js";
import { pageSignal } from "../router.js";
import { track, navOnce } from "../telemetry.js";

const throttled = (fn, ms) => { let t = 0; return (...a) => { const n = Date.now(); if (n - t >= ms) { t = n; fn(...a); } }; };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function greeting() { const h = new Date().getHours(); return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; }
function untilLabel(when, now = new Date()) {
  const ms = when - now;
  if (ms <= 0) return "now";
  const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000);
  if (d > 0) return `in ${d}d ${h}h`;
  const m = Math.floor((ms % 3600000) / 60000);
  return `in ${h}h ${m}m`;
}

/* ---------- panels (all reuse shared markup/renderers) ---------- */

// Which grains this account sees the factors of (F3) — the Radar page owns the
// pin UI; here the lock is just a quieter row.
const locked = (root) => tier() !== "pro" && root !== pinnedRoot();

// Inert (no interpolation).
const LOCK_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>`;

// A Grain Radar posture row → click opens #/radar. Two lines so it never
// overflows: id + price on top, tilt meter + factor lean-strip below. A locked
// root keeps its published tilt and band — only the factor strip goes.
function radarRow(read) {
  const c = read.contract;
  const lean = read.locked
    ? `<span class="dash-rrow-lock" title="Factor detail is Pro — or make ${esc(read.name)} your pinned grain">${LOCK_SVG}</span>`
    : leanStrip(read);
  return `
    <a class="dash-rrow" href="#/radar" data-root="${esc(read.root)}" title="Open ${esc(read.name)} in Grain Radar">
      <span class="dash-rrow-top">
        <span class="dash-rrow-id"><b>${esc(read.root)}</b><span class="dash-rrow-name">${esc(read.name)}${monthTag(c)}</span></span>
        <span class="dash-rrow-px"><span class="dash-rrow-last" data-f="last">${formatPrice(c, c.last)}</span><span class="pct ${direction(c.chg)}" data-f="pct">${formatPct(c.pct)}</span></span>
      </span>
      <span class="dash-rrow-bot">${tiltMeter(read.composite, { compact: true })}${lean}</span>
    </a>`;
}

// Instant placeholder, already wearing its lock state so the enrich never has to
// take a factor strip back off the screen.
const baseRead = (root) => (locked(root) ? { ...radarSync(root), locked: true, snapshot: false } : radarSync(root));

// Recent posture changes across the complex (server snapshots — F2). THREE
// distinct states, deliberately: rows, an honest "nothing changed" (which is
// real market information, not an error), and an unavailable feed. Collapsing
// the last two would put words in the market's mouth.
const FLIP_DAYS = 30;

function flipRows(list) {
  if (list === null) return `<div class="dash-empty">Recent posture changes need the live backend.</div>`;
  if (!list.length) {
    return `<div class="dash-flip-quiet">
      <b>No posture changes in ${FLIP_DAYS} days.</b>
      <span>Every grain has held its read — a quiet market is a market call too.</span>
    </div>`;
  }
  return `<div class="trows">${list.slice(0, 6).map((f) => {
    const c = bySymbol(f.root);
    const dir = f.score > f.from_score ? "up" : f.score < f.from_score ? "down" : "flat";
    return `
    <a class="trow dash-flip" href="#/radar" data-root="${esc(f.root)}" title="Open ${esc(c ? c.name : f.root)} in Grain Radar">
      <span class="t-name">${esc(f.root)}<span class="t-sub">${esc(f.from_band)} → ${esc(f.to_band)}</span></span>
      <span class="cash-vals">
        <span class="t-val ${esc(dir)}">${f.score > 0 ? "+" : ""}${esc(f.score)}</span>
        <span class="cash-basis">${esc(flipDate(f.date))}</span>
      </span>
    </a>`;
  }).join("")}</div>`;
}

// "Jul 22" — the snapshot date, short. Noon-anchored so the local date can't
// slide a day against the server's ISO date.
function flipDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${new Date(y, m - 1, d, 12).getDate()}`;
}

function watchRows() {
  const list = starredSymbols().map(bySymbol).filter(Boolean);
  if (!list.length) return `<div class="dash-empty">Star contracts from the board to build your watchlist.</div>`;
  return `<div class="trows">${list.map((c) => `
    <a class="trow" href="#/contract/${esc(c.symbol)}" data-wl="${esc(c.symbol)}">
      <span class="t-name">${esc(c.symbol)}<span class="t-sub">${esc(c.name)}${monthTag(c)}</span></span>
      <span class="cash-vals"><span class="t-val">${formatPrice(c, c.last)}</span><span class="pct ${direction(c.chg)}">${formatPct(c.pct)}</span></span>
    </a>`).join("")}</div>`;
}

const wireRows = () => news.slice(0, 6).map((n) => `<div class="wire-row"><time>${esc(newsAgo(n))}</time><p>${esc(n.h)}</p></div>`).join("");

const catRows = () => reportCalendar().slice(0, 4).map((r) => `
  <div class="trow">
    <span class="t-name">${esc(r.name)}<span class="t-sub">${esc(r.src)}</span></span>
    <span class="cash-vals"><span class="t-val">${MONTHS[r.when.getMonth()]} ${r.when.getDate()}</span><span class="cash-basis">${untilLabel(r.when)}</span></span>
  </div>`).join("");

/* ---------- render ---------- */

export function render(el) {
  el.classList.add("view-wide");
  const sig = pageSignal();
  sig?.addEventListener("abort", () => el.classList.remove("view-wide"));

  const u = currentUser();
  const name = u && u.name ? u.name : (u ? u.email.split("@")[0] : "trader");

  el.innerHTML = `
    <header class="dash-head">
      <div class="dash-hello"><span class="microlabel">Your desk</span><h1>${greeting()}, ${esc(name)}.</h1></div>
      <div class="dash-status">
        ${sessionInfo().map((s) => `<span class="status-chip ${s.open ? "open" : ""}"><span class="dot" aria-hidden="true"></span>${esc(s.name)}<span class="state">${s.open ? "Open" : "Closed"}</span><span class="until">· ${esc(s.label)}</span></span>`).join("")}
        <span class="tp-asof" id="dash-asof">${asOfLine()}</span>
      </div>
    </header>

    <div class="dash-grid">
      <section class="tpanel dash-wide" aria-label="Grain Radar snapshot">
        ${tpanelHead("Grain Radar", "posture across the grain complex", `<a class="tp-link" href="#/radar">open ↗</a>`)}
        <div class="dash-radar" id="dash-radar">${RADAR_ROOTS.map((r) => radarRow(baseRead(r))).join("")}</div>
      </section>

      <section class="tpanel" aria-label="Recent posture flips">
        ${tpanelHead("Posture flips", `changes in the last ${FLIP_DAYS} days`, `<a class="tp-link" href="#/radar">radar ↗</a>`)}
        <div id="dash-flips"><div class="dash-empty">Loading recent posture changes…</div></div>
      </section>

      <section class="tpanel" aria-label="Top movers">
        ${tpanelHead("Top movers", "% vs settle", `<a class="tp-link" href="#/markets">board ↗</a>`)}
        <div id="dash-movers"></div>
      </section>

      <section class="tpanel" aria-label="Watchlist">
        ${tpanelHead("Watchlist", "your starred contracts", `<a class="tp-link" href="#/screener">screener ↗</a>`)}
        <div id="dash-onboard"></div>
        <div id="dash-watch">${watchRows()}</div>
      </section>

      <section class="tpanel" aria-label="Day change heatmap">
        ${tpanelHead("Day change", "% vs settle")}
        <div id="dash-heat"></div>
      </section>

      <section class="tpanel" aria-label="News wire">
        ${tpanelHead("Wire", "latest headlines", `<a class="tp-link" href="#/news">all news ↗</a>`)}
        <div class="trows" id="dash-wire">${wireRows()}</div>
      </section>

      <section class="tpanel" aria-label="Next catalysts">
        ${tpanelHead("Next catalysts", "USDA & crop reports", `<a class="tp-link" href="#/news">calendar ↗</a>`)}
        <div class="trows" id="dash-cats">${catRows()}</div>
      </section>
    </div>`;

  const radarWrap = el.querySelector("#dash-radar");
  renderTopMovers(el.querySelector("#dash-movers"), contracts);
  renderHeatmap(el.querySelector("#dash-heat"), contracts);
  // First-run activation checklist — owns its own markup, storage and listeners.
  mountOnboarding(el.querySelector("#dash-onboard"), sig);

  // Radar enrich (cached backend calls in radar.js) → swap each row in place.
  // Locked roots take the band-read path — the published snapshot, no gated
  // fetches (see the Radar page for the same split).
  const enrichRadar = (root) => (locked(root) ? radarBandRead(root) : computeRadar(root)).then((read) => {
    if (sig?.aborted) return;
    const row = radarWrap.querySelector(`.dash-rrow[data-root="${root}"]`);
    if (row) row.outerHTML = radarRow(read);
  }).catch(() => { /* sync row stands */ });
  RADAR_ROOTS.forEach(enrichRadar);

  // The pin moved (another tab, or the server's pin arriving after this page
  // painted — this is the post-login landing, so that race lands here first).
  window.addEventListener("gf:pin", () => {
    if (sig?.aborted) return;
    RADAR_ROOTS.forEach((root) => {
      const row = radarWrap.querySelector(`.dash-rrow[data-root="${root}"]`);
      if (row) row.outerHTML = radarRow(baseRead(root));
    });
    RADAR_ROOTS.forEach(enrichRadar);
  }, { signal: sig });

  const paintFlips = () => radarFlips(FLIP_DAYS).then((list) => {
    if (sig?.aborted) return;
    const host = el.querySelector("#dash-flips");
    if (host) host.innerHTML = flipRows(list);
    // Success path only — the catch below renders the "unavailable" state,
    // which is not a feed the reader got to see.
    if (host && navOnce("flip_feed_view")) {
      track("flip_feed_view", { count: Array.isArray(list) ? list.length : 0 });
    }
  }).catch(() => {
    const host = el.querySelector("#dash-flips");
    if (host) host.innerHTML = flipRows(null);
  });
  paintFlips();

  // Live: throttled redraws + in-place radar price patch.
  const redrawMovers = throttled(() => renderTopMovers(el.querySelector("#dash-movers"), contracts), 1000);
  const redrawHeat = throttled(() => renderHeatmap(el.querySelector("#dash-heat"), contracts), 1000);
  window.addEventListener("gf:tick", (ev) => {
    redrawMovers();
    redrawHeat();
    const row = radarWrap.querySelector(`.dash-rrow[data-root="${ev.detail.symbol}"]`);
    if (row) {
      const c = bySymbol(ev.detail.symbol);
      const last = row.querySelector('[data-f="last"]'), pct = row.querySelector('[data-f="pct"]');
      if (last) last.textContent = formatPrice(c, c.last);
      if (pct) { pct.className = `pct ${direction(c.chg)}`; pct.textContent = formatPct(c.pct); }
    }
  }, { signal: sig });
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "news") { const w = el.querySelector("#dash-wire"); if (w) w.innerHTML = wireRows(); }
    if (ev.detail.scope === "regions") RADAR_ROOTS.forEach(enrichRadar); // weather is a Radar factor
    // Momentum comes from daily bars, which start out SIMULATED and are
    // replaced per symbol as live.js fetches the real history — recompute that
    // root, or the snapshot keeps a posture the Radar page and API disagree with.
    if (ev.detail.scope === "bars" && RADAR_ROOTS.includes(ev.detail.symbol)) enrichRadar(ev.detail.symbol);
  }, { signal: sig });
  window.addEventListener("gf:watchlist", () => { const w = el.querySelector("#dash-watch"); if (w) w.innerHTML = watchRows(); }, { signal: sig });

  const asof = el.querySelector("#dash-asof");
  const asofTimer = setInterval(() => { const s = asOfLine(); if (asof.textContent !== s) asof.textContent = s; }, 1000);
  sig?.addEventListener("abort", () => clearInterval(asofTimer));
}
