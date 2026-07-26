// Price alerts (Pro) — bell + alert center in the topbar, client-side crossing
// engine on the gf:tick tape, and bottom-right trigger toasts.
//
// Lifecycle: armed (active) → triggered (awaiting ack) → dismissed (deleted)
// or re-armed. Bell badge = count of triggered alerts, so persistence across
// reloads falls out of the store for free.
//
// Modes: "none" (logged out — bell hidden), "live" (backend session — REST
// via authedCall), "local" (offline demo / file:// — localStorage, zero
// fetches). Free tier never loads or evaluates alerts: the bell only renders
// the upgrade nudge, and the server 403s alert CRUD for non-Pro anyway.
// Named single-line imports/exports only — the share bundler requires it.

import { contracts, bySymbol, liveSymbols } from "./data.js";
import { isLoggedIn, tier, authMode, currentUser, authedCall } from "./auth.js";
import { esc, formatPrice, arrowSvg } from "./format.js";
import { dropdown } from "./topbar.js";
import { migrateKey } from "./storage.js";
import { track } from "./telemetry.js";

const KEY = migrateKey(localStorage, "alerts");
const MAX_ALERTS = 20;
const TOAST_MAX = 4;

let alerts = [];                 // [{id, symbol, op, threshold, active, createdAt, triggeredAt}]
const armed = new Map();         // symbol -> alert[] (active only) — rebuilt by reindex()
let loadedKey = null;            // `${mode}:${tier}:${email}` — dedupes double loads (init + gf:auth)
let ready = false;               // has `alerts` loaded for the CURRENT account? (see alertsReady)
let popPaint = null;             // repaints the dropdown body if it is open

let bellHost = null;
let bellBtn = null;
let bellPop = null;
let bellBadge = null;
let popClose = null;             // dropdown()'s close — used by nudge/link navigation

// Create-form memory across repaints (paintPop runs on every open).
let formSymbol = null;
let formOp = "above";

function mode() { return !isLoggedIn() ? "none" : authMode() === "live" ? "live" : "local"; }

// Identity the loaded list belongs to. Tier is part of it so an in-session
// upgrade (free → pro) loads alerts; compared against loadedKey by alertsReady().
function authKey() { return `${mode()}:${tier()}:${currentUser()?.email || ""}`; }

// Honesty tag: instruments the live pipeline is not driving are simulated.
function simTag(sym) { return liveSymbols.has(sym) ? "" : " · SIM"; }

const localId = () => "L" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const parseId = (s) => (/^\d+$/.test(s) ? +s : s); // server ids numeric, local ids "L…" strings

/* ---------- store ---------- */

function reindex() {
  armed.clear();
  for (const a of alerts) {
    if (!a.active) continue;
    const list = armed.get(a.symbol);
    if (list) list.push(a);
    else armed.set(a.symbol, [a]);
  }
}

function sync() {
  reindex();
  paintBadge();
  popPaint?.();
  announceAlerts();
}

function saveLocal() {
  // NOTE: not per-user — demo accounts in one browser share this blob (demo scope).
  try { localStorage.setItem(KEY, JSON.stringify(alerts)); } catch { /* quota / private mode */ }
}

