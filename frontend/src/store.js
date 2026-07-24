// Mutable market store — the ONE frontend module with shared mutable state.
// All series are generated with seeded RNGs so every load is identical; the
// live pipeline overwrites these values with API data (see docs/data-sources.md).
//
// MUTATION CONTRACT — everything here is mutated IN PLACE (stable references;
// consumers re-read on gf:tick / gf:data, they never re-import):
//   * live.js hydration — patches `contracts` rows (last/prevSettle/range/…),
//     fills `liveSymbols`, splices `news` wholesale, patches `regions`
//     entries, flips `dataMode` fields, swaps cached daily bars via
//     replaceDaily();
//   * the sim loop (sim.js startTicks) — random-walks non-live contracts;
//   * PRO micro-ticks (sim.js setMicroTicks) — jitters live rows' `last`
//     only, clamped to liveAnchor±3 ticks.
// INVARIANT (enforced by repairQuote() after every mutation): dayLow ≤ last ≤
// dayHigh — the range is WIDENED to fit `last`, never tightened; history is
// clamped inside the range; chg/pct are always recomputed as last − prevSettle.
//
// The seeded fixture generators (mulberry32/makeIntraday/makeDaily) live here
// because they build this store's initial state from fixtures.js rows — housing
// them in sim.js would make store.js ⇄ sim.js circular, which the share
// bundler's require-time destructures cannot execute.

import { CONTRACTS, LIMIT_CAP_PCT } from "./fixtures.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const snap = (v, tick) => Math.round(v / tick) * tick;

// Intraday random walk from prevSettle to last (30 points).
function makeIntraday(c, n = 30) {
  const rng = mulberry32(hashSeed(c.symbol));
  const drift = (c.last - c.prevSettle) / n;
  const vol = Math.abs(c.prevSettle) * 0.0012;
  const pts = [c.prevSettle];
  let p = c.prevSettle;
  for (let i = 1; i < n - 1; i++) {
    p += drift + (rng() - 0.5) * 2 * vol;
    pts.push(snap(p, c.tick));
  }
  pts.push(c.last);
  return pts;
}

// ~260 daily OHLC bars (weekdays only), walking backward from prevSettle,
// with today's live bar appended last.
function makeDaily(c, n = 260) {
  const rng = mulberry32(hashSeed(c.symbol + ":daily"));
  const bars = [];
  const day = 24 * 3600 * 1000;
  let close = c.prevSettle;
  let t = new Date();
  t.setHours(0, 0, 0, 0);
  let cursor = t.getTime() - day; // yesterday backward
  const vol = Math.abs(c.prevSettle) * 0.011;
  while (bars.length < n) {
    const d = new Date(cursor);
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) {
      const chg = (rng() - 0.495) * 2 * vol;
      const open = snap(close - chg, c.tick);
      const hi = snap(Math.max(open, close) + rng() * vol * 0.7, c.tick);
      const lo = snap(Math.min(open, close) - rng() * vol * 0.7, c.tick);
      bars.push({ t: cursor, o: open, h: hi, l: lo, c: close });
      close = open;
    }
    cursor -= day;
  }
  bars.reverse();
  // Today's live bar.
  const hi = snap(Math.max(c.prevSettle, c.last) + vol * 0.25, c.tick);
  const lo = snap(Math.min(c.prevSettle, c.last) - vol * 0.2, c.tick);
  bars.push({ t: t.getTime(), o: c.prevSettle, h: hi, l: lo, c: c.last });
  return bars;
}

/* ---------- Data sanity layer (credibility hardening) ----------
   repairQuote() makes a quote self-consistent in place: the session range
   always contains `last` (WIDEN high/low — never fabricate a tighter range),
   history stays inside the widened range (clamp outliers), and chg/pct are
   always recomputed as last − prevSettle on the same basis. It runs on live
   hydration (live.js) and on every sim/micro step, so it must stay
   allocation-free — in-place mutation only, no new arrays/objects. */

