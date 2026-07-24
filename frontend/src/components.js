import { esc, formatPrice, formatChange, formatPct, formatVolume, direction, arrowSvg, monthTag } from "./format.js";
import { sparkline } from "./sparkline.js";
import { dataMode, liveSymbols, cbotOpenAt, euronextOpenAt, globexOpenAt } from "./data.js";
import { lastQuotesTime, feedStale } from "./live.js";
import { isLoggedIn } from "./auth.js";
import { isStarred, toggleStar } from "./watchlist.js";

/* ---------- Board "as of" line (data-age truth) ---------- */

const CT_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Chicago", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

// One line of provenance for the board header: the backend's actual quote
// fetch time in CT for the live feed, an explicit "simulated tape" otherwise.
// Never claims a freshness it cannot back.
export function asOfLine() {
  const t = lastQuotesTime();
  if (dataMode.market !== "live" || !t) return "simulated tape";
  // Past the stale threshold the delay is no longer ~10 min — drop the claim
  // and let the timestamp (and the badge's STALE · Xm) carry the age.
  return `as of ${CT_TIME.format(t)} CT` + (feedStale() ? "" : " · delayed ~10 min");
}

/* ---------- Stat tiles ---------- */

export function renderStatTiles(el, contracts, symbols) {
  el.innerHTML = symbols.map((sym) => {
    const c = contracts.find((k) => k.symbol === sym);
    const dir = direction(c.chg);
    return `
    <a class="stat-tile" href="#/contract/${esc(c.symbol)}" data-sym="${esc(c.symbol)}" aria-label="${esc(c.name)}${monthTag(c)}, ${formatPrice(c, c.last)} ${esc(c.unit)}, ${formatPct(c.pct)}">
      <div>
        <p class="label">${esc(c.name)}${monthTag(c)} <span class="microlabel">${esc(c.exchange)}</span></p>
        <p class="value">${formatPrice(c, c.last)}<span class="unit">${esc(c.unit)}</span></p>
        <p class="delta ${dir}">${arrowSvg(dir)}${formatChange(c, c.chg)} (${formatPct(c.pct)})</p>
      </div>
      <div class="trend">${sparkline(c.history, dir, { width: 84, height: 40, tone: "muted" })}</div>
    </a>`;
  }).join("");
}

/* ---------- Quote board ---------- */

export function renderQuoteBoard(el, contracts, exchanges) {
  const groups = exchanges.map((ex) => {
    const rows = contracts.filter((c) => c.exchange === ex).map((c) => {
      const dir = direction(c.chg);
      return `
      <tr class="rowlink" data-sym="${esc(c.symbol)}">
        <td class="cell-name">
          <span class="sym"><a href="#/contract/${esc(c.symbol)}">${esc(c.symbol)}</a></span>
          <span class="contract">${esc(c.name)}${monthTag(c)}${c.unit ? ` · ${esc(c.unit)}` : ""}</span>
        </td>
        <td data-f="last">${formatPrice(c, c.last)}</td>
        <td class="chg ${dir}" data-f="chg">${formatChange(c, c.chg)}</td>
        <td class="pct ${dir}" data-f="pct">${formatPct(c.pct)}</td>
        <td class="cell-spark">${sparkline(c.history, dir)}</td>
        <td>${formatVolume(c.volume)}</td>
        <td>${formatVolume(c.oi)}</td>
      </tr>`;
    }).join("");
    return `<tr class="group-row"><td colspan="7">${esc(ex)}</td></tr>${rows}`;
  }).join("");

  el.innerHTML = `
  <table class="board">
    <thead>
      <tr>
        <th scope="col">Contract</th>
        <th scope="col">Last</th>
        <th scope="col">Chg</th>
        <th scope="col">Chg %</th>
        <th scope="col" class="col-spark">Today</th>
        <th scope="col">Volume</th>
        <th scope="col">Open int</th>
      </tr>
    </thead>
    <tbody>${groups}</tbody>
  </table>`;

  el.querySelectorAll("tr.rowlink").forEach((tr) => {
    tr.addEventListener("click", (ev) => {
      if (ev.target.closest("a")) return; // the anchor handles itself
      location.hash = `#/contract/${tr.dataset.sym}`;
    });
  });
}

