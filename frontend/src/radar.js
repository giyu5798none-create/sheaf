// Grain Radar — market-state SYNTHESIS engine. It fuses the data Sheaf
// already ingests into one honest per-commodity "posture" read, so a trader gets
// the picture whether the price tape is real-time or delayed. This module is the
// shared brain behind BOTH the #/radar page and the My Space "radar" widget.
//
// Five dimensions, each a factual, sourced number (never a fabricated buy/sell):
//   momentum      — last vs SMA20/50 + range position          (in-memory bars)
//   positioning   — CFTC managed-money net + its 3y PERCENTILE  (/api/cot[/root])
//   fundamentals  — USDA PSD stocks-to-use + multi-year drift   (/api/snd/{c})
//   weather       — worst crop-region anomaly status           (in-memory regions)
//   curve         — front-vs-next carry (ample) / inversion     (/api/curve/{root})
//
// Each dimension yields a bullish-positive score in [-1, +1] (or null when the
// factor genuinely isn't available). The COMPOSITE is the plain mean of the
// available scores → a −100..+100 tilt with a coverage count. It is a mechanical
// aggregation the user can see decomposed — explicitly NOT investment advice, the
// same honesty discipline as regionStatus()/the null news-impact rule.
//
// Rendering is progressive: radarSync(root) paints instantly from in-memory data
// (momentum + weather), then computeRadar(root) resolves the backend-fed factors.
// Over file:// (offline bundle) the fetches are skipped and those factors report
// "needs live backend" honestly. Named single-line imports/exports — bundler rule.

import { bySymbol, dailyBars, regions, regionStatus, liveSymbols, dataMode } from "./data.js";
import { sma } from "./indicators.js";
import { getJSON } from "./live.js";
import { formatPrice, formatPct, direction, arrowSvg, esc } from "./format.js";

// The grain complex — the roots that carry CFTC positioning + a curve chain.
export const RADAR_ROOTS = ["ZC", "ZW", "KE", "ZS", "ZM", "ZL", "ZO", "ZR"];

// Root → USDA PSD commodity (only these three have a balance sheet). Meal/oil are
// products of the soybean sheet; oats/rice have no PSD series → fundamentals null.
const PSD_FOR = { ZC: "corn", ZW: "wheat", KE: "wheat", ZS: "soybeans" };

// Root → crop keywords matched against a region's `crop` string. ZM/ZL ride the
// soybean crop; ZO/ZR have no tracked growing region in our set → weather null.
const CROP_KEYWORDS = {
  ZC: ["corn"], ZW: ["wheat"], KE: ["wheat"], ZS: ["soybean"],
  ZM: ["soybean"], ZL: ["soybean"], ZO: [], ZR: [],
};

const MIN_COT = 26; // weekly reports needed before a positioning percentile is honest

/* ---------- cached backend reads (file:// → null, never a fetch) ---------- */

// Sentinel for a 401/403 from a Pro-gated endpoint (COT/S&D/curve): a
// DIFFERENT truth than null (unavailable). The data exists — this account
// can't see it — so the factor must say "Pro", not pretend the feed is down.
const GATED = { gated: true };

const cache = new Map();
const inflight = new Map();

// Entitlements changed (login/logout/trial) → every cached read, including
// cached GATED sentinels, is stale. Clear; the gf:auth → navigate() re-render
// refetches with the new session.
window.addEventListener("gf:auth", () => cache.clear());

// The pinned grain moved (F3), which is an entitlement change too: the old
// root's cached 200s will 403 from now on, and the new root's cached GATED
// sentinels are exactly the reads that now succeed. Same cure. Listening on
// window rather than importing pin.js keeps the dependency one-way — see the
// note at the top of pin.js.
window.addEventListener("gf:pin", () => cache.clear());

