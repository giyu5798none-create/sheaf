// Positioning desk — CFTC managed-money positioning for the 8 CBOT grain
// roots. Two panels: a summary table (latest net + 4-week change per root,
// fed by /api/cot) and a detail chart (~3y of weekly net position for the
// selected root, fed by /api/cot/{root}). Root selection: seg pills are the
// canonical keyboard-operable control (real buttons, aria-pressed); table
// rows select on click/Enter/Space as a convenience, while the symbol anchor
// inside each row still navigates to the contract page.
//
// Honesty rules: the cadence is stated up front (Tuesday positions, published
// Friday ~15:30 ET, disaggregated futures-only); a root whose latest report
// lags the pack keeps its true date with a tooltip naming the CFTC reporting
// threshold (oats does this in practice); the 4-week column stays "—" until
// that root's series actually arrives. Over file:// the page renders ONE
// honest panel and performs zero fetches.
// Named single-line imports/exports only — the share bundler requires it.

import { bySymbol } from "../data.js";
import { esc } from "../format.js";
import { pageSignal } from "../router.js";
import { getJSON } from "../live.js";
import { tpanelHead } from "../components.js";

// Same 8 roots (and order) as the backend's COT_MARKETS map.
const ROOTS = ["ZC", "ZW", "KE", "ZS", "ZM", "ZL", "ZO", "ZR"];

// Module-level like the screener's scrState: the selected root survives
// contract-page detours for free. The per-root series cache does too —
// weekly data cannot go stale within a session in any way that matters.
const posState = { root: "ZC" };
const seriesCache = new Map(); // root -> /api/cot/{root} payload
const inflight = new Map();    // root -> pending promise (dedupes warmup vs chart)

/* ---------- formatting ---------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate(iso) { // "2026-07-14" → "Jul 14 '26"
  if (!iso) return "—";
  const p = iso.split("-");
  return esc(`${MONTHS[+p[1] - 1]} ${+p[2]} '${p[0].slice(2)}`); // iso is server data
}

function fmtMonYr(iso) { // chart axis tick: "Jul '23"
  const p = iso.split("-");
  return esc(`${MONTHS[+p[1] - 1]} '${p[0].slice(2)}`); // iso is server data
}

// Net contracts as ±XXXk. The sign character carries direction (never color
// alone); values under 1k print raw so oats-sized numbers stay exact.
function fmtNet(v) {
  if (v == null) return "—";
  if (v === 0) return "0";
  const sign = v > 0 ? "+" : "-";
  const a = Math.abs(v);
  if (a >= 99950) return `${sign}${Math.round(a / 1000)}k`;
  if (a >= 1000) return `${sign}${(a / 1000).toFixed(1)}k`;
  return `${sign}${a}`;
}

const netDir = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
const fmtInt = (v) => (v == null ? "—" : Number(v).toLocaleString("en-US"));

// 4-week change from a series (oldest→newest): latest vs 4 reports back.
function fourWeekDelta(series) {
  if (!Array.isArray(series) || series.length < 5) return null;
  const last = series[series.length - 1].mmNet;
  const prior = series[series.length - 5].mmNet;
  if (last == null || prior == null) return null;
  return { delta: last - prior, vsDate: series[series.length - 5].date };
}

function fetchSeries(root) {
  if (seriesCache.has(root)) return Promise.resolve(seriesCache.get(root));
  if (inflight.has(root)) return inflight.get(root);
  const p = getJSON(`/api/cot/${root}`)
    .then((d) => { seriesCache.set(root, d); inflight.delete(root); return d; })
    .catch((e) => { inflight.delete(root); throw e; });
  inflight.set(root, p);
  return p;
}

/* ---------- net-position history chart (inline SVG) ---------- */