/* ---------- Terminal panel chrome (Sitagri-style header garnish) ---------- */

export function tpanelHead(title, note = "", extra = "") {
  return `
  <div class="tpanel-head">
    <h2>${title}</h2>
    ${note ? `<span class="tp-note">${note}</span>` : ""}
    ${extra}
    <span class="tp-controls" aria-hidden="true">
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 6h8"/></svg>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 2v8M2 6h8"/></svg>
      <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m3 3 6 6M9 3l-6 6"/></svg>
    </span>
  </div>`;
}

/* ---------- Watchlist stars (Phase 4) ---------- */

// House icon style — geometric star outline; CSS fills it via .starred
// (--accent when starred, --text-muted otherwise — never color-only: the
// fill/outline shape change carries the state too).
const STAR_PATH = "m12 3.6 2.5 5.06 5.6.82-4.05 3.95.96 5.57L12 16.37 6.99 19l.96-5.57L3.9 9.48l5.6-.82Z";

// Toggle-button pattern: constant accessible name ("Star ZC"), state in
// aria-pressed. Shared by the board, the screener, and the contract hero.
export function starBtnHtml(sym, extra = "") {
  const on = isStarred(sym);
  return `<button type="button" class="star-btn${on ? " starred" : ""}${extra ? " " + esc(extra) : ""}" data-star="${esc(sym)}" aria-label="Star ${esc(sym)}" aria-pressed="${on ? "true" : "false"}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${STAR_PATH}"/></svg></button>`;
}

// Repaint every star under root in place (class + aria-pressed) — the cheap
// gf:watchlist path; no re-render, no layout beyond the toggled button.
export function syncStars(root) {
  root.querySelectorAll("[data-star]").forEach((b) => {
    const on = isStarred(b.dataset.star);
    b.classList.toggle("starred", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

// One-time per board container: a CAPTURE-phase click delegate (stopPropagation
// runs before the row's bubble listener, so a star click never triggers the
// row's contract navigation) + a self-cleaning window gf:watchlist listener
// that syncs .starred classes in place. The container survives header-click
// re-renders, so the dataset guard stops listener stacking; the window
// listener removes itself once the container leaves the DOM (navigation).
function wireStars(el) {
  if (el.dataset.starWired) return;
  el.dataset.starWired = "1";
  el.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-star]");
    if (!btn) return;
    ev.stopPropagation();          // row navigation must not fire
    toggleStar(btn.dataset.star);  // optimistic — gf:watchlist repaints below
  }, true);
  const repaint = () => {
    if (!el.isConnected) { window.removeEventListener("gf:watchlist", repaint); return; }
    syncStars(el);
  };
  window.addEventListener("gf:watchlist", repaint);
}

/* ---------- Dense terminal futures board ---------- */

function chgFill(c, dir) {
  return `<span class="chgfill ${dir}" data-f="chgfill">${arrowSvg(dir)}${formatChange(c, c.chg)}</span>`;
}

/* Column sorting (Hardening: interaction). Module-level state is deliberate —
   per page-render is enough (markets is the only sortable caller) and it
   survives header-click re-renders for free. dir cycles null → "desc" →
   "asc" → null per column; flat=true ignores category grouping and sorts the
   whole universe as one list. */
export const boardSort = { key: null, dir: null, flat: false };

// Sortable numeric columns only. The indicative bid/ask columns are excluded
// on purpose: they are derived garnish (last ± tick), so "sorting" them would
// just re-sort Last while implying the fake book is real data.
const SORT_VALS = {
  last: (c) => c.last,
  chg: (c) => c.chg,
  pct: (c) => c.pct,
  vol: (c) => c.volume,
  oi: (c) => c.oi,
  settle: (c) => c.prevSettle,
};

// Rows are (re)ordered ONLY here — at render time (navigation / full board
// paint) and on explicit header clicks. The gf:tick repaint path updates
// cells in place (updateTerminalRow) and deliberately never re-sorts: live
// re-sorting on every tick would make rows jump under the cursor mid-read.
function applySort(list) {
  const get = SORT_VALS[boardSort.key];
  if (!get || !boardSort.dir) return list;
  const sgn = boardSort.dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va == null || vb == null) return (va == null) - (vb == null); // nulls (—) sink either way
    return sgn * (va - vb);
  });
}