function cachedGet(key, path) {
  if (location.protocol === "file:" && !window.__SHEAF_SNAPSHOT) return Promise.resolve(null); // offline bundle (real-data snapshot bypasses this)
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  if (inflight.has(key)) return inflight.get(key);
  const p = getJSON(path)
    .then((d) => { cache.set(key, d); inflight.delete(key); return d; })
    .catch((e) => {
      inflight.delete(key);
      if (e.status === 401 || e.status === 403) { cache.set(key, GATED); return GATED; } // cached: every root asks the same question
      return null; // null = honestly unavailable
    });
  inflight.set(key, p);
  return p;
}

const cotLatest = () => cachedGet("cot", "/api/cot");
const cotSeries = (root) => cachedGet(`cot:${root}`, `/api/cot/${root}`);
const sndFetch = (commodity) => cachedGet(`snd:${commodity}`, `/api/snd/${commodity}`);
const curveFetch = (root) => cachedGet(`curve:${root}`, `/api/curve/${root}`);

// Posture CHANGES from the server's daily snapshots (F2) — the app has no
// memory of yesterday, so flips can only come from the backend. Free for every
// tier: this is the piece a trader forwards to a colleague.
// Returns an ARRAY (possibly empty — "no flips" is real market information) or
// NULL when the feed is unavailable. Callers must keep those apart: rendering
// "no posture changes" because a fetch failed would be a fabricated claim.
export async function radarFlips(days = 30) {
  const data = await cachedGet(`flips:${days}`, `/api/radar/flips?days=${days}`);
  if (!data || data === GATED || !Array.isArray(data.flips)) return null;
  return data.flips;
}

/* ---------- small math + formatters (local siblings of positioning/snd) ---------- */

// Percentile rank of v within values, 0..1 (fraction strictly below + half the
// ties, so an exact max ≈ 1 and an exact min ≈ 0). null when too few points.
export function percentile(values, v) {
  const xs = values.filter((x) => x != null);
  if (xs.length < 2) return null;
  let below = 0, equal = 0;
  for (const x of xs) { if (x < v) below++; else if (x === v) equal++; }
  return (below + equal / 2) / xs.length;
}

function fmtNetK(v) {
  if (v == null) return "—";
  if (v === 0) return "0";
  const s = v > 0 ? "+" : "-", a = Math.abs(v);
  if (a >= 99950) return `${s}${Math.round(a / 1000)}k`;
  if (a >= 1000) return `${s}${(a / 1000).toFixed(1)}k`;
  return `${s}${a}`;
}

// Ordinal suffix: 71 → "71st", 92 → "92nd", 13 → "13th".
function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

function fourWeekDelta(series) {
  if (!Array.isArray(series) || series.length < 5) return null;
  const a = series[series.length - 1].mmNet, b = series[series.length - 5].mmNet;
  return a == null || b == null ? null : a - b;
}

// USDA PSD stocks-to-use for one market year, World scope (no "US " prefix).
function attrVal(data, year, name) { return data.years[year]?.[name]?.value ?? null; }
function stocksToUse(data, year) {
  // World scope only (Radar reads the unprefixed World attributes): use = domestic
  // consumption only. World exports net against world imports, so including them
  // double-counts — the S&D page applies the same rule (US scope adds exports).
  const es = attrVal(data, year, "Ending Stocks");
  const dc = attrVal(data, year, "Domestic Consumption");
  if (es == null || dc == null || !(dc > 0)) return null;
  return (es / dc) * 100;
}

const clamp1 = (x) => Math.max(-1, Math.min(1, x));

/* ---------- the five dimension calculators ---------- */
// Each returns { key, label, score:(-1..1)|null, value, note, source, mode }.
// score is the BULLISH contribution; null = factor unavailable (shown as "—").
//
// ⚠️ PARITY CONTRACT — backend/app/radar.py is a Python MIRROR of the math
// below (factor scores, the composite mean, the band thresholds in bandFor).
// It computes the daily snapshots that /api/radar/history and /api/radar/flips
// serve, so if the two drift the product contradicts itself: this page would
// say "Lean bullish +15" while the flip feed reports a change to Neutral.
// CHANGE BOTH FILES TOGETHER, and mind that Python's round() matches NEITHER
// Math.round nor toFixed. backend/tests/test_radar.py encodes the arithmetic
// as hand-checked cases and is the guard against silent divergence.

