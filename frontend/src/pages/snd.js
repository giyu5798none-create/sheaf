// Supply & demand — USDA FAS PSD balance sheets for wheat / corn / soybeans,
// keyed by market year, with a computed stocks-to-use line and a trend
// mini-chart. One /api/snd/{commodity} payload carries BOTH scopes (world
// attributes verbatim, US ones prefixed "US ") so the World/US toggle never
// refetches. A WASDE countdown chip ties the page to the release that moves
// these numbers; it reads the fixture report calendar, so it works even when
// the balance sheets are pending.
//
// Honesty rules: psd_data is EMPTY until a free FAS_API_KEY is configured —
// /api/snd then returns years:{} and the page says exactly that instead of
// faking a balance sheet. Stocks/Use is labeled as computed, never presented as
// a USDA attribute — and the denominator is scope-correct: World use = domestic
// consumption only (world exports net against imports), US use = domestic + exports.
// Over file:// the page renders the honest panel and performs zero fetches.
// Named single-line imports/exports only — the share bundler requires it.

import { reportCalendar } from "../data.js";
import { esc } from "../format.js";
import { pageSignal } from "../router.js";
import { getJSON } from "../live.js";
import { tpanelHead } from "../components.js";

const COMMODITIES = [["wheat", "Wheat"], ["corn", "Corn"], ["soybeans", "Soybeans"]];
// USDA attribute names, balance-sheet order. US scope reads "US " + name.
const ATTRS = ["Production", "Imports", "Domestic Consumption", "Exports", "Ending Stocks"];

// Module-level: commodity + scope survive detours (screener's scrState
// pattern). Cache by commodity — PSD moves monthly, not per pageview.
const sndState = { commodity: "wheat", scope: "world" };
const sndCache = new Map(); // commodity -> /api/snd payload
const inflight = new Map();

const fmtVal = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 1 }));
const shortYear = (my) => { // "2023/2024" → "23/24"
  const p = my.split("/");
  return p.length === 2 ? p.map((s) => (s.length === 4 ? s.slice(2) : s)).join("/") : my;
};

/* ---------- WASDE countdown chip (fixture calendar — works offline too) ---------- */

function countdownTo(when, now = new Date()) {
  const ms = when - now;
  if (ms <= 0) return "now";
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  if (days > 0) return `in ${days}d ${hours}h`;
  const mins = Math.floor((ms % 3600000) / 60000);
  return `in ${hours}h ${mins}m`;
}

function wasdeChipInner() {
  const rep = reportCalendar().find((r) => r.name === "WASDE");
  if (!rep) return "";
  const d = rep.when.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  return `Next WASDE · ${d} · <b>${countdownTo(rep.when)}</b>`;
}

/* ---------- data ---------- */

function fetchSnd(commodity) {
  if (sndCache.has(commodity)) return Promise.resolve(sndCache.get(commodity));
  if (inflight.has(commodity)) return inflight.get(commodity);
  const p = getJSON(`/api/snd/${commodity}`)
    .then((d) => { sndCache.set(commodity, d); inflight.delete(commodity); return d; })
    .catch((e) => { inflight.delete(commodity); throw e; });
  inflight.set(commodity, p);
  return p;
}

// Attribute lookup honoring the scope prefix; returns {value, unit} or null.
function attr(data, year, name) {
  const key = (sndState.scope === "us" ? "US " : "") + name;
  return data.years[year]?.[key] ?? null;
}

// Stocks-to-use % for one year under the current scope; null when the pieces
// are missing or total use is zero.
function stocksToUse(data, year) {
  const es = attr(data, year, "Ending Stocks");
  const dc = attr(data, year, "Domestic Consumption");
  if (es?.value == null || dc?.value == null) return null;
  // WORLD "use" = domestic consumption ONLY — world exports equal world imports (an
  // internal transfer between countries), so adding them double-counts. Only for a
  // single country (US scope) is total disappearance = domestic use + exports.
  let use = dc.value;
  if (sndState.scope === "us") {
    const ex = attr(data, year, "Exports");
    if (ex?.value == null) return null;
    use += ex.value;
  }
  if (!(use > 0)) return null;
  return (es.value / use) * 100;
}

/* ---------- stocks-to-use trend chart (inline SVG) ---------- */