export function renderTerminalBoard(el, contracts, groupList, opts = {}) {
  const sortable = !!opts.sortable;
  // Star column is a PAINT-time login check: logged-out visitors get no star
  // cells at all (login/logout re-renders every page via gf:auth → navigate).
  const star = isLoggedIn();
  const nCols = star ? 12 : 11;
  // First data paint clears the boot skeleton (fixtures count as data).
  el.classList.remove("board-skel");
  el.removeAttribute("aria-busy");
  // Groups by category (falls back to exchange for legacy callers). Every
  // contract MUST belong to a listed group or it would silently vanish.
  const byGroup = (c) => c.category || c.exchange;
  const rowHtml = (c) => {
    const dir = direction(c.chg);
    // Per-row SIM marker: resolved at PAINT time (liveSymbols fills on first
    // hydration; the row repaints on gf:tick so this self-corrects). Only
    // meaningful once the feed is live — the all-sim board is labeled wholesale.
    const simRow = dataMode.market === "live" && !liveSymbols.has(c.symbol);
    // The row itself is the keyboard target (role="link" + tabindex); the
    // inner symbol anchor keeps pointer/middle-click semantics but leaves the
    // tab order (tabindex="-1") so each row is exactly one stop.
    return `
      <tr class="rowlink" data-sym="${esc(c.symbol)}" tabindex="0" role="link">
        ${star ? `<td class="cell-star">${starBtnHtml(c.symbol)}</td>` : ""}
        <td class="cell-name">
          <span class="sym"><a href="#/contract/${esc(c.symbol)}" tabindex="-1">${esc(c.symbol)}</a></span>
          <span class="contract">${esc(c.name)}${monthTag(c)}<i class="sim-tag" data-f="simtag" title="Simulated — no free licensed feed for this market."${simRow ? "" : " hidden"}>SIM</i></span>
        </td>
        <td data-f="last"><b>${formatPrice(c, c.last)}</b></td>
        <td>${chgFill(c, dir)}</td>
        <td class="pct ${dir}" data-f="pct">${formatPct(c.pct)}</td>
        <td class="dim" data-f="bid">${formatPrice(c, c.last - c.tick)}</td>
        <td class="dim" data-f="ask">${formatPrice(c, c.last + c.tick)}</td>
        <td class="dim" data-f="high">${formatPrice(c, c.dayHigh)}</td>
        <td class="dim" data-f="low">${formatPrice(c, c.dayLow)}</td>
        <td class="dim" data-f="vol">${formatVolume(c.volume)}</td>
        <td class="dim" data-f="oi">${formatVolume(c.oi)}</td>
        <td class="dim" data-f="settle">${formatPrice(c, c.prevSettle)}</td>
      </tr>`;
  };

  const groups = sortable && boardSort.flat
    // Flat view: grouping ignored, the whole universe sorted as one list.
    ? applySort(contracts).map(rowHtml).join("")
    : groupList.map((g) => {
        const members = contracts.filter((c) => byGroup(c) === g);
        const rows = (sortable ? applySort(members) : members).map(rowHtml).join("");
        return rows ? `<tr class="group-row"><td colspan="${nCols}">${esc(g)}</td></tr>${rows}` : "";
      }).join("");

  const IND_TITLE = ` title="Indicative — derived from last ± one tick; delayed feeds carry no order book."`;
  // O.I. honesty: Yahoo's continuous symbols never carry open interest, so
  // live rows show "—" by design. Explain once at the header instead of
  // faking numbers or littering every cell.
  const OI_TITLE = ` title="Open interest is not provided by the delayed feed for continuous contracts — those rows show a dash. Euronext sim rows model it."`;
  const plainTh = (label, title = "") => `<th scope="col"${/* safe: fixed attr fragment from local consts */ title}>${esc(label)}</th>`;
  const th = (key, label, thTitle = "") => {
    if (!sortable) return plainTh(label, thTitle);
    const active = boardSort.key === key && boardSort.dir;
    const ariaSort = active ? ` aria-sort="${boardSort.dir === "asc" ? "ascending" : "descending"}"` : "";
    const ind = active ? `<span class="sort-ind" aria-hidden="true">${boardSort.dir === "asc" ? "▲" : "▼"}</span>` : "";
    return `<th scope="col"${/* safe: fixed attr fragment from local consts */ thTitle}${ariaSort}><button type="button" class="th-sort" data-sort="${esc(key)}" title="Sort by ${esc(label)} (cycles high → low → off)">${esc(label)}${ind}</button></th>`;
  };

  el.innerHTML = `
  <div class="board-scroll">
  <table class="tboard">
    <thead>
      <tr>
        ${star ? `<th scope="col" class="cell-star"><span class="visually-hidden">Watchlist</span></th>` : ""}
        ${plainTh("Contract")}${th("last", "Last")}${th("chg", "Chg")}
        ${th("pct", "Chg %")}
        ${plainTh("Ind. bid", IND_TITLE)}
        ${plainTh("Ind. ask", IND_TITLE)}
        ${plainTh("High")}${plainTh("Low")}${th("vol", "Vol")}
        ${th("oi", "O.I.", OI_TITLE)}${th("settle", "Settle")}
      </tr>
    </thead>
    <tbody>${groups}</tbody>
  </table>
  </div>`;

  el.querySelectorAll("tr.rowlink").forEach((tr) => {
    tr.addEventListener("click", (ev) => {
      if (ev.target.closest("a, .star-btn")) return; // anchor & star handle themselves
      location.hash = `#/contract/${tr.dataset.sym}`;
    });
    tr.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      if (ev.target.closest("a, .star-btn")) return; // native controls handle their own Enter/Space
      ev.preventDefault(); // Space must not scroll the page
      location.hash = `#/contract/${tr.dataset.sym}`;
    });
  });

  if (star) wireStars(el);

  if (sortable) {
    el.querySelectorAll(".th-sort").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.sort;
        if (boardSort.key !== key) { boardSort.key = key; boardSort.dir = "desc"; }
        else if (boardSort.dir === "desc") boardSort.dir = "asc";
        else { boardSort.key = null; boardSort.dir = null; }
        renderTerminalBoard(el, contracts, groupList, opts); // explicit re-sort — the only tick-time reorder trigger
        el.querySelector(`.th-sort[data-sort="${key}"]`)?.focus(); // re-render eats focus; keyboard cycling must survive
      });
    });
  }
}