function momentumDim(c) {
  const bars = dailyBars(c.symbol);
  const closes = bars.map((b) => b.c);
  const s20 = sma(closes, 20), s50 = sma(closes, 50);
  const m20 = s20[s20.length - 1], m50 = s50[s50.length - 1];
  let score = 0;
  if (m20 != null) score += c.last > m20 ? 0.5 : c.last < m20 ? -0.5 : 0;
  if (m20 != null && m50 != null) score += m20 > m50 ? 0.5 : m20 < m50 ? -0.5 : 0;
  let hi = -Infinity, lo = Infinity;
  for (const b of bars) { if (b.h > hi) hi = b.h; if (b.l < lo) lo = b.l; }
  const pos = hi > lo ? Math.max(0, Math.min(100, Math.round(((c.last - lo) / (hi - lo)) * 100))) : null;
  const trend = score > 0 ? "Uptrend" : score < 0 ? "Downtrend" : "Sideways";
  return {
    key: "momentum", label: "Momentum", score,
    value: `${formatPct(c.pct)} today`,
    note: `${trend}${pos != null ? ` · ${pos}% of ${bars.length >= 240 ? "1y" : ""} range` : ""}`,
    source: "Price / daily bars", mode: liveSymbols.has(c.symbol) ? "delayed" : "sim",
  };
}

function positioningDim(root, latestRow, series, gated) {
  const base = { key: "positioning", label: "Fund positioning", source: "CFTC disaggregated", mode: "weekly" };
  if (gated) return { ...base, score: null, value: "—", note: "Pro feature" };
  if (!latestRow) return { ...base, score: null, value: "—", note: "Needs live backend" };
  const net = latestRow.mmNet;
  let score = null, pctileNote = "loading…";
  if (Array.isArray(series)) {
    if (series.length >= MIN_COT) {
      const p = percentile(series.map((x) => x.mmNet), net);
      if (p != null) { score = clamp1((p - 0.5) * 2); pctileNote = `${ordinal(Math.round(p * 100))} pctile · ${Math.round(series.length / 52)}y`; }
    } else {
      pctileNote = "history too short";
    }
  }
  const d4 = fourWeekDelta(series);
  return {
    ...base, score,
    value: `MM net ${fmtNetK(net)}`,
    note: [pctileNote, d4 != null ? `4-wk ${fmtNetK(d4)}` : ""].filter(Boolean).join(" · "),
  };
}

function fundamentalsDim(root, sndData, gated) {
  const base = { key: "fundamentals", label: "Balance sheet", source: "USDA FAS PSD", mode: "world · annual" };
  const commodity = PSD_FOR[root];
  if (!commodity) return { ...base, score: null, value: "—", note: `No USDA PSD sheet for ${bySymbol(root).name.toLowerCase()}` };
  if (gated) return { ...base, score: null, value: "—", note: "Pro feature" };
  if (!sndData || !sndData.years || !Object.keys(sndData.years).length) {
    return { ...base, score: null, value: "—", note: location.protocol === "file:" ? "Needs live backend" : "S&D pending (FAS key)" };
  }
  const s2u = Object.keys(sndData.years).sort().map((y) => stocksToUse(sndData, y)).filter((v) => v != null);
  if (s2u.length < 2) return { ...base, score: null, value: s2u.length ? `Stocks/use ${s2u[0].toFixed(1)}%` : "—", note: "one year on file" };
  const latest = s2u[s2u.length - 1];
  const prior = s2u.slice(0, -1);
  const priorMean = prior.reduce((a, b) => a + b, 0) / prior.length;
  const score = priorMean ? clamp1(((priorMean - latest) / priorMean) * 2.5) : 0; // tightening = +
  const min = Math.min(...s2u);
  return {
    ...base, score: +score.toFixed(2),
    value: `Stocks/use ${latest.toFixed(1)}%`,
    note: `${latest < priorMean ? "tightening" : "loosening"}${latest <= min ? " · tightest on file" : ""} · vs ${priorMean.toFixed(1)}% avg`,
  };
}