function chartSvg(data) {
  const s = data.series;
  const vals = s.map((p) => p.mmNet ?? 0);
  const w = 640, h = 240, padL = 14, padR = 60, padT = 22, padB = 30;
  const iw = w - padL - padR, ih = h - padT - padB;
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  const span0 = hi - lo || 1;
  lo -= span0 * 0.07; hi += span0 * 0.07;
  const x = (i) => padL + (s.length === 1 ? iw / 2 : (i / (s.length - 1)) * iw);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * ih;
  const clampX = (px) => Math.min(Math.max(px, padL + 26), w - padR - 26);

  const path = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const iLast = vals.length - 1;
  let iMin = 0, iMax = 0;
  vals.forEach((v, i) => { if (v < vals[iMin]) iMin = i; if (v > vals[iMax]) iMax = i; });

  const zy = y(0).toFixed(1);
  const last = vals[iLast];
  const lastDir = netDir(last);
  const lastMark = lastDir === "up" ? "var(--up-mark)" : lastDir === "down" ? "var(--down-mark)" : "var(--flat-mark)";

  // min/max markers — skipped when they coincide with the latest point (its
  // own label already carries the value).
  const marker = (i, above) => {
    if (i === iLast) return "";
    const px = x(i), py = y(vals[i]);
    return `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.5" fill="var(--text-muted)"/>
      <text x="${clampX(px).toFixed(1)}" y="${(above ? py - 8 : py + 15).toFixed(1)}" text-anchor="middle" fill="var(--text-secondary)">${fmtNet(vals[i])}</text>`;
  };

  const label = `Managed-money net position for ${esc(data.root)}, ${s.length} weekly reports from ${fmtDate(s[0].date)} to ${fmtDate(s[iLast].date)}; latest ${fmtNet(last)} contracts, range ${fmtNet(vals[iMin])} to ${fmtNet(vals[iMax])}`;

  return `
  <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${label}">
    <line x1="${padL}" y1="${zy}" x2="${w - padR}" y2="${zy}" stroke="var(--border-strong)" stroke-dasharray="4 4"/>
    <text x="${w - padR + 8}" y="${+zy + 3}" fill="var(--text-muted)">0</text>
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linejoin="round"/>
    ${marker(iMax, true)}
    ${iMin !== iMax ? marker(iMin, false) : ""}
    <circle cx="${x(iLast).toFixed(1)}" cy="${y(last).toFixed(1)}" r="4.5" fill="var(--surface-1)"/>
    <circle cx="${x(iLast).toFixed(1)}" cy="${y(last).toFixed(1)}" r="2.8" fill="${lastMark}"/>
    <text x="${(x(iLast) + 8).toFixed(1)}" y="${(y(last) + 3.5).toFixed(1)}" fill="var(--text-primary)" font-weight="600">${fmtNet(last)}</text>
    <text x="${padL}" y="${h - 8}" fill="var(--text-muted)">${fmtMonYr(s[0].date)}</text>
    <text x="${w - padR}" y="${h - 8}" text-anchor="end" fill="var(--text-muted)">${fmtMonYr(s[iLast].date)}</text>
  </svg>`;
}

/* ---------- render ---------- */

