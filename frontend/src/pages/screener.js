// Screener — the full 42-contract universe as ONE flat sortable/filterable
// table: category pills, a ★ Watchlist toggle, a text filter, and per-row
// stars. Sort mirrors the boardSort mechanic (desc → asc → off per column)
// but keeps its OWN module-level state so board and screener never fight.
//
// Repaint economics (house rules): gf:tick patches the owned cells of one row
// in place (never a table rebuild, never a live re-sort — rows must not jump
// under the cursor); gf:watchlist syncs .starred classes in place, and only
// rebuilds rows when the ★ Watchlist filter is on (membership defines the row
// set). Full rebuilds happen only on explicit filter/sort interactions.
// Named single-line imports/exports only — the share bundler requires it.

import { contracts, categories, bySymbol } from "../data.js";
import { formatPrice, formatChange, formatPct, formatVolume, direction, monthTag, esc } from "../format.js";
import { tpanelHead, asOfLine, starBtnHtml, syncStars } from "../components.js";
import { isStarred, starredSymbols, toggleStar } from "../watchlist.js";
import { isLoggedIn } from "../auth.js";
import { pageSignal } from "../router.js";

// Module-level on purpose (same deliberate choice as components.js boardSort):
// filters and sort survive contract-page detours for free.
const scrState = { key: null, dir: null, cat: "All", watch: false, q: "" };

/* ---------- derived cells ---------- */

// Range position: where last sits in today's low→high span, 0..1.
// repairQuote guarantees low ≤ last ≤ high; a zero-width span (untraded /
// just-hydrated row) is null → rendered as a dash, sunk in sorts.
function rangePos(c) {
  const span = c.dayHigh - c.dayLow;
  if (!(span > 0)) return null;
  return Math.min(1, Math.max(0, (c.last - c.dayLow) / span));
}

function rangeCell(pos) {
  if (pos == null) return `<span class="dim">—</span>`;
  const p = Math.round(pos * 100);
  return `<span class="rp-wrap" title="Last sits at ${p}% of today's low→high range"><span class="rp-track" aria-hidden="true"><span class="rp-fill" style="width:${p}%"></span></span><span class="rp-val">${p}%</span></span>`;
}

// Vs settle: Above/Below word + absolute move in quote units. (The % basis is
// already the Chg % column — post-hardening, chg/pct are settle-based — so
// this column carries the complementary absolute-move-with-word view.)
function settleCell(c) {
  const dir = direction(c.chg);
  if (dir === "flat") return `<span class="vs flat">At settle</span>`;
  return `<span class="vs ${dir}">${dir === "up" ? "Above" : "Below"} ${formatChange(c, c.chg)}</span>`;
}

/* ---------- sorting & filtering ---------- */

const SORT_VALS = {
  sym: (c) => c.symbol,
  name: (c) => c.name,
  cat: (c) => c.category,
  last: (c) => c.last,
  pct: (c) => c.pct,
  range: (c) => rangePos(c),
  vol: (c) => c.volume,
  settle: (c) => c.chg,
};

function applySort(list) {
  const get = SORT_VALS[scrState.key];
  if (!get || !scrState.dir) return list;
  const sgn = scrState.dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    const va = get(a), vb = get(b);
    if (va == null || vb == null) return (va == null) - (vb == null); // nulls (—) sink either way
    if (typeof va === "string") return sgn * va.localeCompare(vb);
    return sgn * (va - vb);
  });
}

function filtered() {
  const q = scrState.q.trim().toLowerCase();
  return contracts.filter((c) =>
    (scrState.cat === "All" || c.category === scrState.cat) &&
    (!scrState.watch || isStarred(c.symbol)) &&
    (!q || c.symbol.toLowerCase().includes(q) || c.name.toLowerCase().includes(q) || c.category.toLowerCase().includes(q)));
}

/* ---------- render ---------- */