function weatherDim(root) {
  // Mode follows the actual regions payload: these anomalies are fixtures until
  // /api/regions hydrates them (unlike the other dimensions, which only render
  // once their real fetch has landed and so can state their cadence statically).
  const base = { key: "weather", label: "Crop weather", source: "NASA POWER / NASS", mode: dataMode.weather === "live" ? "live" : "sim" };
  const kws = CROP_KEYWORDS[root] || [];
  const matched = kws.length ? regions.filter((r) => kws.some((k) => r.crop.toLowerCase().includes(k))) : [];
  if (!matched.length) return { ...base, score: null, value: "—", note: "No tracked growing region" };
  const rank = { "Stressed": 2, "Watch": 1, "Near avg": 0 };
  let worst = "Near avg";
  const flagged = [];
  for (const r of matched) {
    const st = regionStatus(r.tempAnom, r.precipAnom);
    if (rank[st] > rank[worst]) worst = st;
    if (st !== "Near avg") flagged.push(r.name.replace(/\s*\(.*\)/, ""));
  }
  const score = worst === "Stressed" ? 0.7 : worst === "Watch" ? 0.35 : 0; // crop stress = upside supply risk
  const uniq = [...new Set(flagged)]; // Corn Belt (West)+(East) both strip to "US Corn Belt"
  return {
    ...base, score,
    value: worst === "Near avg" ? "Near average" : worst,
    note: uniq.length ? `${uniq.slice(0, 2).join(", ")}${uniq.length > 2 ? " +more" : ""}` : `${matched.length} regions near normal`,
  };
}

function curveDim(root, curveData, gated) {
  const base = { key: "curve", label: "Curve structure", source: "Yahoo (delayed)", mode: "delayed" };
  if (gated) return { ...base, score: null, value: "—", note: "Pro feature" };
  if (!curveData || !Array.isArray(curveData.chain) || curveData.chain.length < 2) {
    return { ...base, score: null, value: "—", note: curveData ? "Chain too short" : "Needs live backend" };
  }
  const [front, next] = curveData.chain;
  if (front.last == null || next.last == null) return { ...base, score: null, value: "—", note: "Missing month" };
  const spread = next.last - front.last;                 // + = carry (ample), − = inversion (tight)
  const rel = front.last ? spread / Math.abs(front.last) : 0;
  // Scaled so a normal quarterly grain carry (~5%) lands "lean bearish" (≈−0.6),
  // leaving headroom for genuine extremes; an inversion flips it bullish (tight).
  const score = clamp1(-rel * 12);                        // inversion → bullish, carry → bearish
  const c = bySymbol(root);
  return {
    ...base, score: +score.toFixed(2),
    value: spread < 0 ? "Inverted" : spread > 0 ? "Carry" : "Flat",
    note: `${front.label} → ${next.label} · ${spread > 0 ? "+" : ""}${formatPrice(c, spread)}`,
  };
}

/* ---------- composite ---------- */

export function bandFor(tilt) {
  if (tilt == null) return "No read";
  if (tilt >= 40) return "Bullish";
  if (tilt >= 12) return "Lean bullish";
  if (tilt <= -40) return "Bearish";
  if (tilt <= -12) return "Lean bearish";
  return "Neutral";
}

function composite(dims) {
  const scored = dims.filter((d) => typeof d.score === "number");
  if (!scored.length) return { tilt: null, band: bandFor(null), coverage: 0, of: dims.length };
  const mean = scored.reduce((a, d) => a + d.score, 0) / scored.length;
  const tilt = Math.round(mean * 100);
  return { tilt, band: bandFor(tilt), coverage: scored.length, of: dims.length };
}

/* ---------- public read builders ---------- */

const pending = (key, label) => ({ key, label, score: null, value: "…", note: "loading", source: "", mode: "", loading: true });