function trendSvg(points, scopeLabel) { // points: [{year, pct}] ascending
  const w = 480, h = 210, padL = 16, padR = 40, padT = 26, padB = 30;
  const iw = w - padL - padR, ih = h - padT - padB;
  const vals = points.map((p) => p.pct);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const span0 = hi - lo || Math.max(1, hi * 0.1);
  lo -= span0 * 0.14; hi += span0 * 0.14;
  const x = (i) => padL + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * ih;
  const clampX = (px) => Math.min(Math.max(px, padL + 16), w - padR - 16);

  const path = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.pct).toFixed(1)}`).join(" ");
  const few = points.length <= 8;
  let iMin = 0, iMax = 0;
  vals.forEach((v, i) => { if (v < vals[iMin]) iMin = i; if (v > vals[iMax]) iMax = i; });

  const dots = points.map((p, i) => {
    const px = x(i), py = y(p.pct);
    // few points → label every one; long series → min/max/latest only
    const labeled = few || i === iMin || i === iMax || i === points.length - 1;
    const above = i !== iMin; // keep the min label clear of the line
    return `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.6" fill="var(--accent)"/>` +
      (labeled ? `<text x="${clampX(px).toFixed(1)}" y="${(above ? py - 9 : py + 16).toFixed(1)}" text-anchor="middle" fill="var(--text-secondary)">${p.pct.toFixed(1)}%</text>` : "") +
      (few || i === 0 || i === points.length - 1
        ? `<text x="${clampX(px).toFixed(1)}" y="${h - 8}" text-anchor="middle" fill="var(--text-muted)">${esc(shortYear(p.year))}</text>` : "");
  }).join("");

  const label = `${scopeLabel} stocks-to-use ratio across ${points.length} market years, from ${points[0].pct.toFixed(1)}% in ${points[0].year} to ${points[points.length - 1].pct.toFixed(1)}% in ${points[points.length - 1].year}`;

  return `
  <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linejoin="round"/>
    ${dots}
  </svg>`;
}

/* ---------- render ---------- */