export function render(el, params = {}) {
  const head = `
    <header class="page-head">
      <span class="microlabel">Positioning desk</span>
      <h1>CFTC managed money</h1>
      <p>Where the funds sit in the grain complex — weekly · disaggregated futures-only · Tuesday positions released Fri 15:30 ET.</p>
    </header>`;

  // Offline email bundle: one honest panel, ZERO fetches.
  if (location.protocol === "file:" && !window.__SHEAF_SNAPSHOT) {
    el.innerHTML = `${head}
      <section class="panel p4-offline">
        <div class="panel-head"><h2>Positioning needs the live backend.</h2></div>
        <p class="panel-note">This offline bundle makes zero network requests. Run the FastAPI backend and open Sheaf over http:// to load real CFTC managed-money positioning for the 8 grain roots.</p>
      </section>`;
    return;
  }

  const segHtml = ROOTS.map((r) =>
    `<button type="button" class="scr-pill" data-root="${esc(r)}" aria-pressed="${r === posState.root}" title="${esc(bySymbol(r).name)}">${esc(r)}</button>`).join("");

  el.innerHTML = `${head}
    <div class="pos-grid">
      <section class="tpanel" aria-labelledby="pos-table-title">
        ${tpanelHead(`<span id="pos-table-title">Managed money — latest week</span>`, "net = long − short · contracts")}
        <div class="board-scroll" id="pos-twrap"><div class="p4-state" aria-busy="true">Loading CFTC positioning…</div></div>
      </section>
      <section class="tpanel" aria-labelledby="pos-chart-title">
        ${tpanelHead(`<span id="pos-chart-title">Net position history</span>`, "~3y weekly · zero line = flat")}
        <div class="pos-seg" role="group" aria-label="Chart root">${segHtml}</div>
        <div id="pos-cwrap"><div class="p4-state" aria-busy="true">Loading series…</div></div>
      </section>
    </div>`;

  const sig = pageSignal();
  const twrap = el.querySelector("#pos-twrap");
  const cwrap = el.querySelector("#pos-cwrap");
  const seg = el.querySelector(".pos-seg");

  /* ---- summary table ---- */

  function tableHtml(rows) {
    const byRoot = new Map(rows.map((r) => [r.root, r]));
    const maxDate = rows.reduce((m, r) => (r.date > m ? r.date : m), "");
    const tr = (root) => {
      const c = bySymbol(root);
      const r = byRoot.get(root);
      const sel = root === posState.root;
      const cached = seriesCache.get(root);
      const d4 = cached ? fourWeekDelta(cached.series) : null;
      const lag = r && maxDate && r.date < maxDate;
      return `
      <tr class="rowlink${sel ? " sel" : ""}" data-root="${esc(root)}" tabindex="0" role="button" aria-pressed="${sel}" aria-label="Chart ${esc(c.name)} positioning">
        <td class="cell-name">
          <span class="sym"><a href="#/contract/${esc(root)}" title="Open the ${esc(root)} contract page">${esc(root)}</a></span>
          <span class="contract">${esc(c.name)}</span>
        </td>
        <td class="net ${r ? netDir(r.mmNet) : "flat"}">${r ? fmtNet(r.mmNet) : "—"}</td>
        <td class="net ${d4 ? netDir(d4.delta) : "flat"}" data-c4="${esc(root)}"${d4 ? ` title="vs the ${fmtDate(d4.vsDate)} report"` : ""}>${d4 ? fmtNet(d4.delta) : "—"}</td>
        <td class="c-date"${lag ? ` title="No report since ${fmtDate(r.date)} — ${esc(c.name.toLowerCase())} fell below the CFTC reporting threshold"` : ""}>${r ? fmtDate(r.date) + (lag ? " ·" : "") : "—"}</td>
      </tr>`;
    };
    return `
      <table class="tboard pos-table">
        <thead><tr>
          <th scope="col">Market</th><th scope="col">MM net</th><th scope="col">4-wk Δ</th><th scope="col">Report</th>
        </tr></thead>
        <tbody>${ROOTS.map(tr).join("")}</tbody>
      </table>`;
  }

  async function loadLatest() {
    twrap.innerHTML = `<div class="p4-state" aria-busy="true">Loading CFTC positioning…</div>`;
    // Teaser preview (free tier): the page sits blurred under the unlock card,
    // and COT is Pro server-side now — skip the fetch, it would just 403.
    if (params.preview) return;
    try {
      const rows = await getJSON("/api/cot");
      if (sig?.aborted) return;
      if (!rows.length) {
        twrap.innerHTML = `<div class="p4-state">No COT reports ingested yet — the backend's weekly CFTC job hasn't run. <button type="button" class="p4-retry" data-retry="latest">Retry</button></div>`;
        return;
      }
      twrap.innerHTML = tableHtml(rows);
      warmup();
    } catch {
      if (sig?.aborted) return;
      twrap.innerHTML = `<div class="p4-state">Couldn't reach the live backend for CFTC data. <button type="button" class="p4-retry" data-retry="latest">Retry</button></div>`;
    }
  }

  // Fill the 4-week column as each root's series arrives (and warm the chart
  // cache). A failed series leaves an honest "—" — never a guessed number.
  function patch4wk(root) {
    const cached = seriesCache.get(root);
    const d4 = cached ? fourWeekDelta(cached.series) : null;
    const td = twrap.querySelector(`[data-c4="${root}"]`);
    if (!td || !d4) return;
    td.className = `net ${netDir(d4.delta)}`;
    td.title = `vs the ${fmtDate(d4.vsDate)} report`;
    td.textContent = fmtNet(d4.delta);
  }

  function warmup() {
    ROOTS.forEach((root) => fetchSeries(root)
      .then(() => { if (!sig?.aborted) patch4wk(root); })
      .catch(() => { /* honest "—" stands */ }));
  }

  /* ---- detail chart ---- */

  function loadChart(root) {
    cwrap.innerHTML = `<div class="p4-state" aria-busy="true">Loading ${esc(root)} series…</div>`;
    if (params.preview) return; // teaser preview — same reason as loadLatest
    fetchSeries(root).then((data) => {
      if (sig?.aborted || posState.root !== root) return;
      if (!data.series.length) {
        cwrap.innerHTML = `<div class="p4-state">No CFTC series ingested yet for ${esc(root)}. <button type="button" class="p4-retry" data-retry="${esc(root)}">Retry</button></div>`;
        return;
      }
      const last = data.series[data.series.length - 1];
      const dir = netDir(last.mmNet);
      cwrap.innerHTML = `
        <div class="p4-chart">${chartSvg(data)}</div>
        <div class="pos-stats">
          <span class="pos-stat"><span class="k">Net</span><span class="v ${dir}">${fmtNet(last.mmNet)}</span></span>
          <span class="pos-stat"><span class="k">Long</span><span class="v">${fmtInt(last.mmLong)}</span></span>
          <span class="pos-stat"><span class="k">Short</span><span class="v">${fmtInt(last.mmShort)}</span></span>
          <span class="pos-stat"><span class="k">Open int</span><span class="v">${fmtInt(last.oi)}</span></span>
          <span class="pos-stat"><span class="k">Report</span><span class="v">${fmtDate(last.date)}</span></span>
        </div>
        <p class="p4-asof">${esc(data.market.toLowerCase())} · CFTC disaggregated · futures only</p>`;
    }).catch(() => {
      if (sig?.aborted || posState.root !== root) return;
      cwrap.innerHTML = `<div class="p4-state">Couldn't load the ${esc(root)} series. <button type="button" class="p4-retry" data-retry="${esc(root)}">Retry</button></div>`;
    });
  }

  /* ---- selection (pills are canonical; rows are a convenience) ---- */

  function select(root) {
    if (posState.root === root) return;
    posState.root = root;
    seg.querySelectorAll("[data-root]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.root === root)));
    twrap.querySelectorAll("tr[data-root]").forEach((row) => {
      const on = row.dataset.root === root;
      row.classList.toggle("sel", on);
      row.setAttribute("aria-pressed", String(on));
    });
    loadChart(root);
  }

  seg.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-root]");
    if (b) select(b.dataset.root);
  }, { signal: sig });

  twrap.addEventListener("click", (ev) => {
    if (ev.target.closest("a")) return; // the contract anchor handles itself
    const row = ev.target.closest("tr[data-root]");
    if (row) select(row.dataset.root);
  }, { signal: sig });
  twrap.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    if (ev.target.closest("a")) return;
    const row = ev.target.closest("tr[data-root]");
    if (!row) return;
    ev.preventDefault(); // Space must not scroll the page
    select(row.dataset.root);
  }, { signal: sig });

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-retry]");
    if (!b) return;
    if (b.dataset.retry === "latest") loadLatest();
    else loadChart(b.dataset.retry);
  }, { signal: sig });

  loadLatest();
  loadChart(posState.root);
}