export function render(el) {
  const star = isLoggedIn(); // paint-time check (the route guard implies it; stay consistent with the board)
  const nCols = star ? 9 : 8;

  const rowHtml = (c) => {
    const dir = direction(c.chg);
    return `
      <tr class="rowlink" data-sym="${esc(c.symbol)}" tabindex="0" role="link">
        ${star ? `<td class="cell-star">${starBtnHtml(c.symbol)}</td>` : ""}
        <td class="c-left"><span class="sym">${esc(c.symbol)}</span></td>
        <td class="c-left c-name">${esc(c.name)}${monthTag(c)}</td>
        <td class="c-left c-cat">${esc(c.category)}</td>
        <td data-f="last"><b>${formatPrice(c, c.last)}</b></td>
        <td class="pct ${dir}" data-f="pct">${formatPct(c.pct)}</td>
        <td data-f="range">${rangeCell(rangePos(c))}</td>
        <td class="dim" data-f="vol">${formatVolume(c.volume)}</td>
        <td data-f="settle">${settleCell(c)}</td>
      </tr>`;
  };

  const th = (key, label, cls = "") => {
    const active = scrState.key === key && scrState.dir;
    const ariaSort = active ? ` aria-sort="${scrState.dir === "asc" ? "ascending" : "descending"}"` : "";
    const ind = active ? `<span class="sort-ind" aria-hidden="true">${scrState.dir === "asc" ? "▲" : "▼"}</span>` : "";
    return `<th scope="col"${cls ? ` class="${esc(cls)}"` : ""}${ariaSort}><button type="button" class="th-sort" data-scrsort="${esc(key)}" title="Sort by ${esc(label)} (cycles desc → asc → off)">${esc(label)}${ind}</button></th>`;
  };

  const tableHtml = () => {
    const list = applySort(filtered());
    let body = list.map(rowHtml).join("");
    if (!list.length) {
      const msg = scrState.watch && !starredSymbols().length
        ? "Star contracts from the board to build your list."
        : "No contracts match the current filters.";
      body = `<tr><td colspan="${nCols}"><div class="scr-empty">${msg}</div></td></tr>`;
    }
    return { count: list.length, html: `
      <table class="tboard scr-table">
        <thead>
          <tr>
            ${star ? `<th scope="col" class="cell-star"><span class="visually-hidden">Watchlist</span></th>` : ""}
            ${th("sym", "Symbol", "c-left")}${th("name", "Contract", "c-left")}${th("cat", "Category", "c-left")}
            ${th("last", "Last")}${th("pct", "Chg %")}${th("range", "Range pos")}
            ${th("vol", "Vol")}${th("settle", "Vs settle")}
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>` };
  };

  el.innerHTML = `
    <header class="page-head">
      <span class="microlabel">Markets desk</span>
      <h1>Screener</h1>
      <p>Every contract as one flat, sortable list — filter by category, text, or your starred watchlist.</p>
    </header>

    <section class="tpanel scr-panel" aria-label="Contract screener">
      ${tpanelHead("Screener", "flat universe · sorted client-side")}
      <div class="scr-filters" id="scr-filters">
        <div class="scr-pills" role="group" aria-label="Category filter">
          ${["All", ...categories].map((k) => `<button type="button" class="scr-pill" data-cat="${esc(k)}" aria-pressed="${k === scrState.cat}">${esc(k)}</button>`).join("")}
        </div>
        ${star ? `<button type="button" class="scr-pill scr-watch" id="scr-watch" aria-pressed="${esc(scrState.watch)}"><span aria-hidden="true">★</span> Watchlist</button>` : ""}
        <input id="scr-q" class="scr-q" type="search" value="${esc(scrState.q)}" placeholder="Filter symbol, name, category" aria-label="Text filter" autocomplete="off" spellcheck="false" />
        <span class="scr-count" id="scr-count"></span>
      </div>
      <p class="tp-asof" id="scr-asof">${asOfLine()}</p>
      <div class="board-scroll" id="scr-wrap"></div>
    </section>`;

  const wrap = el.querySelector("#scr-wrap");
  const filters = el.querySelector("#scr-filters");
  const countEl = el.querySelector("#scr-count");
  const panel = el.querySelector(".scr-panel");

  function paintTable() {
    const t = tableHtml();
    wrap.innerHTML = t.html; // safe: assembled by tableHtml() above from esc'd cells
    countEl.textContent = `${t.count} of ${contracts.length}`;
  }

  function paintPills() {
    filters.querySelectorAll("[data-cat]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cat === scrState.cat)));
    const w = filters.querySelector("#scr-watch");
    if (w) w.setAttribute("aria-pressed", String(scrState.watch));
  }

  paintTable();

  // Stars: CAPTURE-phase delegate so stopPropagation beats the row's bubble
  // navigation (same mechanic as the board); toggleStar is optimistic and the
  // gf:watchlist listener below repaints state — including failure reverts.
  panel.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-star]");
    if (!btn) return;
    ev.stopPropagation();
    toggleStar(btn.dataset.star);
  }, { capture: true, signal: pageSignal() });

  // Row navigation (delegated once — rows rebuild on every paintTable).
  wrap.addEventListener("click", (ev) => {
    if (ev.target.closest("a, .star-btn")) return;
    const tr = ev.target.closest("tr.rowlink");
    if (tr) location.hash = `#/contract/${tr.dataset.sym}`;
  }, { signal: pageSignal() });
  wrap.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    if (ev.target.closest("a, .star-btn")) return;
    const tr = ev.target.closest("tr.rowlink");
    if (!tr) return;
    ev.preventDefault(); // Space must not scroll the page
    location.hash = `#/contract/${tr.dataset.sym}`;
  }, { signal: pageSignal() });

  // Header sorts (delegated — thead rebuilds with the table).
  panel.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-scrsort]");
    if (!btn) return;
    const key = btn.dataset.scrsort;
    if (scrState.key !== key) { scrState.key = key; scrState.dir = "desc"; }
    else if (scrState.dir === "desc") scrState.dir = "asc";
    else { scrState.key = null; scrState.dir = null; }
    paintTable();
    wrap.querySelector(`[data-scrsort="${key}"]`)?.focus(); // re-render eats focus; keyboard cycling must survive
  }, { signal: pageSignal() });

  // Filter chips + text filter.
  filters.addEventListener("click", (ev) => {
    const pill = ev.target.closest("[data-cat]");
    if (pill) {
      scrState.cat = pill.dataset.cat;
      paintPills();
      paintTable();
      return;
    }
    if (ev.target.closest("#scr-watch")) {
      scrState.watch = !scrState.watch;
      paintPills();
      paintTable();
    }
  }, { signal: pageSignal() });
  el.querySelector("#scr-q").addEventListener("input", (ev) => {
    scrState.q = ev.target.value;
    paintTable(); // 42 rows — a rebuild is cheaper than being clever
  }, { signal: pageSignal() });

  // Live ticks → patch the one row's owned cells in place + directional flash.
  window.addEventListener("gf:tick", (ev) => {
    const tr = wrap.querySelector(`tr[data-sym="${ev.detail.symbol}"]`);
    if (!tr) return;
    const c = bySymbol(ev.detail.symbol);
    const dir = direction(c.chg);
    tr.querySelector('[data-f="last"]').innerHTML = `<b>${formatPrice(c, c.last)}</b>`;
    const pct = tr.querySelector('[data-f="pct"]');
    pct.className = `pct ${dir}`;
    pct.textContent = formatPct(c.pct);
    tr.querySelector('[data-f="range"]').innerHTML = rangeCell(rangePos(c));
    tr.querySelector('[data-f="vol"]').textContent = formatVolume(c.volume);
    tr.querySelector('[data-f="settle"]').innerHTML = settleCell(c);
    tr.classList.remove("flash-up", "flash-down");
    void tr.offsetWidth; // restart animation
    tr.classList.add(ev.detail.dir === "up" ? "flash-up" : "flash-down");
  }, { signal: pageSignal() });

  // Watchlist changes: row set only moves when the ★ filter is on.
  window.addEventListener("gf:watchlist", () => {
    if (scrState.watch) paintTable();
    else syncStars(wrap);
  }, { signal: pageSignal() });

  // Provenance line — same cheap 1 Hz text-node repaint as the markets board.
  const asofEl = el.querySelector("#scr-asof");
  const asofTimer = setInterval(() => {
    const s = asOfLine();
    if (asofEl.textContent !== s) asofEl.textContent = s;
  }, 1000);
  pageSignal().addEventListener("abort", () => clearInterval(asofTimer));
}
