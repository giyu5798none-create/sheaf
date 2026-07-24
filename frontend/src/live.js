// Live-data adapter. Fixtures render instantly; this fetches real (delayed)
// data from the backend on boot, mutates the shared data.js objects IN PLACE,
// and dispatches the same events the render layer already listens to — so no
// page/render code needs to change. If the backend is unreachable (or we're
// running as the offline email bundle over file://), the app stays on its
// simulated fixtures and the badge says so.
//
// Provenance is honest at all times via the #data-badge chip:
//   SIMULATED · DELAYED ~10 MIN · UNOFFICIAL · MIXED · N LIVE / M SIM · STALE · Xm
// The staleness claim is computed, not asserted: we record the backend's
// fetchedAt for each quotes poll and flip the badge to STALE past 15 min.
//
// Named imports/exports only — the share bundler (bundle.py) requires it.

import { bySymbol, regions, liveSymbols, replaceDaily, dataMode, microTicksOn, news, repairQuote } from "./data.js";
import { marketMode } from "./store.js";
import { authToken } from "./auth.js";

// window.GRAINFLOW_API is the pre-rebrand spelling — deprecated fallback,
// REMOVE AFTER 2026-10-23 (see storage.js).
const API = window.SHEAF_API || window.GRAINFLOW_API || "http://127.0.0.1:8000";
const QUOTE_POLL_MS = 60_000;
const REGION_POLL_MS = 30 * 60_000;
const NEWS_POLL_MS = 10 * 60_000;
const TIMEOUT_MS = 2500;
const MAX_FAILS = 3;

const STALE_MS = 15 * 60_000;

let quoteFails = 0;
let started = false;
// Wall time of the freshest real quote: the backend's fetchedAt when parsable
// (catches a reachable backend serving a stale cache), else our poll time.
let lastQuotesAt = null;

export function lastQuotesTime() { return lastQuotesAt; }

// True when the live feed's newest print is older than the badge's STALE line.
// Anything that would otherwise assert "~10 min" has to ask first: past this
// threshold the delay is no longer ~10 minutes and saying so is a false claim.
export function feedStale() {
  return dataMode.market === "live" && lastQuotesAt != null && Date.now() - lastQuotesAt > STALE_MS;
}

// Exported for the Phase-4 page-scoped fetches (contract page's curve/COT
// panels, positioning, S&D) so every caller shares the same API base +
// timeout. Callers over file:// must never call this — they own the
// location.protocol zero-fetch guard at their call sites.
export async function getJSON(path) {
  // Snapshot builds (build_share.py --snapshot) embed real API responses as
  // window.__SHEAF_SNAPSHOT so the single-file HTML shows REAL frozen data with
  // no backend. When present, every fetch resolves from it (any protocol).
  const snap = window.__SHEAF_SNAPSHOT;
  if (snap) {
    if (Object.prototype.hasOwnProperty.call(snap, path)) return snap[path];
    throw new Error(`${path} → not in snapshot`);
  }
  // Session attached when one exists: the Pro data routes (COT/S&D/curve) are
  // enforced server-side now. Free routes ignore the header, so one seam
  // serves every caller.
  const token = authToken();
  const res = await fetch(API + path, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!res.ok) {
    const err = new Error(`${path} → ${res.status}`);
    err.status = res.status; // callers tell gated (401/403) apart from down
    throw err;
  }
  return res.json();
}

/* ---------- hydration: mutate shared objects in place, then announce ---------- */

function hydrateQuote(row) {
  if (row.mode === "sim") return false;
  const c = bySymbol(row.symbol);
  if (!c || row.last == null) return false;
  const dir = row.last > c.last ? "up" : row.last < c.last ? "down" : "flat";

  c.last = row.last;
  if (row.prevSettle != null) c.prevSettle = row.prevSettle;
  if (row.volume != null) c.volume = row.volume;
  c.oi = row.oi; // may be null → UI renders "—"
  if (row.month) c.month = row.month;
  if (row.dayHigh != null) c.dayHigh = row.dayHigh;
  if (row.dayLow != null) c.dayLow = row.dayLow;
  if (Array.isArray(row.history) && row.history.length) {
    c.history.splice(0, c.history.length, ...row.history); // keep same array reference
  }
  // Real prices are truth — no caps here. repairQuote only reconciles the
  // snapshot with itself: widens high/low to include last (feed snapshots can
  // carry a last outside their own high/low), clamps history into the range,
  // and recomputes chg/pct on the settle basis.
  repairQuote(c);
  c.liveAnchor = c.last; // PRO micro-ticks oscillate around (and revert to) this real print
  liveSymbols.add(c.symbol);
  window.dispatchEvent(new CustomEvent("gf:tick", { detail: { symbol: c.symbol, dir } }));
  return true;
}

