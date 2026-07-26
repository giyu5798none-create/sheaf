// Watchlist store — starred symbols, ANY tier (watchlists are the free-tier
// sync feature; price alerts stay the Pro differentiator).
//
// Modes (mirrors alerts.js): "none" (logged out — UIs don't render stars),
// "live" (backend session — REST via authedCall), "local" (offline demo /
// file:// — localStorage, zero fetches). Every change dispatches window
// "gf:watchlist"; board star cells, the screener, the contract hero star and
// the My Space widget repaint on it.
//
// Live writes are optimistic: the Set flips (and announces) immediately, the
// API call follows, and a failure reverts the flip AND says so via a notice
// toast — cap hits (409 / local pre-check) and failed writes are never silent
// (each request only touches its own symbol, so overlapping toggles can't
// clobber each other). Star uses
// POST, not PUT — main.py's CORS allow-list has no PUT (see backend
// watchlists.py docstring); the server accepts both.
//
// Phase 5A adds a SECOND, parallel store: the org shared "desk list"
// (orgStarred), loaded from /api/orgs/watchlist for live org members and empty
// everywhere else (demo/local/logged-out/non-member → zero fetches). It is
// never unioned with the personal set — its own symbol namespace, the same
// optimistic mechanics, and one gf:watchlist event covers both stores.
// Named single-line imports/exports only — the share bundler requires it.

import { isLoggedIn, authMode, currentUser, authedCall, org } from "./auth.js";
import { notice } from "./notice.js";
import { migrateKey } from "./storage.js";
import { track } from "./telemetry.js";

const KEY = migrateKey(localStorage, "watchlist");
// Mirrors the server cap (personal AND org) — sits ABOVE the 52-contract
// universe so "star everything" stays legal; hitting it is reported, not silent.
const MAX_WATCHLIST = 60;

let starred = new Set();     // personal symbols, insertion order = star order
let orgStarred = new Set();  // SEPARATE org desk-list store — never unioned with the personal set
let loadedKey = null;        // `${mode}:${email}:${orgId}` — dedupes double loads; the org id makes join/leave reload both stores
// Has the PERSONAL list settled this session? Callers that reason about an empty
// watchlist (onboarding's first-run test) must not mistake "still loading" for
// "no stars": the dashboard paints before /api/watchlist resolves, and the first
// gf:watchlist of a live boot is usually the org store announcing synchronously.
let ready = false;

function mode() { return !isLoggedIn() ? "none" : authMode() === "live" ? "live" : "local"; }

// Identity the loaded stores belong to. Compared against loadedKey so readiness
// can't be claimed for an account whose reload hasn't started yet.
function authKey() { return `${mode()}:${currentUser()?.email || ""}:${org()?.id || ""}`; }

function announce() {
  window.dispatchEvent(new CustomEvent("gf:watchlist"));
}

function saveLocal() {
  // NOTE: not per-user — demo accounts in one browser share this blob (demo scope).
  try { localStorage.setItem(KEY, JSON.stringify([...starred])); } catch { /* quota / private mode */ }
}

function loadWatchlist() {
  const m = mode();
  ready = false;
  if (m === "none") { starred = new Set(); ready = true; announce(); return; }
  if (m === "local") {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { list = []; }
    starred = new Set(Array.isArray(list) ? list.filter((s) => typeof s === "string") : []);
    ready = true;
    announce();
    return;
  }
  authedCall("/api/watchlist")
    .then((data) => { starred = new Set(Array.isArray(data.symbols) ? data.symbols : []); })
    .catch(() => { starred = new Set(); })
    .then(() => { ready = true; announce(); }); // settles even on a failed fetch — the announce is the wake-up
}

// Org shared watchlist ("desk list") — the store PARALLEL to the personal one.
// Live members only: demo/local, logged-out, and users with no org all resolve
// to an empty set with zero fetches (the org store simply doesn't exist off a
// live membership). GET returns {symbols,items}; we keep the symbol list.
function loadOrgWatchlist() {
  if (mode() !== "live" || !org()) { orgStarred = new Set(); announce(); return; }
  authedCall("/api/orgs/watchlist")
    .then((data) => { orgStarred = new Set(Array.isArray(data.symbols) ? data.symbols : []); })
    .catch(() => { orgStarred = new Set(); })
    .then(announce);
}