export function repairQuote(c) {
  // Widen the session range to include last (the !(…) form also catches
  // null/NaN high/low by resetting them to last).
  if (!(c.dayHigh >= c.last)) c.dayHigh = c.last;
  if (!(c.dayLow <= c.last)) c.dayLow = c.last;
  // Consistent change basis: always last − prevSettle.
  c.chg = +(c.last - c.prevSettle).toFixed(4);
  c.pct = c.prevSettle ? +((c.chg / c.prevSettle) * 100).toFixed(2) : 0;
  // History must live inside the (widened) session range — clamp outliers.
  const h = c.history, lo = c.dayLow, hi = c.dayHigh;
  for (let i = 0; i < h.length; i++) {
    if (h[i] > hi) h[i] = hi;
    else if (h[i] < lo) h[i] = lo;
  }
  return c;
}

export const contracts = CONTRACTS.map((c) => {
  const history = makeIntraday(c);
  return repairQuote({
    ...c, chg: 0, pct: 0, history,
    dayHigh: Math.max(...history),
    dayLow: Math.min(...history),
    capPct: LIMIT_CAP_PCT[c.category] ?? 0.05,
  });
});

const dailyCache = new Map();
export function dailyBars(symbol) {
  if (!dailyCache.has(symbol)) {
    dailyCache.set(symbol, makeDaily(contracts.find((c) => c.symbol === symbol)));
  }
  return dailyCache.get(symbol);
}

export const bySymbol = (sym) => contracts.find((c) => c.symbol === sym);

/* ---------- Live-data adapter hooks (see live.js) ---------- */
// Symbols the backend is driving with real (delayed) prices. The sim tick loop
// skips these so real and simulated values never fight over the same contract.
export const liveSymbols = new Set();

// Overwrite a contract's cached daily bars with real ones (mutates in place so
// dailyBars() consumers keep the same array reference).
export function replaceDaily(symbol, bars) { dailyCache.set(symbol, bars); }
// Current provenance, read by the topbar badge and panel notes.
export const dataMode = { market: "sim", weather: "sim", news: "sim" };

// THE market-provenance resolver: one derivation of "what is this tape?", shared
// by the topbar badge (live.js setBadge) and every panel note that claims a mode.
// Duplicating the branch is how the board came to say "simulated" over delayed-real
// rows while the badge said MIXED — read this instead of re-deriving from dataMode.
//   sim   — no reachable backend (or none yet): fixtures + the sim tick loop
//   mixed — real prints for some rows; the rest (Euronext, canola) still simulated
//   live  — every contract is on the real delayed feed
export function marketMode() {
  const total = contracts.length;
  const liveCount = liveSymbols.size;
  // Zero real rows reads as "sim" even if dataMode still says live: a tape with
  // nothing real on it IS simulated, whatever the flag survived from.
  const state = dataMode.market !== "live" || liveCount === 0 ? "sim"
    : liveCount >= total ? "live" : "mixed";
  return { state, liveCount, simCount: total - liveCount, total };
}

// FX pairs the grain trade watches — computed FRESH from the live contract
// objects on every call. (The old module-load snapshot froze one number in the
// Forex panel while the board kept moving: an on-screen self-contradiction.)
const FX_WATCH = [["EURUSD", "EUR ⇒ USD"], ["GBPUSD", "GBP ⇒ USD"], ["USDJPY", "USD ⇒ JPY"], ["USDCAD", "USD ⇒ CAD"], ["USDBRL", "USD ⇒ BRL"], ["USDUAH", "USD ⇒ UAH"]];
export function fxPairs() {
  return FX_WATCH.map(([sym, pair]) => {
    const c = bySymbol(sym);
    return { pair, last: c.last, pct: c.pct, sym };
  });
}

/* ---------- News intelligence fixtures ---------- */
// impact: bull | bear | neutral (as tagged by the NLP pipeline, simulated here)