// Symbols whose real-bars fetch failed. The contract page checks this on
// render and shows a "live history unavailable" chip whose Retry re-calls
// hydrateBars; a later success dispatches gf:data {scope:"bars"}, which both
// clears the chip and redraws the chart.
export const failedBars = new Set();

export async function hydrateBars(symbol) {
  try {
    const data = await getJSON(`/api/bars/${symbol}?days=260`);
    if (data.source !== "yahoo" || !data.bars?.length) return; // backend up but no real history — sim bars stand, honestly labeled
    failedBars.delete(symbol);
    replaceDaily(symbol, data.bars);
    window.dispatchEvent(new CustomEvent("gf:data", { detail: { scope: "bars", symbol } }));
  } catch {
    failedBars.add(symbol); // simulated bars stay in place; contract page surfaces the failure
  }
}

function hydrateRegion(row) {
  const r = regions.find((x) => x.name === row.name);
  if (!r) return false;
  let changed = false;
  if (row.tempAnom != null) { r.tempAnom = row.tempAnom; changed = true; }
  if (row.precipAnom != null) { r.precipAnom = row.precipAnom; changed = true; }
  if (row.condition) r.condition = row.condition; // new field, additive
  // r.ndvi is deliberately left simulated (no real NDVI source yet).
  return changed;
}

// Identity of a rendered list: url when the item has one (real GDELT rows),
// else the headline (fixtures). Order-sensitive — a reordered wire is a real
// change a reader should see.
const newsKey = (items) => items.map((n) => n.url || n.h).join("\n");

// Real GDELT headlines: wholesale splice of the shared array (same reference
// every consumer holds) so the list is never a fixture/real mix. Empty ≠ live —
// a reachable backend with no ingested rows keeps fixtures + SIMULATED badge.
function hydrateNews(rows) {
  if (!Array.isArray(rows) || !rows.length) return false;
  const items = rows.map((r) => {
    const t = r.seendate ? Date.parse(r.seendate) : NaN;
    return {
      h: r.h, src: r.src, url: r.url,
      t: Number.isFinite(t) ? t : null, ago: null,
      commodity: r.commodity, region: r.region,
      impact: null, // hard rule: real items carry NO fabricated directional tag
    };
  });
  // Most 10-min polls re-serve the exact same headlines, and every gf:data
  // news event costs its five listeners a full innerHTML swap (news page,
  // wire widget, dashboard, markets, contract) — mid-read, for nothing.
  // Same items in the same order ⇒ there is nothing to tell them about.
  // (Guarded on the mode flip so the first fixtures→real hydration always
  // lands, whatever the keys look like.)
  if (dataMode.news === "live" && newsKey(items) === newsKey(news)) return false;
  news.splice(0, news.length, ...items);
  dataMode.news = "live";
  window.dispatchEvent(new CustomEvent("gf:data", { detail: { scope: "news" } }));
  return true;
}

/* ---------- badge ---------- */

// Market provenance changes are otherwise SILENT: the fallback path clears
// liveSymbols and flips dataMode without dispatching anything, and the sim tick
// loop is session-gated, so a tick-driven label can keep claiming "delayed"
// long after the feed died. Every setBadge() call site is a transition point,
// so panels that name the mode can listen for gf:data {scope:"mode"} instead of
// polling. (Markets already repaints its note on the as-of timer it owns.)
let lastMode = null;
function announceMode() {
  const { state } = marketMode();
  if (state === lastMode) return;
  const first = lastMode === null; // boot paint — consumers render fresh anyway
  lastMode = state;
  if (!first) window.dispatchEvent(new CustomEvent("gf:data", { detail: { scope: "mode", state } }));
}