/* ---------- exported API ---------- */

export function isStarred(sym) { return starred.has(sym); }

export function starredSymbols() { return [...starred]; }

// True once the personal list has loaded (or failed) FOR THE CURRENT ACCOUNT —
// i.e. once an empty starredSymbols() means "no stars", not "not yet". The key
// comparison matters on the login transition: main.js's gf:auth handler renders
// the new page BEFORE this module's handler starts the reload, so a bare "a load
// finished once" flag would still read true while `starred` holds the last
// account's (or the logged-out) contents.
export function watchlistReady() { return ready && loadedKey === authKey(); }

// Optimistic toggle. Resolves to the (intended) new starred state; on live
// API failure the flip is reverted and the promise resolves to the old state.
export function toggleStar(sym) {
  if (mode() === "none") return Promise.resolve(false); // UIs hide stars logged out — quiet no-op
  const on = !starred.has(sym);
  if (on && starred.size >= MAX_WATCHLIST) {
    notice(`Watchlist is full — ${MAX_WATCHLIST} symbols max.`);
    return Promise.resolve(false);
  }
  if (on) starred.add(sym); else starred.delete(sym);
  announce();
  if (mode() === "live") {
    // POST (not PUT) on star — CORS; see header comment.
    return authedCall(`/api/watchlist/${sym}`, { method: on ? "POST" : "DELETE" })
      .then(() => {
        if (on) track("star_add", { symbol: sym, scope: "personal" }); // adds only, once confirmed
        return on;
      })
      .catch((e) => {
        if (on) starred.delete(sym); else starred.add(sym); // revert the optimistic flip
        announce();
        notice(e.status === 409
          ? `Watchlist is full — ${MAX_WATCHLIST} symbols max.`
          : "Couldn't update your watchlist — try again.");
        return !on;
      });
  }
  saveLocal();
  return Promise.resolve(on);
}

/* ---------- org shared watchlist API (parallel store) ---------- */

export function isOrgStarred(sym) { return orgStarred.has(sym); }

export function orgStarredSymbols() { return [...orgStarred]; }

// Optimistic org-list toggle. No-op resolve(false) off a live membership (the
// contract hero hides the chip there anyway). POST to add / DELETE to remove;
// a live API failure reverts the flip and re-announces, exactly like toggleStar.
export function toggleOrgStar(sym) {
  if (mode() !== "live" || !org()) return Promise.resolve(false); // no org store to touch — quiet no-op
  const on = !orgStarred.has(sym);
  if (on && orgStarred.size >= MAX_WATCHLIST) {
    notice(`Desk list is full — ${MAX_WATCHLIST} symbols max.`);
    return Promise.resolve(false);
  }
  if (on) orgStarred.add(sym); else orgStarred.delete(sym);
  announce();
  return authedCall(`/api/orgs/watchlist/${sym}`, { method: on ? "POST" : "DELETE" })
    .then(() => {
      if (on) track("star_add", { symbol: sym, scope: "org" });
      return on;
    })
    .catch((e) => {
      if (on) orgStarred.delete(sym); else orgStarred.add(sym); // revert the optimistic flip
      announce();
      notice(e.status === 409
        ? `Desk list is full — ${MAX_WATCHLIST} symbols max.`
        : "Couldn't update the desk list — try again.");
      return !on;
    });
}

/* ---------- boot ---------- */

function syncAuth() {
  // The org id is part of the key: creating/joining/leaving an org flips it and
  // reloads BOTH stores (personal is org-independent, but a single load gate is
  // simplest and correct — the org load no-ops when there's no membership).
  const key = authKey();
  if (key !== loadedKey) {
    loadedKey = key;
    loadWatchlist();
    loadOrgWatchlist();
  }
}

export function initWatchlist() {
  window.addEventListener("gf:auth", syncAuth); // safe: boot singleton — initWatchlist runs once from main.js (B1 review)
  syncAuth(); // initial load from CURRENT state — bootAuth() doesn't announce offline restores
}