function loadAlerts() {
  const m = mode();
  ready = false;
  if (m === "none" || tier() !== "pro") { alerts = []; ready = true; sync(); return; }
  if (m === "local") {
    try { alerts = JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { alerts = []; }
    if (!Array.isArray(alerts)) alerts = [];
    ready = true;
    sync();
    return;
  }
  authedCall("/api/alerts")
    .then((data) => { alerts = data.alerts || []; })
    .catch(() => { alerts = []; })
    .then(() => { ready = true; sync(); }); // settles even on a failed fetch
}

/* ---------- crossing engine (module scope — registered exactly ONCE) ---------- */

window.addEventListener("gf:tick", (ev) => {
  const list = armed.get(ev.detail.symbol);
  if (!list || !list.length) return;                 // O(1) exit for ~100% of micro-ticks
  const c = bySymbol(ev.detail.symbol);              // linear find only when alerts exist
  for (const a of [...list]) {                       // copy — fireAlert mutates the index
    if (a.op === "above" ? c.last >= a.threshold : c.last <= a.threshold) fireAlert(a, c);
  }
});

function fireAlert(a, c) {
  a.active = false;
  a.triggeredAt = new Date().toISOString();
  reindex();
  if (mode() === "live") {
    // Best-effort persistence — on failure the alert re-arms after reload (demo scope).
    authedCall(`/api/alerts/${a.id}`, { method: "PATCH", body: { action: "trigger" } }).catch(() => {});
  } else {
    saveLocal();
  }
  paintBadge();
  popPaint?.();
  toast(a, c);
  announceAlerts();
}

// Pages with alert surfaces (contract panel) listen for this to repaint.
function announceAlerts() {
  window.dispatchEvent(new CustomEvent("gf:alert"));
}

/* ---------- toasts ---------- */

function toast(a, c) {
  const stack = document.getElementById("toasts");
  if (!stack) return;
  while (stack.children.length >= TOAST_MAX) stack.firstElementChild.remove();
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.innerHTML = `${arrowSvg(a.op === "above" ? "up" : "down")}<div><b>${esc(a.symbol)}</b>${simTag(a.symbol)} ${formatPrice(c, c.last)} — crossed ${esc(a.op)} ${formatPrice(c, a.threshold)}</div>`;
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    el.classList.add("out");
    setTimeout(() => el.remove(), 200);              // timers, never animationend (reduced motion)
  };
  el.addEventListener("click", dismiss);
  setTimeout(dismiss, 6000);
  stack.appendChild(el);
}

/* ---------- exported API (bell form + contract page) ---------- */

export function alertsFor(symbol) { return alerts.filter((a) => a.symbol === symbol); }

export function triggeredCount() { return alerts.reduce((n, a) => n + (a.active ? 0 : 1), 0); }

// Alerts on file, armed AND already triggered — the onboarding checklist's
// step-3 signal (a fired alert still means the user has set one). Free tier
// always reads 0: loadAlerts() keeps the list empty below Pro.
export function alertCount() { return alerts.length; }

// Does alertCount() describe the CURRENT account? False in the window between an
// auth change and this module's reload — main.js re-renders the page on gf:auth
// before initAlerts' handler runs, so the list still holds the previous user's
// rows. Anything that PERSISTS a decision from the count must check this.
export function alertsReady() { return ready && loadedKey === authKey(); }

export async function createAlert({ symbol, op, threshold }) {
  if (tier() !== "pro") throw new Error("Price alerts are a Pro feature.");
  if (op !== "above" && op !== "below") throw new Error("Pick above or below.");
  const c = bySymbol(symbol);
  if (!c) throw new Error("Unknown symbol.");
  const t = Number(threshold);
  if (!Number.isFinite(t)) throw new Error("Enter a valid price level.");
  // Insta-fire guard: an alert whose condition already holds would ping immediately.
  if (op === "above" ? t <= c.last : t >= c.last) {
    throw new Error(`Level must be ${op} the current ${formatPrice(c, c.last)}.`);
  }
  if (alerts.length >= MAX_ALERTS) throw new Error(`Alert limit reached (${MAX_ALERTS}).`);
  let row;
  if (mode() === "live") {
    row = await authedCall("/api/alerts", { method: "POST", body: { symbol: c.symbol, op, threshold: t } }).catch((e) => {
      // Stale-client path: the server's verdict gets the same copy as the local pre-checks above.
      if (e.status === 409) throw new Error(`Alert limit reached (${MAX_ALERTS}).`);
      if (e.status === 403) throw new Error("Price alerts are a Pro feature.");
      throw e;
    });
  } else {
    row = { id: localId(), symbol: c.symbol, op, threshold: t, active: true, createdAt: new Date().toISOString(), triggeredAt: null };
  }
  alerts.push(row);
  if (mode() !== "live") saveLocal();
  sync();
  track("alert_create", { symbol: c.symbol });
  return row;
}

export async function removeAlert(id) {
  const i = alerts.findIndex((a) => a.id === id);
  if (i === -1) return;
  if (mode() === "live") await authedCall(`/api/alerts/${id}`, { method: "DELETE" });
  alerts.splice(i, 1);
  if (mode() !== "live") saveLocal();
  sync();
}