function setBadge() {
  announceMode();
  const el = document.getElementById("data-badge");
  if (!el) return;
  const { state, liveCount, simCount } = marketMode();
  const newsNote = dataMode.news === "live"
    ? " News: real GDELT headlines (no impact tags)."
    : " News: simulated.";
  // Data-age truth: the delayed-feed claim is computed from the actual fetch
  // age, never asserted. Past 15 min the badge stops claiming ~10 min.
  const age = lastQuotesAt != null ? Math.max(0, Date.now() - lastQuotesAt) : null;
  const stale = dataMode.market === "live" && age != null && age > STALE_MS;
  let text, title;
  if (stale) {
    const mins = Math.max(1, Math.round(age / 60_000));
    text = `STALE · ${mins}m`;
    title = `Live feed last refreshed ${mins} min ago — prices may be out of date (delayed, unofficial demo feed).` + newsNote;
  } else if (state === "live") {
    text = "DELAYED ~10 MIN · UNOFFICIAL";
    title = "All market data is delayed, unofficial demo data." + newsNote;
  } else if (state === "mixed") {
    text = `MIXED · ${liveCount} LIVE / ${simCount} SIM`;
    title = `${liveCount} contracts on delayed real data; ${simCount} still simulated `
          + `(Euronext has no free feed). Weather: ${dataMode.weather}.` + newsNote;
  } else if (dataMode.news === "live") {
    text = "SIMULATED · LIVE NEWS";
    title = "Market and weather data are simulated — but news headlines are real (GDELT, no impact tags).";
  } else {
    text = "SIMULATED";
    title = "No backend reachable — all data is simulated.";
  }
  if (microTicksOn()) {
    text += " + PRO PREVIEW";
    title += " PRO preview: micro-ticks are simulated microstructure oscillating ±3 ticks around the real delayed prices.";
  }
  // Snapshot build: REAL data, but frozen at export — say so honestly and don't
  // let the stale-age math scream "STALE · 4320m" when opened days later.
  if (window.__SHEAF_SNAPSHOT) {
    text = "SNAPSHOT · DELAYED·UNOFFICIAL" + (microTicksOn() ? " · PRO PREVIEW" : "");
    title = `Real delayed market/positioning/USDA data, frozen as a snapshot exported ${window.__SHEAF_SNAPSHOT_AT || ""}. It does not update live.` + newsNote;
  }
  el.textContent = text;
  el.title = title;
  el.classList.toggle("badge-live", (dataMode.market === "live" && !stale) || !!window.__SHEAF_SNAPSHOT);
  el.classList.toggle("badge-stale", stale && !window.__SHEAF_SNAPSHOT);
  el.hidden = false;
}

/* ---------- backend-down banner ---------- */
// Shown when MAX_FAILS trips and the app degrades to simulated data. Fixed
// under the topbar, role="status", dismissible; Retry forces an immediate poll
// and a successful re-hydrate auto-clears it. No animation — reduced-motion
// safe by construction.

let bannerDismissed = false;

function feedBanner(show) {
  let el = document.getElementById("feed-banner");
  if (!show) {
    if (el) el.remove();
    bannerDismissed = false; // next outage may announce itself again
    return;
  }
  if (bannerDismissed || el) return;
  el = document.createElement("div");
  el.id = "feed-banner";
  el.className = "feed-banner";
  el.setAttribute("role", "status");
  el.innerHTML = `
    <span>Live feed unreachable — showing simulated data.</span>
    <button type="button" class="fb-retry">Retry</button>
    <button type="button" class="fb-close" aria-label="Dismiss">&times;</button>`;
  el.querySelector(".fb-retry").addEventListener("click", () => { refreshQuotes(); });
  el.querySelector(".fb-close").addEventListener("click", () => { bannerDismissed = true; el.remove(); });
  document.body.appendChild(el);
}

/* ---------- polling + fallback ---------- */

async function refreshQuotes() {
  try {
    const rows = await getJSON("/api/quotes");
    let newest = 0;
    for (const r of rows) {
      if (r.fetchedAt) { const t = Date.parse(r.fetchedAt); if (t > newest) newest = t; }
    }
    const any = rows.map(hydrateQuote).some(Boolean);
    if (any) {
      dataMode.market = "live";
      lastQuotesAt = newest || Date.now();
      feedBanner(false); // feed is back — auto-clear the outage banner
    }
    quoteFails = 0;
    setBadge();
    return any;
  } catch {
    if (++quoteFails >= MAX_FAILS) {
      // give the contracts back to the sim loop
      liveSymbols.clear();
      dataMode.market = "sim";
      feedBanner(true);
    }
    setBadge(); // even mid-retry: keeps the badge's age claim honest as data ages
    return false;
  }
}

async function refreshRegions() {
  try {
    const rows = await getJSON("/api/regions");
    const any = rows.map(hydrateRegion).some(Boolean);
    if (any) {
      dataMode.weather = "live";
      window.dispatchEvent(new CustomEvent("gf:data", { detail: { scope: "regions" } }));
    }
    setBadge();
  } catch { /* keep simulated regions */ }
}

async function refreshNews() {
  try {
    if (hydrateNews(await getJSON("/api/news?limit=30"))) setBadge();
  } catch { /* keep what's showing: fixtures, or last real items (stale but still real — ago recomputes at render) */ }
}

export function boot() {
  if (started) return;
  started = true;
  // The offline email bundle runs from file:// — never try to reach a backend.
  if (location.protocol === "file:" && !window.__SHEAF_SNAPSHOT) { setBadge(); return; }
  setBadge(); // initial "SIMULATED" until the first fetch lands

  refreshQuotes().then((any) => {
    if (any) liveSymbols.forEach((sym) => hydrateBars(sym));
  });
  refreshRegions();
  refreshNews();

  setInterval(refreshQuotes, QUOTE_POLL_MS);
  setInterval(refreshRegions, REGION_POLL_MS);
  setInterval(refreshNews, NEWS_POLL_MS);
}