// Per-row SIM tags are painted from the live/sim split AT PAINT TIME, but that
// split changes after the paint: a fresh load renders fixtures (mode "sim", so
// no row is singled out), then hydration flips most rows to real data. The board
// is not re-rendered on hydration, so those tags stayed hidden for the whole
// session unless something else forced a re-render — leaving the header's "N sim
// rows tagged" summary pointing at tags nobody could see. Repaint them on the
// mode broadcast; attribute-only, so sort order, scroll and focus survive.
export function paintSimTags(root) {
  if (!root) return;
  for (const tag of root.querySelectorAll('[data-f="simtag"]')) {
    const tr = tag.closest("tr[data-sym]");
    if (tr) tag.hidden = !(dataMode.market === "live" && !liveSymbols.has(tr.dataset.sym));
  }
}

export function updateTerminalRow(tr, c) {
  const dir = direction(c.chg);
  // SIM marker tracks live-feed membership on every repaint.
  const simTag = tr.querySelector('[data-f="simtag"]');
  if (simTag) simTag.hidden = !(dataMode.market === "live" && !liveSymbols.has(c.symbol));
  tr.querySelector('[data-f="last"]').innerHTML = `<b>${formatPrice(c, c.last)}</b>`;
  const fill = tr.querySelector('[data-f="chgfill"]');
  fill.className = `chgfill ${dir}`;
  fill.innerHTML = `${arrowSvg(dir)}${formatChange(c, c.chg)}`;
  const pct = tr.querySelector('[data-f="pct"]');
  pct.className = `pct ${dir}`;
  pct.textContent = formatPct(c.pct);
  tr.querySelector('[data-f="bid"]').textContent = formatPrice(c, c.last - c.tick);
  tr.querySelector('[data-f="ask"]').textContent = formatPrice(c, c.last + c.tick);
  tr.querySelector('[data-f="high"]').textContent = formatPrice(c, c.dayHigh);
  tr.querySelector('[data-f="low"]').textContent = formatPrice(c, c.dayLow);
  // vol/oi/settle also change when a real feed hydrates a row (oi → "—",
  // settle → real prev-settle), so refresh them too.
  tr.querySelector('[data-f="vol"]').textContent = formatVolume(c.volume);
  tr.querySelector('[data-f="oi"]').textContent = formatVolume(c.oi);
  tr.querySelector('[data-f="settle"]').textContent = formatPrice(c, c.prevSettle);
}