// Instant, zero-fetch read: momentum + weather scored, backend factors pending.
export function radarSync(root) {
  const c = bySymbol(root);
  const dims = [momentumDim(c), pending("positioning", "Fund positioning"), pending("fundamentals", "Balance sheet"), weatherDim(root), pending("curve", "Curve structure")];
  return { root, name: c.name, contract: c, dims, composite: composite(dims), pending: true };
}

// Full read: awaits the cached backend factors (COT, PSD, curve) and folds them
// in. A gated (non-Pro) factor stays out of the mean and labels itself "Pro
// feature" — the composite is honest about running on fewer factors, never
// faked ("N of 5 factors" tracks it automatically).
export async function computeRadar(root) {
  const c = bySymbol(root);
  const commodity = PSD_FOR[root];
  const [latest, seriesData, sndData, curveData] = await Promise.all([
    cotLatest(), cotSeries(root), commodity ? sndFetch(commodity) : Promise.resolve(null), curveFetch(root),
  ]);
  const cotGated = latest === GATED || seriesData === GATED;
  const latestRow = Array.isArray(latest) ? latest.find((r) => r.root === root) : null;
  const series = seriesData && seriesData !== GATED && Array.isArray(seriesData.series) ? seriesData.series : null;
  const dims = [
    momentumDim(c),
    positioningDim(root, latestRow, series, cotGated),
    fundamentalsDim(root, sndData === GATED ? null : sndData, sndData === GATED),
    weatherDim(root),
    curveDim(root, curveData === GATED ? null : curveData, curveData === GATED),
  ];
  return { root, name: c.name, contract: c, dims, composite: composite(dims), pending: false, offline: location.protocol === "file:" && !window.__SHEAF_SNAPSHOT, series, seriesGated: cotGated };
}

// Days of posture history to ask for when reading a LOCKED root's band. Wide
// enough to survive a holiday weekend: snapshots are stamped with the latest
// BAR date, which can trail today by three or four calendar days, and a window
// that misses it would silently downgrade the row to the local fallback.
// build_share.py bakes this exact query string — change both together.
const BAND_DAYS = 14;

// Band-only read for a root this account cannot see the factors of.
//
// The numbers come from the server's own daily snapshot (F2), so a locked row
// shows the SAME tilt and band the product publishes everywhere else — its
// flips feed, its dashboard, a colleague's Pro screen. Computing a client-side
// mean over the two ungated factors would have been easier and would have put a
// different number on the screen than the flip chip beside it.
//
// Fetches nothing else: no COT, no PSD, no curve. Those would 403 by design,
// and spraying the console with them is how a paywall starts looking broken.
export async function radarBandRead(root) {
  const c = bySymbol(root);
  const data = await cachedGet(`hist:${root}`, `/api/radar/history?root=${root}&days=${BAND_DAYS}`);
  const series = data && data !== GATED && Array.isArray(data.series) ? data.series : null;
  const latest = series && series.length ? series[series.length - 1] : null;
  if (latest) {
    return {
      root, name: c.name, contract: c, dims: [], locked: true, snapshot: true, pending: false,
      composite: { tilt: latest.score, band: latest.band, coverage: latest.coverage, of: data.of },
    };
  }
  // No snapshot to show (fresh install, backend down, offline bundle). Fall back
  // to what this device can score for itself — momentum and weather, honestly
  // labelled "2 of 5". NOT computeRadar: that is the fetch storm this path
  // exists to avoid.
  const local = radarSync(root);
  const dims = local.dims.filter((d) => !d.loading);
  return { ...local, dims: [], locked: true, snapshot: false, pending: false, composite: composite(dims) };
}

/* ---------- shared render helpers (page + widget speak one language) ---------- */

const dirOf = (score) => (score == null ? "na" : score > 0.05 ? "up" : score < -0.05 ? "down" : "flat");

