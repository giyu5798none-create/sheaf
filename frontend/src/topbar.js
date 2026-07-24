// Topbar behaviors — the slim chrome after the sidebar took over navigation.
// One piece now: the search centerpiece (quick-find). Focusing the empty input
// shows curated "popular" instruments + page destinations; typing searches the
// full universe. Page nav + the account chip moved to the sidebar
// (src/sidebar.js), which still imports the shared `dropdown` helper below.

import { contracts } from "./data.js";
import { isLoggedIn } from "./auth.js";
import { esc } from "./format.js";
import { proBadge } from "./paywall.js";
import { PAGES } from "./nav.js";

// Curated "popular searches" shown before the user types.
const POPULAR = ["ZC", "ZW", "ZS", "CL", "GC", "ES", "EURUSD", "DX"];

export function initTopbar() {
  initQfind();
}

/* ---------- shared dropdown helper (used by the sidebar account menu) ---------- */

export function dropdown(btn, pop, { onOpen, closeOnSelect = true } = {}) {
  function close() {
    pop.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  }
  function open() {
    onOpen?.();
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
  }
  btn.addEventListener("click", () => (pop.hidden ? open() : close()));
  document.addEventListener("click", (ev) => {
    if (!pop.hidden && !ev.target.closest(`#${btn.id}`) && !ev.target.closest(`#${pop.id}`)) close();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !pop.hidden) { close(); btn.focus(); }
  });
  pop.addEventListener("click", (ev) => { if (closeOnSelect && ev.target.closest("a, button")) close(); });
  return { open, close };
}

/* ---------- Search (quick find + popular) ---------- */

function initQfind() {
  const qInput = document.getElementById("qfind-input");
  const qPop = document.getElementById("qfind-pop");
  if (!qInput || !qPop) return;
  let qActive = 0;

  const qNarrow = window.matchMedia("(max-width: 1023px)");
  const qPlaceholder = () => { qInput.placeholder = qNarrow.matches ? "Search" : "Search markets & pages"; };
  qNarrow.addEventListener("change", qPlaceholder);
  qPlaceholder();

  const bySym = (s) => contracts.find((c) => c.symbol === s);

  function qMatches(q) {
    const s = q.trim().toLowerCase();
    if (!s) return POPULAR.map(bySym).filter(Boolean);
    return contracts.filter((c) =>
      c.symbol.toLowerCase().startsWith(s) ||
      c.name.toLowerCase().includes(s) ||
      (c.category || c.exchange || "").toLowerCase().includes(s)
    ).slice(0, 10);
  }

  function rows(q) {
    const items = qMatches(q).map((c) => ({
      href: `#/contract/${c.symbol}`,
      html: `<span class="qf-sym">${esc(c.symbol)}</span><span>${esc(c.name)}${c.month ? ` · ${esc(c.month)}` : ""}</span><span class="qf-cat">${esc(c.category || c.exchange || "")}</span>`,
    }));
    if (!q.trim() && isLoggedIn()) {
      items.push(...PAGES.filter((p) => p.route !== "home").map((p) => ({
        href: p.hash,
        html: `<span class="qf-sym qf-page">→</span><span>${esc(p.label)}${p.pro ? proBadge() : ""}</span><span class="qf-cat">page</span>`,
      })));
    }
    return items;
  }

  // Combobox ARIA: the input (role="combobox" in index.html) mirrors the pop's
  // open state via aria-expanded and points aria-activedescendant at the
  // active option — options carry ids for exactly this.
  function qRender() {
    const items = rows(qInput.value);
    qPop.hidden = false;
    qInput.setAttribute("aria-expanded", "true");
    if (!items.length) {
      qInput.removeAttribute("aria-activedescendant"); // nothing active in an empty listbox
      qPop.innerHTML = `<div class="qf-empty">No match for "${esc(qInput.value.trim())}"</div>`; // esc(): raw input must never hit innerHTML
      return;
    }
    qActive = Math.min(qActive, items.length - 1);
    qInput.setAttribute("aria-activedescendant", `qf-opt-${qActive}`);
    qPop.innerHTML =
      (qInput.value.trim() ? "" : `<div class="qf-label">Popular</div>`) +
      items.map((it, i) => `
        <a href="${esc(it.href)}" id="qf-opt-${esc(i)}" role="option" class="${i === qActive ? "active" : ""}" aria-selected="${i === qActive}">${/* safe: built from esc'd pieces in buildResults above */ it.html}</a>`).join("");
  }

  function qClose() {
    qPop.hidden = true;
    qInput.setAttribute("aria-expanded", "false");
    qInput.removeAttribute("aria-activedescendant");
    qInput.value = "";
    qActive = 0;
  }

  qInput.addEventListener("focus", () => { qActive = 0; qRender(); });
  qInput.addEventListener("input", () => { qActive = 0; qRender(); });
  qInput.addEventListener("keydown", (ev) => {
    const items = rows(qInput.value);
    if (ev.key === "ArrowDown") { ev.preventDefault(); qActive = Math.min(qActive + 1, items.length - 1); qRender(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); qActive = Math.max(qActive - 1, 0); qRender(); }
    else if (ev.key === "Enter" && items.length) { location.hash = items[qActive].href; qClose(); qInput.blur(); }
    else if (ev.key === "Escape") { qClose(); qInput.blur(); }
  });
  qInput.addEventListener("blur", () => setTimeout(qClose, 160)); // let clicks land first
  qPop.addEventListener("pointerdown", (ev) => {
    const a = ev.target.closest("a");
    if (a) { location.hash = a.getAttribute("href"); qClose(); }
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key !== "/" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = document.activeElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    ev.preventDefault();
    qInput.focus();
  });
}