/* ---------- Top movers ---------- */

export function renderTopMovers(el, contracts) {
  const sorted = [...contracts].sort((a, b) => b.pct - a.pct);
  const gainers = sorted.filter((c) => c.pct > 0).slice(0, 5);
  const losers = sorted.filter((c) => c.pct < 0).slice(-5).reverse();

  const item = (c) => {
    const dir = direction(c.chg);
    return `
    <a class="mover" href="#/contract/${esc(c.symbol)}">
      <div class="who"><span class="sym">${esc(c.symbol)}</span><span class="name">${esc(c.name)}${monthTag(c)}</span></div>
      <div class="move ${dir}">${arrowSvg(dir)}${formatPct(c.pct)}</div>
    </a>`;
  };

  el.innerHTML = `
  <div class="movers">
    <div><h3>Gainers</h3>${gainers.map(item).join("") || `<p class="panel-note">None today</p>`}</div>
    <div><h3>Losers</h3>${losers.map(item).join("") || `<p class="panel-note">None today</p>`}</div>
  </div>`;
}

/* ---------- Heatmap ---------- */

// Diverging fill: mix the up/down pole toward the panel surface by |pct| band.
// Signed % labels on every tile keep color from being the only channel.

const BANDS = [0.25, 0.5, 1.0, 2.0];
const STRENGTH = [0.22, 0.4, 0.6, 0.8, 1.0];

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function mix(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }
function luminance([r, g, b]) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function cssVarRgb(name) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return hexToRgb(v);
}

export function renderHeatmap(el, contracts) {
  const surface = cssVarRgb("--surface-1");
  const upPole = cssVarRgb("--pole-up");
  const downPole = cssVarRgb("--pole-down");
  const neutral = cssVarRgb("--pole-neutral");

  el.innerHTML = `<div class="heatmap">${contracts.map((c) => {
    const abs = Math.abs(c.pct);
    let fill;
    if (abs < 0.05) {
      fill = neutral;
    } else {
      const band = BANDS.findIndex((b) => abs < b);
      const t = STRENGTH[band === -1 ? BANDS.length : band];
      fill = mix(surface, c.pct > 0 ? upPole : downPole, t);
    }
    const ink = luminance(fill) > 0.35 ? "#16241c" : "#f2f5ef";
    return `
    <a class="tile" style="background:rgb(${/* safe: numeric rgb triple */ fill.join(",")});color:${ink}" href="#/contract/${esc(c.symbol)}"
       aria-label="${esc(c.name)}${monthTag(c)}: ${formatPct(c.pct)}"
       title="${esc(c.name)}${monthTag(c)} — ${formatChange(c, c.chg)} (${formatPct(c.pct)})">
      <span class="t-sym">${esc(c.symbol)}</span>
      <span class="t-pct">${formatPct(c.pct)}</span>
    </a>`;
  }).join("")}</div>`;
}