export async function rearmAlert(id) {
  const a = alerts.find((x) => x.id === id);
  if (!a || a.active) return;
  const c = bySymbol(a.symbol);
  // Re-arm insta-fire guard: still past the level → it would trigger on the next tick.
  if (a.op === "above" ? c.last >= a.threshold : c.last <= a.threshold) {
    throw new Error(`Still ${a.op} ${formatPrice(c, a.threshold)} — set a new level instead.`);
  }
  if (mode() === "live") await authedCall(`/api/alerts/${a.id}`, { method: "PATCH", body: { action: "rearm" } });
  a.active = true;
  a.triggeredAt = null;
  if (mode() !== "live") saveLocal();
  sync();
}

/* ---------- bell UI (built ONCE — dropdown() hangs document-level listeners) ---------- */

// House icon style — matches the inline brand-mark SVG in index.html.
const BELL_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`;

export function initAlerts() {
  bellHost = document.getElementById("bellwrap");
  if (!bellHost) return;
  bellHost.innerHTML = `
    <button type="button" class="bell-btn" id="bell-btn" aria-haspopup="menu" aria-expanded="false" aria-label="Price alerts">
      ${BELL_SVG}<span class="bell-badge" id="bell-badge" hidden></span>
    </button>
    <div class="menu-pop alerts-pop" id="alerts-pop" role="menu" aria-label="Price alerts" hidden></div>`;
  bellBtn = bellHost.querySelector("#bell-btn");
  bellPop = bellHost.querySelector("#alerts-pop");
  bellBadge = bellHost.querySelector("#bell-badge");
  popPaint = () => { if (!bellPop.hidden) paintPop(); };
  const dd = dropdown(bellBtn, bellPop, { onOpen: () => paintPop(), closeOnSelect: false });
  popClose = dd.close;
  bellPop.addEventListener("click", onPopClick);
  bellPop.addEventListener("submit", onCreateSubmit);
  bellPop.addEventListener("change", onFormChange);
  bellPop.addEventListener("input", onFormInput);
  window.addEventListener("gf:auth", syncAuth); // safe: boot singleton — initAlerts runs once from main.js (B1 review)
  syncAuth(); // initial paint from CURRENT state — bootAuth() doesn't announce offline restores
}

function syncAuth() {
  if (!bellHost) return;
  bellHost.hidden = mode() === "none";
  const key = authKey();
  if (key !== loadedKey) {
    loadedKey = key;
    loadAlerts();
  }
}

function paintBadge() {
  if (!bellBadge) return;
  const n = triggeredCount();
  bellBadge.textContent = n;
  bellBadge.hidden = !n;
  bellBtn.setAttribute("aria-label", "Price alerts" + (n ? `, ${n} triggered` : ""));
}

/* ---------- dropdown body ---------- */

function formHtml() {
  const sel = formSymbol && bySymbol(formSymbol) ? formSymbol : contracts[0].symbol;
  const c = bySymbol(sel);
  return `
    <form class="alert-form" id="alert-create">
      <select name="symbol" aria-label="Contract">${contracts.map((k) => `<option value="${esc(k.symbol)}"${k.symbol === sel ? " selected" : ""}>${esc(k.symbol)} — ${esc(k.name)}${simTag(k.symbol)}</option>`).join("")}</select>
      <div class="al-line">
        <div class="seg" role="group" aria-label="Direction">
          <button type="button" data-op="above" aria-pressed="${formOp === "above"}">Above</button>
          <button type="button" data-op="below" aria-pressed="${formOp === "below"}">Below</button>
        </div>
        <input type="number" name="threshold" step="${esc(c.tick)}" value="${esc(c.last)}" required aria-label="Price level" />
      </div>
      <div class="al-line"><span class="al-hint"></span><button type="submit" class="btn-gold al-arm">Arm</button></div>
      <p class="al-err" hidden></p>
    </form>`;
}

function rowHtml(a) {
  const c = bySymbol(a.symbol);
  if (!a.active) {
    return `
    <div class="alert-row triggered">
      ${arrowSvg(a.op === "above" ? "up" : "down")}
      <span class="a-sym">${esc(a.symbol)}${simTag(a.symbol)}</span>
      <span>crossed ${esc(a.op)} ${formatPrice(c, a.threshold)}</span>
      <button type="button" data-rearm="${esc(a.id)}" aria-label="Re-arm ${esc(a.symbol)} alert">↺</button>
      <button type="button" data-del="${esc(a.id)}" aria-label="Dismiss ${esc(a.symbol)} alert">×</button>
    </div>`;
  }
  return `
    <div class="alert-row">
      <span class="a-sym">${esc(a.symbol)}${simTag(a.symbol)}</span>
      <span>${esc(a.op)} ${formatPrice(c, a.threshold)}</span>
      <span class="a-now">${formatPrice(c, c.last)}</span>
      <button type="button" data-del="${esc(a.id)}" aria-label="Delete ${esc(a.symbol)} alert">×</button>
    </div>`;
}

function paintPop() {
  if (!bellPop) return;
  if (tier() !== "pro") {
    bellPop.innerHTML = `
      <div class="alerts-nudge">
        <span class="microlabel">Sheaf <span class="pro-chip">PRO</span></span>
        <p>Per-contract price alerts — above/below triggers with instant in-app pings — are part of the Pro desk.</p>
        <a class="btn-gold" href="#/upgrade" data-nav>Start free trial</a>
      </div>`;
    return;
  }
  const triggered = alerts.filter((a) => !a.active);
  const armedRows = alerts.filter((a) => a.active);
  let body = formHtml();
  if (!alerts.length) {
    body += `<div class="alerts-empty">No alerts yet — pick a contract and set a level, or use the form above.</div>`;
  } else {
    if (triggered.length) body += `<div class="alerts-label">Triggered</div>` + triggered.map(rowHtml).join("");
    if (armedRows.length) body += `<div class="alerts-label">Armed</div>` + armedRows.map(rowHtml).join("");
  }
  bellPop.innerHTML = body;
  const form = bellPop.querySelector("#alert-create");
  if (form) paintHint(form);
}

function paintHint(form) {
  const c = bySymbol(form.symbol.value);
  const v = parseFloat(form.threshold.value);
  const hint = form.querySelector(".al-hint");
  if (hint) hint.textContent = Number.isFinite(v) ? `= ${formatPrice(c, v)} ${c.unit}`.trim() : "";
}

/* ---------- dropdown events (delegated — the body repaints often) ---------- */

function onFormChange(ev) {
  const form = ev.target.closest("#alert-create");
  if (!form || ev.target.name !== "symbol") return;
  formSymbol = form.symbol.value;
  const c = bySymbol(formSymbol);
  form.threshold.step = c.tick;
  form.threshold.value = c.last;
  paintHint(form);
}

function onFormInput(ev) {
  const form = ev.target.closest("#alert-create");
  if (!form || ev.target.name !== "threshold") return;
  paintHint(form);
}

function onCreateSubmit(ev) {
  const form = ev.target.closest("#alert-create");
  if (!form) return;
  ev.preventDefault();
  const err = form.querySelector(".al-err");
  err.hidden = true;
  formSymbol = form.symbol.value;
  createAlert({ symbol: form.symbol.value, op: formOp, threshold: form.threshold.value })
    .catch((e) => {
      err.textContent = e.message || "Could not create the alert.";
      err.hidden = false;
    });
}

function onPopClick(ev) {
  const opBtn = ev.target.closest("[data-op]");
  if (opBtn && opBtn.closest("#alert-create")) {
    formOp = opBtn.dataset.op;
    opBtn.closest(".seg").querySelectorAll("[data-op]").forEach((b) => b.setAttribute("aria-pressed", String(b === opBtn)));
    return;
  }
  const del = ev.target.closest("[data-del]");
  if (del) {
    removeAlert(parseId(del.dataset.del)).catch(() => rowErr(del, "Delete failed — try again."));
    return;
  }
  const re = ev.target.closest("[data-rearm]");
  if (re) {
    rearmAlert(parseId(re.dataset.rearm)).catch((e) => rowErr(re, e.message || "Re-arm failed."));
    return;
  }
  if (ev.target.closest("a, [data-nav]")) popClose?.(); // navigation closes the pop
}

function rowErr(btn, msg) {
  const row = btn.closest(".alert-row");
  if (!row) return;
  row.querySelector(".al-rowerr")?.remove();
  const s = document.createElement("span");
  s.className = "al-rowerr";
  s.textContent = msg;
  row.appendChild(s);
  setTimeout(() => s.remove(), 2600);
}
