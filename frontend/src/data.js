// Simulated market fixtures. Realistic contracts, units, and price levels;
// all series are generated with seeded RNGs so every load is identical.
// The live pipeline replaces this module with API calls (see docs/data-sources.md).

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

// tick = minimum price increment in quote units. month: null = continuous
// front month / spot (no delivery month); volume/oi: null = not applicable
// (spot FX, index futures via the free feed).
const CONTRACTS = [
  // ── Grains & Oilseeds (CBOT) ──
  { symbol: "ZC", name: "Corn", exchange: "CBOT", category: "Grains & Oilseeds", month: "Dec 26", unit: "¢/bu", quote: "eighths", tick: 0.25, prevSettle: 443.25, last: 448.5, volume: 182430, oi: 611204 },
  { symbol: "ZW", name: "Wheat (SRW)", exchange: "CBOT", category: "Grains & Oilseeds", month: "Sep 26", unit: "¢/bu", quote: "eighths", tick: 0.25, prevSettle: 569.5, last: 562.0, volume: 96518, oi: 287341 },
  { symbol: "KE", name: "Wheat (HRW)", exchange: "CBOT", category: "Grains & Oilseeds", month: "Sep 26", unit: "¢/bu", quote: "eighths", tick: 0.25, prevSettle: 552.75, last: 548.75, volume: 41207, oi: 154980 },
  { symbol: "ZS", name: "Soybeans", exchange: "CBOT", category: "Grains & Oilseeds", month: "Nov 26", unit: "¢/bu", quote: "eighths", tick: 0.25, prevSettle: 1031.5, last: 1042.25, volume: 143881, oi: 452310 },
  { symbol: "ZM", name: "Soybean meal", exchange: "CBOT", category: "Grains & Oilseeds", month: "Dec 26", unit: "$/ton", quote: "usd2", tick: 0.1, prevSettle: 300.9, last: 302.4, volume: 68112, oi: 231766 },
  { symbol: "ZL", name: "Soybean oil", exchange: "CBOT", category: "Grains & Oilseeds", month: "Dec 26", unit: "¢/lb", quote: "usd2", tick: 0.01, prevSettle: 48.55, last: 48.12, volume: 74921, oi: 265449 },
  { symbol: "ZO", name: "Oats", exchange: "CBOT", category: "Grains & Oilseeds", month: "Sep 26", unit: "¢/bu", quote: "eighths", tick: 0.25, prevSettle: 336.0, last: 338.5, volume: 812, oi: 3921 },
  { symbol: "ZR", name: "Rough rice", exchange: "CBOT", category: "Grains & Oilseeds", month: "Sep 26", unit: "$/cwt", quote: "usd3", tick: 0.005, prevSettle: 15.36, last: 15.235, volume: 654, oi: 8213 },
  { symbol: "RS", name: "Canola", exchange: "ICE Canada", category: "Grains & Oilseeds", month: "Nov 26", unit: "C$/t", quote: "usd2", tick: 0.1, prevSettle: 618.2, last: 615.8, volume: 9400, oi: 61200 },
  // ── Euronext (MATIF) ──
  { symbol: "EBM", name: "Milling wheat", exchange: "Euronext", category: "Euronext", month: "Sep 26", unit: "€/t", quote: "eur2", tick: 0.25, prevSettle: 211.5, last: 214.75, volume: 28744, oi: 198530 },
  { symbol: "ECO", name: "Rapeseed", exchange: "Euronext", category: "Euronext", month: "Nov 26", unit: "€/t", quote: "eur2", tick: 0.25, prevSettle: 471.25, last: 468.5, volume: 11730, oi: 87119 },
  { symbol: "EMA", name: "Corn", exchange: "Euronext", category: "Euronext", month: "Nov 26", unit: "€/t", quote: "eur2", tick: 0.25, prevSettle: 199.75, last: 198.25, volume: 3418, oi: 24887 },
  // ── Energy ──
  { symbol: "CL", name: "WTI crude", exchange: "NYMEX", category: "Energy", month: null, unit: "$/bbl", quote: "usd2", tick: 0.01, prevSettle: 81.15, last: 81.78, volume: 348200, oi: 1620400 },
  { symbol: "NG", name: "Natural gas", exchange: "NYMEX", category: "Energy", month: null, unit: "$/MMBtu", quote: "usd3", tick: 0.001, prevSettle: 2.938, last: 2.911, volume: 181400, oi: 1214800 },
  { symbol: "HO", name: "ULSD heating oil", exchange: "NYMEX", category: "Energy", month: null, unit: "$/gal", quote: "usd4", tick: 0.0001, prevSettle: 3.9125, last: 3.9369, volume: 44600, oi: 302100 },
  { symbol: "RB", name: "RBOB gasoline", exchange: "NYMEX", category: "Energy", month: null, unit: "$/gal", quote: "usd4", tick: 0.0001, prevSettle: 3.2054, last: 3.1916, volume: 47900, oi: 308500 },
  { symbol: "BZ", name: "Brent crude", exchange: "ICE", category: "Energy", month: null, unit: "$/bbl", quote: "usd2", tick: 0.01, prevSettle: 87.66, last: 88.1, volume: 209300, oi: 561200 },
  // ── Metals ──
  { symbol: "GC", name: "Gold", exchange: "COMEX", category: "Metals", month: null, unit: "$/oz", quote: "usd1", tick: 0.1, prevSettle: 4005.1, last: 4018.8, volume: 191600, oi: 448700 },
  { symbol: "SI", name: "Silver", exchange: "COMEX", category: "Metals", month: null, unit: "$/oz", quote: "usd3", tick: 0.005, prevSettle: 55.89, last: 56.325, volume: 64800, oi: 141200 },
  { symbol: "HG", name: "Copper", exchange: "COMEX", category: "Metals", month: null, unit: "$/lb", quote: "usd4", tick: 0.0005, prevSettle: 6.221, last: 6.265, volume: 54300, oi: 251900 },
  { symbol: "PL", name: "Platinum", exchange: "NYMEX", category: "Metals", month: null, unit: "$/oz", quote: "usd1", tick: 0.1, prevSettle: 1621.3, last: 1612.5, volume: 21700, oi: 67900 },
  { symbol: "PA", name: "Palladium", exchange: "NYMEX", category: "Metals", month: null, unit: "$/oz", quote: "usd2", tick: 0.05, prevSettle: 1263.5, last: 1291.5, volume: 8200, oi: 21000 },
  { symbol: "ALI", name: "Aluminum", exchange: "COMEX", category: "Metals", month: null, unit: "$/t", quote: "usd2", tick: 0.25, prevSettle: 3485.5, last: 3475.75, volume: 3100, oi: 9800 },
  { symbol: "HRC", name: "Steel (HRC)", exchange: "NYMEX", category: "Metals", month: null, unit: "$/ton", quote: "usd2", tick: 1, prevSettle: 1154.0, last: 1193.0, volume: 1400, oi: 22000 },
  // ── Softs (ICE) ──
  { symbol: "CT", name: "Cotton", exchange: "ICE", category: "Softs", month: null, unit: "¢/lb", quote: "usd2", tick: 0.01, prevSettle: 79.41, last: 78.93, volume: 18300, oi: 192400 },
  { symbol: "KC", name: "Coffee C", exchange: "ICE", category: "Softs", month: null, unit: "¢/lb", quote: "usd2", tick: 0.05, prevSettle: 309.85, last: 304.7, volume: 14100, oi: 208700 },
  { symbol: "SB", name: "Sugar #11", exchange: "ICE", category: "Softs", month: null, unit: "¢/lb", quote: "usd2", tick: 0.01, prevSettle: 14.69, last: 14.82, volume: 96200, oi: 851300 },
  { symbol: "CC", name: "Cocoa", exchange: "ICE", category: "Softs", month: null, unit: "$/t", quote: "usd0", tick: 1, prevSettle: 5804, last: 5753, volume: 9100, oi: 138600 },
  { symbol: "OJ", name: "Orange juice", exchange: "ICE", category: "Softs", month: null, unit: "¢/lb", quote: "usd2", tick: 0.05, prevSettle: 141.1, last: 139.35, volume: 870, oi: 9200 },
  { symbol: "LBS", name: "Lumber", exchange: "CME", category: "Softs", month: null, unit: "$/1000bf", quote: "usd1", tick: 0.5, prevSettle: 384.9, last: 380.6, volume: 900, oi: 3100 },
  // ── Livestock & Dairy (CME) ──
  { symbol: "LE", name: "Live cattle", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 219.475, last: 220.7, volume: 44700, oi: 318900 },
  { symbol: "GF", name: "Feeder cattle", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 337.825, last: 339.35, volume: 11900, oi: 47600 },
  { symbol: "HE", name: "Lean hogs", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 88.625, last: 87.95, volume: 30400, oi: 241800 },
  { symbol: "DC", name: "Class III milk", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "$/cwt", quote: "usd2", tick: 0.01, prevSettle: 17.94, last: 17.82, volume: 1100, oi: 15800 },
  { symbol: "GDK", name: "Class IV milk", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "$/cwt", quote: "usd2", tick: 0.01, prevSettle: 17.45, last: 17.38, volume: 900, oi: 12000 },
  { symbol: "CSC", name: "Cheese", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "$/lb", quote: "usd3", tick: 0.001, prevSettle: 1.535, last: 1.698, volume: 700, oi: 9800 },
  { symbol: "CB", name: "Butter", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 164.0, last: 164.0, volume: 300, oi: 4200 },
  { symbol: "GNF", name: "Nonfat dry milk", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 149.2, last: 148.55, volume: 250, oi: 3600 },
  { symbol: "DY", name: "Dry whey", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd3", tick: 0.025, prevSettle: 65.5, last: 67.575, volume: 180, oi: 2400 },
  { symbol: "PRK", name: "Pork cutout", exchange: "CME", category: "Livestock & Dairy", month: null, unit: "¢/lb", quote: "usd2", tick: 0.025, prevSettle: 97.19, last: 95.3, volume: 120, oi: 900 },
  // ── Equity Indices ──
  { symbol: "ES", name: "E-mini S&P 500", exchange: "CME", category: "Equity Indices", month: null, unit: "pts", quote: "usd2", tick: 0.25, prevSettle: 7461.5, last: 7497.75, volume: null, oi: null },
  { symbol: "NQ", name: "E-mini Nasdaq-100", exchange: "CME", category: "Equity Indices", month: null, unit: "pts", quote: "usd2", tick: 0.25, prevSettle: 28641.75, last: 28773.25, volume: null, oi: null },
  { symbol: "YM", name: "E-mini Dow", exchange: "CBOT", category: "Equity Indices", month: null, unit: "pts", quote: "usd0", tick: 1, prevSettle: 52180, last: 52375, volume: null, oi: null },
  { symbol: "RTY", name: "E-mini Russell 2000", exchange: "CME", category: "Equity Indices", month: null, unit: "pts", quote: "usd1", tick: 0.1, prevSettle: 2981.2, last: 2973.5, volume: null, oi: null },
  // ── FX & Dollar (spot; no month, no volume/OI) ──
  { symbol: "EURUSD", name: "Euro / US dollar", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd4", tick: 0.0001, prevSettle: 1.1428, last: 1.1446, volume: null, oi: null },
  { symbol: "GBPUSD", name: "Pound / US dollar", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd4", tick: 0.0001, prevSettle: 1.3477, last: 1.3452, volume: null, oi: null },
  { symbol: "USDJPY", name: "US dollar / Yen", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd3", tick: 0.001, prevSettle: 162.041, last: 162.353, volume: null, oi: null },
  { symbol: "USDCAD", name: "US dollar / CAD", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd4", tick: 0.0001, prevSettle: 1.4033, last: 1.402, volume: null, oi: null },
  { symbol: "AUDUSD", name: "Aussie / US dollar", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd4", tick: 0.0001, prevSettle: 0.6971, last: 0.6985, volume: null, oi: null },
  { symbol: "USDBRL", name: "US dollar / Real", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd4", tick: 0.0001, prevSettle: 5.124, last: 5.1108, volume: null, oi: null },
  { symbol: "USDUAH", name: "US dollar / Hryvnia", exchange: "FX", category: "FX & Dollar", month: null, unit: "", quote: "usd3", tick: 0.01, prevSettle: 44.52, last: 44.617, volume: null, oi: null },
  { symbol: "DX", name: "US dollar index", exchange: "ICE", category: "FX & Dollar", month: null, unit: "pts", quote: "usd3", tick: 0.005, prevSettle: 100.51, last: 100.755, volume: null, oi: null },
];

// Board grouping + curated ticker tape (full universe stays on the board).
export const categories = ["Grains & Oilseeds", "Euronext", "Energy", "Metals", "Softs", "Livestock & Dairy", "Equity Indices", "FX & Dollar"];
// Ticker tape shows REAL contracts only — the simulated Euronext/canola symbols
// (EBM/ECO/EMA/RS) are excluded so a fabricated price never streams by unlabeled
// (the board still shows them, tagged SIM).
export const tickerSymbols = ["ZC", "ZW", "ZS", "CL", "BZ", "NG", "GC", "SI", "HG", "CT", "KC", "SB", "LE", "ES", "NQ", "EURUSD", "USDJPY", "DX"];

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

// Max |last − prevSettle| for SIM movement, as a fraction of prevSettle —
// rough exchange daily-limit territory per category. Real (Yahoo) prints are
// truth and are NEVER capped; this only stops sim drift from exceeding
// plausible dailies. The fraction is baked onto each contract as capPct at
// load so the hot path does one multiply, no map lookup.
const LIMIT_CAP_PCT = { "Grains & Oilseeds": 0.05, "Euronext": 0.05, "Energy": 0.08, "Metals": 0.06, "Softs": 0.07, "Livestock & Dairy": 0.04, "Equity Indices": 0.05, "FX & Dollar": 0.015 };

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
export const exchanges = ["CBOT", "Euronext"];
export const benchmarks = ["ZC", "ZW", "ZS", "EBM"];

/* ---------- Contract reference specs (static, hand-checked) ----------
   size = one contract's deliverable quantity (or index multiplier);
   tickValue = $ (or €/C$) moved by ONE minimum tick on one contract;
   hours = the venue's regular trading session, local exchange time.
   Entries prefixed "≈" are best-effort from memory, not verified against the
   exchange page — marked rather than silently guessed. NO margin numbers and
   NO expiry dates on purpose: both churn on exchange schedules we cannot
   promise to maintain, and a stale expiry is worse than none. */

const CBOT_GRAIN_HOURS = "19:00–07:45, 08:30–13:20 CT";
const GLOBEX_HOURS = "Sun–Fri 17:00–16:00 CT";
const EURONEXT_HOURS = "10:45–18:30 CET";
const CME_LIVESTOCK_HOURS = "Mon–Fri 08:30–13:05 CT";
const FX_HOURS = "OTC · Sun 17:00 – Fri 16:00 CT";
const FX_SPEC = { size: "spot pair", tickValue: "—", hours: FX_HOURS };

const SPECS = {
  // CBOT grains & oilseeds
  ZC: { size: "5,000 bu", tickValue: "$12.50", hours: CBOT_GRAIN_HOURS },
  ZW: { size: "5,000 bu", tickValue: "$12.50", hours: CBOT_GRAIN_HOURS },
  KE: { size: "5,000 bu", tickValue: "$12.50", hours: CBOT_GRAIN_HOURS },
  ZS: { size: "5,000 bu", tickValue: "$12.50", hours: CBOT_GRAIN_HOURS },
  ZM: { size: "100 short tons", tickValue: "$10.00", hours: CBOT_GRAIN_HOURS },
  ZL: { size: "60,000 lbs", tickValue: "$6.00", hours: CBOT_GRAIN_HOURS },
  ZO: { size: "5,000 bu", tickValue: "$12.50", hours: CBOT_GRAIN_HOURS },
  ZR: { size: "2,000 cwt", tickValue: "$10.00", hours: CBOT_GRAIN_HOURS },
  RS: { size: "20 t", tickValue: "C$2.00", hours: "≈ Sun–Fri 20:00–13:20 CT" },
  // Euronext MATIF
  EBM: { size: "50 t", tickValue: "€12.50", hours: EURONEXT_HOURS },
  ECO: { size: "50 t", tickValue: "€12.50", hours: EURONEXT_HOURS },
  EMA: { size: "50 t", tickValue: "€12.50", hours: EURONEXT_HOURS },
  // Energy
  CL: { size: "1,000 bbl", tickValue: "$10.00", hours: GLOBEX_HOURS },
  NG: { size: "10,000 MMBtu", tickValue: "$10.00", hours: GLOBEX_HOURS },
  HO: { size: "42,000 gal", tickValue: "$4.20", hours: GLOBEX_HOURS },
  RB: { size: "42,000 gal", tickValue: "$4.20", hours: GLOBEX_HOURS },
  BZ: { size: "1,000 bbl", tickValue: "$10.00", hours: "≈ Sun–Fri 19:00–17:00 CT" },
  // Metals
  GC: { size: "100 troy oz", tickValue: "$10.00", hours: GLOBEX_HOURS },
  SI: { size: "5,000 troy oz", tickValue: "$25.00", hours: GLOBEX_HOURS },
  HG: { size: "25,000 lbs", tickValue: "$12.50", hours: GLOBEX_HOURS },
  PL: { size: "50 troy oz", tickValue: "$5.00", hours: GLOBEX_HOURS },
  PA: { size: "100 troy oz", tickValue: "$5.00", hours: GLOBEX_HOURS },
  ALI: { size: "≈ 25 t", tickValue: "≈ $6.25", hours: GLOBEX_HOURS },
  HRC: { size: "20 short tons", tickValue: "≈ $20.00", hours: GLOBEX_HOURS },
  // Softs (ICE US — each product keeps its own session)
  CT: { size: "50,000 lbs", tickValue: "$5.00", hours: "≈ 20:00–13:20 CT" },
  KC: { size: "37,500 lbs", tickValue: "$18.75", hours: "≈ 03:15–12:30 CT" },
  SB: { size: "112,000 lbs", tickValue: "$11.20", hours: "≈ 02:30–12:00 CT" },
  CC: { size: "10 t", tickValue: "$10.00", hours: "≈ 03:45–12:30 CT" },
  OJ: { size: "15,000 lbs", tickValue: "$7.50", hours: "≈ 07:00–13:00 CT" },
  LBS: { size: "27,500 bd ft", tickValue: "≈ $13.75", hours: GLOBEX_HOURS },
  // Livestock & dairy (CME)
  LE: { size: "40,000 lbs", tickValue: "$10.00", hours: CME_LIVESTOCK_HOURS },
  GF: { size: "50,000 lbs", tickValue: "$12.50", hours: CME_LIVESTOCK_HOURS },
  HE: { size: "40,000 lbs", tickValue: "$10.00", hours: CME_LIVESTOCK_HOURS },
  DC: { size: "200,000 lbs (2,000 cwt)", tickValue: "$20.00", hours: "≈ Sun–Fri 17:00–16:00 CT" },
  GDK: { size: "200,000 lbs (2,000 cwt)", tickValue: "$20.00", hours: "≈ Mon–Fri 08:30–13:10 CT" },
  CSC: { size: "20,000 lbs", tickValue: "≈ $20.00", hours: "≈ Mon–Fri 08:30–13:10 CT" },
  CB: { size: "20,000 lbs", tickValue: "≈ $5.00", hours: "≈ Mon–Fri 08:30–13:10 CT" },
  GNF: { size: "≈ 44,000 lbs", tickValue: "≈ $11.00", hours: "≈ Mon–Fri 08:30–13:10 CT" },
  DY: { size: "≈ 44,000 lbs", tickValue: "≈ $11.00", hours: "≈ Mon–Fri 08:30–13:10 CT" },
  PRK: { size: "≈ 40,000 lbs", tickValue: "≈ $10.00", hours: "≈ Mon–Fri 08:30–13:05 CT" },
  // Equity indices
  ES: { size: "$50 × S&P 500", tickValue: "$12.50", hours: GLOBEX_HOURS },
  NQ: { size: "$20 × Nasdaq-100", tickValue: "$5.00", hours: GLOBEX_HOURS },
  YM: { size: "$5 × DJIA", tickValue: "$5.00", hours: GLOBEX_HOURS },
  RTY: { size: "$50 × Russell 2000", tickValue: "$5.00", hours: GLOBEX_HOURS },
  // FX spot + dollar index
  EURUSD: FX_SPEC, GBPUSD: FX_SPEC, USDJPY: FX_SPEC, USDCAD: FX_SPEC,
  AUDUSD: FX_SPEC, USDBRL: FX_SPEC, USDUAH: FX_SPEC,
  DX: { size: "$1,000 × index", tickValue: "$5.00", hours: "≈ Sun–Fri 19:00–17:00 CT" },
};

export function specsFor(symbol) { return SPECS[symbol] || null; }

/* ---------- Exchange sessions (single source of truth) ----------
   components.js renders the session countdown chips from these SAME functions,
   and the sim/micro tick loops below gate on sessionOpen() — so a market the
   chips call "Closed" can never keep visibly ticking (session-closed honesty).
   Regular weekly sessions + weekend closure only; the backend's
   market_hours.py carries the US holiday calendar server-side. */

function nowIn(tz, date = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", hour: "numeric", minute: "numeric", hour12: false,
  }).formatToParts(date);
  const get = (k) => p.find((x) => x.type === k).value;
  return { day: get("weekday"), mins: (parseInt(get("hour"), 10) % 24) * 60 + parseInt(get("minute"), 10) };
}

export function cbotOpenAt(date = new Date()) {
  const { day, mins } = nowIn("America/Chicago", date);
  const wk = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day);
  if (day === "Sun" && mins >= 19 * 60) return true;
  if (wk && (mins < 7 * 60 + 45 || mins >= 19 * 60)) return day !== "Fri" || mins < 7 * 60 + 45;
  if (wk && mins >= 8 * 60 + 30 && mins < 13 * 60 + 20) return true;
  return false;
}

export function euronextOpenAt(date = new Date()) {
  const { day, mins } = nowIn("Europe/Paris", date);
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day) && mins >= 10 * 60 + 45 && mins < 18 * 60 + 30;
}

// Simplified umbrella session for the nearly-24h Globex-family venues
// (CME/COMEX/NYMEX/ICE energies+metals+softs, FX): Sun 17:00 CT open,
// daily 16:00–17:00 CT maintenance break, Fri 16:00 CT close.
export function globexOpenAt(date = new Date()) {
  const { day, mins } = nowIn("America/Chicago", date);
  if (day === "Sat") return false;
  if (day === "Sun") return mins >= 17 * 60;
  if (day === "Fri") return mins < 16 * 60;
  return mins < 16 * 60 || mins >= 17 * 60;
}

// Category → session gate for the tick loops. Grains ride CBOT hours (RS on
// ICE Canada is approximated by the same window — it is a sim symbol),
// Euronext its own; every other category (energy, metals, softs, livestock,
// indices, FX — the "24H" tape) rides the Globex umbrella, so it keeps
// ticking round the clock EXCEPT Saturdays and the 16:00–17:00 CT break.
// Cached ~30s: the 300ms micro beat must not build an Intl formatter per tick.
const SESSION_CACHE_MS = 30_000;
let sessAt = 0, sessCbot = false, sessEuro = false, sessGlobex = false;
export function sessionOpen(category) {
  const t = Date.now();
  if (t - sessAt > SESSION_CACHE_MS) {
    const d = new Date(t);
    sessAt = t;
    sessCbot = cbotOpenAt(d);
    sessEuro = euronextOpenAt(d);
    sessGlobex = globexOpenAt(d);
  }
  if (category === "Grains & Oilseeds") return sessCbot;
  if (category === "Euronext") return sessEuro;
  return sessGlobex;
}

/* ---------- Live-data adapter hooks (see live.js) ---------- */
// Symbols the backend is driving with real (delayed) prices. The sim tick loop
// skips these so real and simulated values never fight over the same contract.
export const liveSymbols = new Set();

/* ---------- PRO micro-ticks (labeled preview — simulated microstructure) ----------
   A 300ms beat that makes the tape feel split-second for Pro accounts.
   INTEGRITY RULES: live symbols oscillate ±1–2 ticks CLAMPED to liveAnchor±3
   (the anchor is the last REAL delayed print, recorded by live.js); prevSettle,
   history, dayHigh/dayLow are NEVER touched, and every real poll overwrites
   `last` with truth — so the oscillation reverts by construction and nothing
   derived is poisoned. Sim symbols just tick faster via the normal step. */

let microTimer = null;
export function microTicksOn() { return !!microTimer; }

export function setMicroTicks(on) {
  if (on === !!microTimer) return;
  if (!on) { clearInterval(microTimer); microTimer = null; return; }
  microTimer = setInterval(() => {
    const n = 2 + Math.floor(Math.random() * 3); // 2–4 contracts per beat
    for (let i = 0; i < n; i++) {
      const c = contracts[Math.floor(Math.random() * contracts.length)];
      // Session-closed honesty: a closed market prints nothing — sim symbols
      // stop walking AND live symbols' preview jitter pauses (the liveAnchor
      // stays; a still board over a settled print is the correct picture).
      if (!sessionOpen(c.category)) continue;
      let step;
      if (liveSymbols.has(c.symbol)) {
        step = (Math.random() < 0.5 ? -1 : 1) * c.tick * (1 + Math.floor(Math.random() * 2));
        const anchor = c.liveAnchor != null ? c.liveAnchor : c.last;
        let lo = anchor - 3 * c.tick, hi = anchor + 3 * c.tick;
        // Never print outside the REAL session range: jitter is clamped to
        // [dayLow, dayHigh] too (anchor is inside it after hydration repair).
        if (lo < c.dayLow) lo = c.dayLow;
        if (hi > c.dayHigh) hi = c.dayHigh;
        c.last = +Math.min(hi, Math.max(lo, c.last + step)).toFixed(6);
        repairQuote(c); // chg/pct on the settle basis; range untouched by construction
        // no history push, no high/low move — preview jitter only
      } else {
        step = simStep(c);
      }
      window.dispatchEvent(new CustomEvent("gf:tick", { detail: { symbol: c.symbol, dir: step > 0 ? "up" : "down" } }));
    }
  }, 300);
}
// Overwrite a contract's cached daily bars with real ones (mutates in place so
// dailyBars() consumers keep the same array reference).
export function replaceDaily(symbol, bars) { dailyCache.set(symbol, bars); }
// Current provenance, read by the topbar badge and panel notes.
export const dataMode = { market: "sim", weather: "sim", news: "sim" };

/* ---------- Simulated live ticks ---------- */
// Every few seconds nudge 1–2 contracts by a tick or two and announce it.
// Pages listen for "gf:tick" and flash the cells they own. Purely cosmetic —
// the live pipeline replaces this with a websocket/poll feed.

// One simulated tick applied to contract c (shared by the 4s loop and the
// PRO micro-tick beat). The walk is tethered to a per-category limit-move
// band around prevSettle (capPct, baked at load): a step that would leave the
// band BOUNCES back toward settle instead of pinning at the edge, so the tape
// keeps moving without ever exceeding a plausible daily move.
function simStep(c) {
  let step = (Math.random() < 0.5 ? -1 : 1) * c.tick * (1 + Math.floor(Math.random() * 2));
  const cap = Math.abs(c.prevSettle) * c.capPct;
  if (Math.abs(c.last + step - c.prevSettle) > cap) {
    step = (c.last + step > c.prevSettle ? -1 : 1) * Math.abs(step); // reflect toward settle
  }
  c.last = +(c.last + step).toFixed(4);
  c.history.push(c.last);
  if (c.history.length > 30) c.history.shift();
  repairQuote(c); // widen high/low to include last + recompute chg/pct
  return step;
}

let ticking = false;
export function startTicks(intervalMs = 4000) {
  if (ticking) return;
  ticking = true;
  setInterval(() => {
    // Session gate: only sim symbols whose exchange is OPEN keep walking —
    // closed markets sit still at their settled state (honest; the countdown
    // chips already tell the user when trade resumes).
    const simulated = contracts.filter((c) => !liveSymbols.has(c.symbol) && sessionOpen(c.category));
    if (!simulated.length) return; // everything is live or closed — nothing to simulate
    const n = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < n; i++) {
      const c = simulated[Math.floor(Math.random() * simulated.length)];
      const step = simStep(c);
      window.dispatchEvent(new CustomEvent("gf:tick", { detail: { symbol: c.symbol, dir: step > 0 ? "up" : "down" } }));
    }
  }, intervalMs);
}

/* ---------- Terminal side-panel fixtures ---------- */

// Calendar & inter-market spreads (simulated settlement values)
export const spreads = [
  { name: "ZW/KE Sep 26", sub: "SRW–HRW quality", last: 13.25, chg: -3.5, unit: "¢" },
  { name: "ZC Dec26/Mar27", sub: "Corn carry", last: -11.5, chg: 0.75, unit: "¢" },
  { name: "ZS Nov26/Jan27", sub: "Soybean carry", last: -9.25, chg: -0.5, unit: "¢" },
  { name: "EBM Sep/Dec 26", sub: "Matif wheat carry", last: -4.75, chg: 1.25, unit: "€" },
  { name: "ZW–EBM (adj.)", sub: "Chicago–Paris arb", last: 8.4, chg: -1.1, unit: "$/t" },
  { name: "Board crush Nov", sub: "ZS/ZM/ZL", last: 128.5, chg: 2.25, unit: "¢" },
];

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

// Cash / basis quotes (simulated)
export const cash = [
  { name: "Corn CIF NOLA", sub: "Aug · vs ZC", val: "+62", unit: "¢/bu" },
  { name: "SRW FOB US Gulf", sub: "Aug · vs ZW", val: "+78", unit: "¢/bu" },
  { name: "Milling wheat FOB Rouen", sub: "Spot", val: "222.50", unit: "€/t" },
  { name: "Corn FOB Bordeaux", sub: "Spot", val: "205.75", unit: "€/t" },
  { name: "Wheat 11.5% FOB Odesa", sub: "Aug", val: "228.00", unit: "$/t" },
  { name: "Soybeans CIF NOLA", sub: "Aug · vs ZS", val: "+85", unit: "¢/bu" },
];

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

/* ---------- Report calendar (next occurrences computed at load) ---------- */

function nextWeekday(base, targetDow, hour, min) {
  const d = new Date(base);
  d.setHours(hour, min, 0, 0);
  let delta = (targetDow - d.getDay() + 7) % 7;
  if (delta === 0 && d <= base) delta = 7;
  d.setDate(d.getDate() + delta);
  return d;
}

function nextMonthlyDay(base, dayOfMonth, hour, min) {
  const d = new Date(base.getFullYear(), base.getMonth(), dayOfMonth, hour, min);
  if (d <= base) return new Date(base.getFullYear(), base.getMonth() + 1, dayOfMonth, hour, min);
  return d;
}

export function reportCalendar(now = new Date()) {
  const items = [
    { name: "WASDE", src: "USDA OCE · monthly S&D", when: nextMonthlyDay(now, 12, 12, 0) },
    { name: "Export Sales", src: "USDA FAS · weekly", when: nextWeekday(now, 4, 8, 30) },
    { name: "Crop Progress", src: "USDA NASS · weekly", when: nextWeekday(now, 1, 16, 0) },
    { name: "Grain Transportation Report", src: "USDA AMS · weekly", when: nextWeekday(now, 4, 14, 0) },
    { name: "Céréales conditions", src: "FranceAgriMer · weekly", when: nextWeekday(now, 5, 11, 0) },
    { name: "Grain Stocks", src: "USDA NASS · quarterly", when: new Date(2026, 8, 30, 12, 0) },
  ];
  return items.sort((a, b) => a.when - b.when);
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