/* ---------- Session status with countdown clocks ---------- */
// The open/closed functions themselves live in data.js (single source of
// truth: the sim/micro tick loops gate on the same logic that paints these
// chips, so "Closed" and a moving tape can never disagree).

// Scan forward (5-min steps, refined to the minute) for the next open/close flip.
function nextFlip(isOpenAt, from = new Date()) {
  const state = isOpenAt(from);
  const step = 5 * 60000;
  for (let t = from.getTime() + step; t < from.getTime() + 5 * 86400000; t += step) {
    if (isOpenAt(new Date(t)) !== state) {
      for (let m = t - step + 60000; m <= t; m += 60000) {
        if (isOpenAt(new Date(m)) !== state) return new Date(m);
      }
    }
  }
  return null;
}

function untilLabel(when, now = new Date()) {
  if (!when) return "";
  const ms = when - now;
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.round((ms % 3600000) / 60000);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m`;
}

export function sessionInfo(now = new Date()) {
  return [
    { name: "CBOT", fn: cbotOpenAt },
    { name: "Euronext", fn: euronextOpenAt },
    { name: "24H · Globex", fn: globexOpenAt }, // simplified umbrella (energies, metals, softs, livestock, FX)
  ].map(({ name, fn }) => {
    const open = fn(now);
    const flip = nextFlip(fn, now);
    return { name, open, label: `${open ? "closes" : "opens"} in ${untilLabel(flip, now)}` };
  });
}

export function renderMarketStatus(el) {
  el.innerHTML = sessionInfo().map((c) => `
    <span class="status-chip ${c.open ? "open" : ""}" title="${esc(c.name)} ${c.open ? "session open" : "session closed"}, ${esc(c.label)}">
      <span class="dot" aria-hidden="true"></span>${esc(c.name)}
      <span class="state">${c.open ? "Open" : "Closed"}</span>
      <span class="until">· ${esc(c.label)}</span>
    </span>`).join("");
}

/* ---------- Ticker tape ---------- */

function tickerItem(c) {
  const dir = direction(c.chg);
  return `
  <a class="tick-item" href="#/contract/${esc(c.symbol)}" data-tick="${esc(c.symbol)}">
    <span class="ti-sym">${esc(c.symbol)}</span>
    <span class="ti-last">${formatPrice(c, c.last)}</span>
    <span class="ti-chg ${dir}">${arrowSvg(dir)}${formatPct(c.pct)}</span>
  </a>`;
}

// Ticker hosts → their live gf:tick controller (candles.js idiom) so a
// re-render into the same element replaces its listener instead of stacking.
const tickerCtrls = new WeakMap();

export function renderTicker(el, contracts) {
  const row = contracts.map(tickerItem).join("");
  // duplicated track = seamless loop; duration ∝ item count keeps speed constant
  el.innerHTML = `<div class="ticker-track" style="animation-duration:${Math.max(30, contracts.length * 3.2)}s">${row}${row}</div>`;

  tickerCtrls.get(el)?.abort();
  const ctrl = new AbortController();
  tickerCtrls.set(el, ctrl);
  window.addEventListener("gf:tick", (ev) => {
    if (!el.isConnected) { ctrl.abort(); return; } // host left the DOM — tear down
    const c = contracts.find((k) => k.symbol === ev.detail.symbol);
    if (!c) return; // gf:tick fires for every symbol; the tape renders a subset
    el.querySelectorAll(`[data-tick="${c.symbol}"]`).forEach((a) => {
      const dir = direction(c.chg);
      a.querySelector(".ti-last").textContent = formatPrice(c, c.last);
      const chgEl = a.querySelector(".ti-chg");
      chgEl.className = `ti-chg ${dir}`;
      chgEl.innerHTML = `${arrowSvg(dir)}${formatPct(c.pct)}`;
      a.classList.remove("flash-up", "flash-down");
      void a.offsetWidth; // restart animation
      a.classList.add(ev.detail.dir === "up" ? "flash-up" : "flash-down");
    });
  }, { signal: ctrl.signal });
}