export function render(el, params = {}) {
  const head = `
    <header class="page-head">
      <span class="microlabel">Supply &amp; demand</span>
      <h1>USDA PSD balance sheets</h1>
      <p>Production, trade, use and stocks by market year — official USDA FAS PSD data, the numbers WASDE resets every month.</p>
    </header>`;

  // Offline email bundle: honest panel + the (fixture-fed) WASDE chip, ZERO fetches.
  if (location.protocol === "file:" && !window.__SHEAF_SNAPSHOT) {
    el.innerHTML = `${head}
      <div class="snd-controls"><span class="snd-chip" id="snd-wasde" title="USDA World Agricultural Supply and Demand Estimates — next scheduled release (fixture calendar)">${wasdeChipInner()}</span></div>
      <section class="panel p4-offline">
        <div class="panel-head"><h2>Supply &amp; demand needs the live backend.</h2></div>
        <p class="panel-note">This offline bundle makes zero network requests. Run the FastAPI backend (with a free FAS API key configured) and open Sheaf over http:// to load USDA PSD balance sheets.</p>
      </section>`;
    const chip = el.querySelector("#snd-wasde");
    const t = setInterval(() => { chip.innerHTML = wasdeChipInner(); }, 60_000);
    pageSignal()?.addEventListener("abort", () => clearInterval(t));
    return;
  }

  const comSeg = COMMODITIES.map(([k, label]) =>
    `<button type="button" class="scr-pill" data-com="${esc(k)}" aria-pressed="${k === sndState.commodity}">${esc(label)}</button>`).join("");
  const scopeSeg = [["world", "World"], ["us", "US"]].map(([k, label]) =>
    `<button type="button" class="scr-pill" data-scope="${esc(k)}" aria-pressed="${k === sndState.scope}">${esc(label)}</button>`).join("");

  el.innerHTML = `${head}
    <div class="snd-controls">
      <div class="snd-seg" role="group" aria-label="Commodity">${comSeg}</div>
      <div class="snd-seg" role="group" aria-label="Scope">${scopeSeg}</div>
      <span class="snd-chip" id="snd-wasde" title="USDA World Agricultural Supply and Demand Estimates — next scheduled release (fixture calendar)">${wasdeChipInner()}</span>
    </div>
    <div class="snd-grid">
      <section class="tpanel" aria-labelledby="snd-table-title">
        ${tpanelHead(`<span id="snd-table-title">Balance sheet</span>`, `<span id="snd-table-note"></span>`)}
        <div class="board-scroll" id="snd-twrap"><div class="p4-state" aria-busy="true">Loading balance sheet…</div></div>
      </section>
      <section class="tpanel" aria-labelledby="snd-chart-title">
        ${tpanelHead(`<span id="snd-chart-title">Stocks-to-use trend</span>`, "ending stocks ÷ annual use")}
        <div id="snd-cwrap"><div class="p4-state" aria-busy="true">Loading…</div></div>
      </section>
    </div>`;

  const sig = pageSignal();
  const twrap = el.querySelector("#snd-twrap");
  const cwrap = el.querySelector("#snd-cwrap");
  const noteEl = el.querySelector("#snd-table-note");
  const controls = el.querySelector(".snd-controls");

  // 60 s chip repaint keeps the countdown honest on a long-open tab (news.js
  // calendar mechanic). Static innerHTML swap — no motion.
  const chip = el.querySelector("#snd-wasde");
  const chipTimer = setInterval(() => { chip.innerHTML = wasdeChipInner(); }, 60_000);
  sig?.addEventListener("abort", () => clearInterval(chipTimer));

  const comLabel = () => esc(COMMODITIES.find(([k]) => k === sndState.commodity)[1]);
  const scopeLabel = () => (sndState.scope === "us" ? "US" : "World");

  function paint(data) {
    const years = Object.keys(data.years).sort();
    noteEl.textContent = "";

    if (!years.length) {
      // Honest empty state: the connector is built but keyless — say so.
      twrap.innerHTML = `
        <div class="p4-state snd-pending">
          <p><b>USDA PSD data pending</b> — needs a free FAS API key.</p>
          <p>The backend connector is ready: add <code>FAS_API_KEY</code> (free signup at apps.fas.usda.gov/opendataweb) and balance sheets for wheat, corn and soybeans load on the next monthly refresh. <button type="button" class="p4-retry" data-retry="1">Retry</button></p>
        </div>`;
      cwrap.innerHTML = `<div class="p4-state">No stocks-to-use history yet — waiting on the same FAS API key.</div>`;
      return;
    }

    // Unit note from the first attribute present (PSD units are uniform per
    // commodity — e.g. 1000 MT); fall back silently if absent.
    let unit = "";
    outer: for (const yr of years) {
      for (const a of ATTRS) { const v = attr(data, yr, a); if (v?.unit) { unit = v.unit; break outer; } }
    }
    noteEl.textContent = `${comLabel()} · ${scopeLabel()}${unit ? ` · ${unit}` : ""} · USDA FAS PSD`;

    const row = (name) => `
      <tr>
        <td class="snd-attr">${esc(name)}</td>
        ${years.map((yr) => `<td>${fmtVal(attr(data, yr, name)?.value)}</td>`).join("")}
      </tr>`;
    const s2uRow = `
      <tr class="snd-calc" title="Computed: ${sndState.scope === "us" ? "ending stocks ÷ (domestic consumption + exports)" : "ending stocks ÷ domestic consumption — world use excludes exports (globally they net against imports)"}">
        <td class="snd-attr">Stocks/Use <span class="snd-comp">calc</span></td>
        ${years.map((yr) => { const v = stocksToUse(data, yr); return `<td>${v == null ? "—" : v.toFixed(1) + "%"}</td>`; }).join("")}
      </tr>`;

    twrap.innerHTML = `
      <table class="tboard snd-table">
        <thead><tr>
          <th scope="col">${esc(scopeLabel())}${unit ? ` · ${esc(unit)}` : ""}</th>
          ${years.map((yr) => `<th scope="col">${esc(shortYear(yr))}</th>`).join("")}
        </tr></thead>
        <tbody>${ATTRS.map(row).join("")}${s2uRow}</tbody>
      </table>`;

    const points = years.map((yr) => ({ year: yr, pct: stocksToUse(data, yr) })).filter((p) => p.pct != null);
    if (points.length < 2) {
      cwrap.innerHTML = `<div class="p4-state">${points.length === 1
        ? `One market year on file (${esc(points[0].year)}: ${points[0].pct.toFixed(1)}%) — the trend appears as the table accretes years.`
        : `Stocks-to-use needs ending stocks, consumption and exports for the ${scopeLabel()} scope — not on file yet.`}</div>`;
    } else {
      cwrap.innerHTML = `
        <div class="p4-chart">${trendSvg(points, scopeLabel())}</div>
        <p class="p4-asof">${comLabel().toLowerCase()} · ${scopeLabel().toLowerCase()} scope · computed from USDA FAS PSD attributes</p>`;
    }
  }

  function load() {
    const commodity = sndState.commodity;
    twrap.innerHTML = `<div class="p4-state" aria-busy="true">Loading ${esc(commodity)} balance sheet…</div>`;
    cwrap.innerHTML = `<div class="p4-state" aria-busy="true">Loading…</div>`;
    // Teaser preview (free tier): blurred under the unlock card, and S&D is
    // Pro server-side now — skip the fetch, it would just 403.
    if (params.preview) return;
    fetchSnd(commodity).then((data) => {
      if (sig?.aborted || sndState.commodity !== commodity) return;
      paint(data);
    }).catch(() => {
      if (sig?.aborted || sndState.commodity !== commodity) return;
      noteEl.textContent = "";
      twrap.innerHTML = `<div class="p4-state">Couldn't reach the live backend for PSD data. <button type="button" class="p4-retry" data-retry="1">Retry</button></div>`;
      cwrap.innerHTML = `<div class="p4-state">No data — backend unreachable.</div>`;
    });
  }

  controls.addEventListener("click", (ev) => {
    const com = ev.target.closest("[data-com]");
    if (com && com.dataset.com !== sndState.commodity) {
      sndState.commodity = com.dataset.com;
      controls.querySelectorAll("[data-com]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.com === sndState.commodity)));
      load();
      return;
    }
    const sc = ev.target.closest("[data-scope]");
    if (sc && sc.dataset.scope !== sndState.scope) {
      sndState.scope = sc.dataset.scope;
      controls.querySelectorAll("[data-scope]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.scope === sndState.scope)));
      const data = sndCache.get(sndState.commodity);
      if (data) paint(data); else load(); // same payload carries both scopes — no refetch
    }
  }, { signal: sig });

  el.addEventListener("click", (ev) => {
    if (!ev.target.closest("[data-retry]")) return;
    sndCache.delete(sndState.commodity); // a retry must actually refetch
    load();
  }, { signal: sig });

  load();
}