// Compact factor chip — the atom the board card and widget both stack.
export function dimChip(dim) {
  const d = dirOf(dim.score);
  const arrow = dim.loading ? "" : dim.score == null ? `<span class="rad-na" aria-hidden="true">—</span>` : arrowSvg(d);
  const src = dim.source ? `<span class="rad-dim-src">${esc(dim.source)}${dim.mode ? ` · ${esc(dim.mode)}` : ""}</span>` : "";
  return `
    <div class="rad-dim rad-${d}${dim.loading ? " rad-loading" : ""}">
      <span class="rad-dim-label">${esc(dim.label)}</span>
      <span class="rad-dim-val"><span class="rad-dim-lean" aria-hidden="true">${arrow}</span>${esc(dim.value)}</span>
      <span class="rad-dim-note">${esc(dim.note)}</span>
      ${src}
    </div>`;
}

// Compact 5-arrow factor strip for the scan list — one tiny lean per dimension
// (momentum/positioning/fundamentals/weather/curve), each titled "Label: value"
// so a hover reads the factor without opening the detail pane.
export function leanStrip(read) {
  return `<span class="rad-leanstrip">${read.dims.map((d) => {
    const dir = dirOf(d.score);
    const glyph = d.loading ? "" : d.score == null ? `<span class="rad-na">·</span>` : arrowSvg(dir);
    return `<span class="rad-lean rad-${dir}" title="${esc(d.label)}: ${esc(d.value)}">${glyph}</span>`;
  }).join("")}</span>`;
}

// The posture meter — a 5-segment Bearish←→Bullish bar with the active band lit,
// a numeric tilt, and an honest coverage count. Mechanical, NOT advice (the page
// carries the full not-investment-advice label).
export function tiltMeter(comp, { compact = false } = {}) {
  const d = comp.tilt == null ? "flat" : comp.tilt > 11 ? "up" : comp.tilt < -11 ? "down" : "flat";
  const segs = [-2, -1, 0, 1, 2];
  const active = comp.tilt == null ? null : comp.tilt >= 40 ? 2 : comp.tilt >= 12 ? 1 : comp.tilt <= -40 ? -2 : comp.tilt <= -12 ? -1 : 0;
  const bar = segs.map((s) => `<span class="rad-seg rad-seg-${s < 0 ? "b" + -s : s > 0 ? "u" + s : "n"}${s === active ? " on" : ""}"></span>`).join(""); // safe: numeric segment classes
  return `
    <div class="rad-tilt rad-${d}">
      <div class="rad-tilt-row">
        <span class="rad-tilt-band">${esc(comp.band)}</span>
        <span class="rad-tilt-num">${comp.tilt == null ? "—" : (comp.tilt > 0 ? "+" : "") + esc(comp.tilt)}</span>
      </div>
      <div class="rad-tilt-bar" role="img" aria-label="Posture ${esc(comp.band)}, tilt ${comp.tilt == null ? "unavailable" : esc(comp.tilt)}, from ${esc(comp.coverage)} of ${esc(comp.of)} factors">${bar}</div>
      ${compact ? "" : `<span class="rad-tilt-cov">${esc(comp.coverage)} of ${esc(comp.of)} factors</span>`}
    </div>`;
}

// Generic sparkline for the detail/widget mini-charts (COT net, stocks-to-use).
// values ascending; zeroLine draws a dashed baseline through 0 when in range.
export function sparkline(values, { width = 240, height = 56, zeroLine = false } = {}) {
  const vs = values.filter((v) => v != null);
  if (vs.length < 2) return `<div class="rad-spark-empty">—</div>`;
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (zeroLine) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  const span = hi - lo || 1;
  const x = (i) => (i / (values.length - 1)) * (width - 2) + 1;
  const y = (v) => height - 2 - ((v - lo) / span) * (height - 4);
  const path = values.map((v, i) => (v == null ? "" : `${i && values[i - 1] != null ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`)).join(" ").trim();
  const last = vs[vs.length - 1];
  const d = direction(last - vs[0]);
  const zero = zeroLine && lo <= 0 && hi >= 0
    ? `<line x1="1" x2="${width - 1}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="var(--border-strong)" stroke-dasharray="3 3"/>` : "";
  return `
    <svg class="rad-spark rad-${d}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      ${zero}<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
    </svg>`;
}