export const news = [
  { h: "Black Sea corridor insurers widen war-risk cover after drone strikes near Odesa grain berths", src: "Reuters", ago: "38 min", commodity: "Wheat", region: "Black Sea", impact: "bull" },
  { h: "US Corn Belt 6–10 day outlook turns hotter, drier through pollination window", src: "NWS CPC", ago: "1 h", commodity: "Corn", region: "US Midwest", impact: "bull" },
  { h: "Brazil's second-crop corn harvest passes 55%, ahead of five-year pace — AgRural", src: "AgRural", ago: "2 h", commodity: "Corn", region: "Brazil", impact: "bear" },
  { h: "Weekly export sales: soybeans top trade estimates at 1.42 MMT on China bookings", src: "USDA FAS", ago: "3 h", commodity: "Soybeans", region: "US", impact: "bull" },
  { h: "France soft wheat ratings slip 2 pts to 74% good/excellent — FranceAgriMer", src: "FranceAgriMer", ago: "5 h", commodity: "Milling wheat", region: "EU", impact: "bull" },
  { h: "Mississippi barge freight eases as St. Louis gauge recovers from low-water scare", src: "USDA AMS GTR", ago: "7 h", commodity: "Corn", region: "US Gulf", impact: "bear" },
  { h: "India weighs relaxing rice export curbs as monsoon coverage improves", src: "Bloomberg", ago: "9 h", commodity: "Rough rice", region: "India", impact: "bear" },
  { h: "Australia ABARES trims wheat crop outlook on dry west; east coast still favorable", src: "ABARES", ago: "12 h", commodity: "Wheat", region: "Australia", impact: "bull" },
  { h: "EU rapeseed crush margins firm as biodiesel demand lifts vegoil complex", src: "Argus", ago: "14 h", commodity: "Rapeseed", region: "EU", impact: "bull" },
  { h: "Argentina truck strike threat recedes after Rosario port wage deal", src: "Reuters", ago: "18 h", commodity: "Soybean meal", region: "Argentina", impact: "bear" },
];

// Fixture ages become synthetic timestamps at module load, so the existing
// newsAgo() render path makes them age with the page instead of freezing
// "38 min" forever. Live GDELT items later splice the whole array anyway.
{
  const AGO_MS = { min: 60_000, h: 3_600_000, d: 86_400_000 };
  const now = Date.now();
  for (const n of news) {
    const m = /^(\d+)\s*(min|h|d)$/.exec(n.ago || "");
    if (m) { n.t = now - Number(m[1]) * AGO_MS[m[2]]; n.ago = null; }
  }
}

/* ---------- Weather & crop condition fixtures ---------- */
// anomalies vs 30-yr normals; ndvi = index vs 5-yr average (1.00 = normal)

// Region status derived FROM the anomaly numbers (never a canned chip that can
// contradict live data). 3-state scale:
//   Stressed — |temp| ≥ 4°C, or precip ≤ −60% or ≥ +120%
//   Watch    — |temp| ≥ 2°C, or precip ≤ −35% or ≥ +60%
//   Near avg — otherwise
export function regionStatus(tempAnomC, precipAnomPct) {
  const t = Math.abs(tempAnomC);
  if (t >= 4 || precipAnomPct <= -60 || precipAnomPct >= 120) return "Stressed";
  if (t >= 2 || precipAnomPct <= -35 || precipAnomPct >= 60) return "Watch";
  return "Near avg";
}

export const regions = [
  { name: "US Corn Belt (West)", crop: "Corn · Soybeans", tempAnom: 2.1, precipAnom: -34, ndvi: 0.94, note: "Heat ridge building into pollination" },
  { name: "US Corn Belt (East)", crop: "Corn · Soybeans", tempAnom: 1.2, precipAnom: -12, ndvi: 0.99, note: "Adequate subsoil moisture" },
  { name: "US Southern Plains", crop: "HRW Wheat", tempAnom: 0.4, precipAnom: 8, ndvi: 1.03, note: "Harvest wrapping up" },
  { name: "Paris Basin", crop: "Milling wheat · Rapeseed", tempAnom: 0.9, precipAnom: -18, ndvi: 0.97, note: "Dryness trimming late yields" },
  { name: "Ukraine (Central)", crop: "Corn · Wheat", tempAnom: 1.6, precipAnom: -26, ndvi: 0.92, note: "Stress in Cherkasy, Poltava" },
  { name: "Argentine Pampas", crop: "Wheat (planting)", tempAnom: -0.8, precipAnom: 22, ndvi: 1.05, note: "Good early wheat establishment" },
  { name: "Mato Grosso", crop: "Safrinha corn", tempAnom: 0.2, precipAnom: -5, ndvi: 1.01, note: "Harvest weather favorable" },
  { name: "Australian Wheat Belt (W)", crop: "Wheat · Canola", tempAnom: 1.1, precipAnom: -41, ndvi: 0.88, note: "WA dryness a live concern" },
];
