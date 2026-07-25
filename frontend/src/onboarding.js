// First-run activation checklist (F1) — the "Set up your desk" card.
//
// A fresh account used to land on the dashboard with an empty watchlist panel
// and no guidance, so activation (star a contract, open the Radar, set an alert)
// was left to chance. This module owns the whole card: state machine, storage,
// markup and listeners. The dashboard supplies one empty <div> and one call; the
// radar page marks step 2; nothing else in the app knows the checklist exists.
//
// The markup lives HERE deliberately: tools/check_frontend.py can only prove a
// template inert within one file, so composing the card in dashboard.js would
// have cost a blanket suppression. Named single-line imports/exports — the share
// bundler requires it.
//
// STATE = four monotonic booleans {active, radarVisited, celebrated, dismissed}.
// Step COMPLETION is never stored: stars and alerts are re-read live on every
// paint, so the card can't disagree with the desk it describes. `active` exists
// because "0 starred symbols" is a FIRST-RUN test, not a render condition — once
// the card is up it stays up, otherwise step 1 could never be seen ticking.

import { isLoggedIn, tier, authMode, authedCall, currentUser } from "./auth.js";
import { starredSymbols, watchlistReady } from "./watchlist.js";
import { alertCount, alertsReady } from "./alerts.js";
import { openUpgradeDialog, proBadge } from "./paywall.js";
import { esc } from "./format.js";

const LKEY = "sheaf-onboarding-v1"; // new key — no legacy grainflow-* blob to migrate (E3)
const PREF = "onboarding-v1";       // server KV key (prefs.py accepts ^[a-z0-9_.-]{1,64}$)
const DONE_MS = 4200;               // how long "Desk ready" sits before it retires itself

// Live = a real account on a real origin. Demo / file:// / snapshot sessions keep
// the whole checklist in localStorage and never touch the network (myspace.js idiom).
const isLive = () => authMode() === "live" && location.protocol !== "file:";
const who = () => currentUser()?.email || "";

let state = null;       // null = no checklist on record for this account
let stateFor = null;    // the account `state` belongs to
let pulledFor = null;   // account whose server pref we already fetched this session
let pulling = false;    // a pull is in flight — hold the first paint until it settles
let radarSeen = false;  // radar visited before the checklist existed (this session only)
let celebrating = false;
let view = null;        // { host, sig } of the dashboard mount currently on screen

/* ---------- state ---------- */

// One browser, several accounts: never let one user's flags reach another's card.
function syncUser() {
  const me = who();
  if (stateFor === me) return;
  stateFor = me;
  state = null;
  radarSeen = false;
  celebrating = false;
}

function sanitize(raw) {
  if (!raw || typeof raw !== "object" || raw.active !== true) return null;
  return {
    active: true,
    radarVisited: raw.radarVisited === true,
    celebrated: raw.celebrated === true,
    dismissed: raw.dismissed === true,
  };
}

function readLocal() {
  try {
    const raw = JSON.parse(localStorage.getItem(LKEY) || "null");
    return raw && raw.who === who() ? sanitize(raw) : null;
  } catch {
    return null; // private mode / corrupt blob
  }
}

// Every flag is monotonic false→true, so the union of two copies IS the truth —
// no last-write-wins to lose a dismissal to, across tabs or devices.
function orMerge(a, b) {
  if (!a || !b) return a || b;
  return {
    active: true,
    radarVisited: a.radarVisited || b.radarVisited,
    celebrated: a.celebrated || b.celebrated,
    dismissed: a.dismissed || b.dismissed,
  };
}

// Write-through on every flip: the blob is ~80 bytes and flips are rare, so this
// needs none of My Space's debouncing. A failed push is logged, not surfaced —
// the card keeps working locally and the next flip (or next session's pull-merge)
// retries it.
function writeLocal() {
  try { localStorage.setItem(LKEY, JSON.stringify({ ...state, who: who() })); } catch { /* quota / private mode */ }
}

function pushRemote() {
  if (!isLive()) return;
  authedCall(`/api/prefs/${PREF}`, { method: "PUT", body: { value: state } })
    .catch((e) => console.debug("onboarding: pref push failed — retried on the next change", e));
}

function save() {
  if (!state) return;
  writeLocal();
  pushRemote();
}

function pull() {
  authedCall(`/api/prefs/${PREF}`)
    .then((row) => sanitize(row && row.value))
    .catch(() => null) // 404 = nothing on record; anything else = local-only session
    .then((server) => {
      pulling = false;
      if (stateFor !== who()) return; // account switched while the request was out
      const merged = orMerge(state, server);
      state = merged;
      if (merged) {
        writeLocal(); // this device ends up holding the union, so an offline session agrees
        // Pushing it back is the retry for a flip that only reached localStorage
        // in an earlier session (offline, or a failed PUT).
        if (JSON.stringify(merged) !== JSON.stringify(server)) pushRemote();
      }
      repaint();
    });
}

/* ---------- render ---------- */

const CHECK_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
const CLOSE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;

function cardHtml(d1, d2, d3, target, gated) {
  const n = (d1 ? 1 : 0) + (d2 ? 1 : 0) + (d3 ? 1 : 0);
  return `
    <div class="onb-card onb-pop">
      <div class="onb-head">
        <span class="onb-title">Set up your desk</span>
        <span class="onb-count">${n} of 3</span>
        <button type="button" class="onb-x" data-onb="dismiss" aria-label="Dismiss the setup checklist">${CLOSE_SVG}</button>
      </div>
      <ul class="onb-steps">
        <li>
          <a class="onb-step${d1 ? " done" : ""}" href="#/markets">
            <span class="onb-check" aria-hidden="true">${CHECK_SVG}</span>
            <span class="onb-label">Star your first contract<span class="onb-sub">${d1 ? "on your watchlist" : "pick one from the board"}</span></span>
            <span class="onb-go" aria-hidden="true">${d1 ? "" : "board ↗"}</span>
          </a>
        </li>
        <li>
          <a class="onb-step${d2 ? " done" : ""}" href="#/radar">
            <span class="onb-check" aria-hidden="true">${CHECK_SVG}</span>
            <span class="onb-label">Open the Grain Radar<span class="onb-sub">${d2 ? "seen" : "every grain's posture in one read"}</span></span>
            <span class="onb-go" aria-hidden="true">${d2 ? "" : "radar ↗"}</span>
          </a>
        </li>
        <li>${gated ? `
          <button type="button" class="onb-step" data-onb="alerts">
            <span class="onb-check" aria-hidden="true">${CHECK_SVG}</span>
            <span class="onb-label">Set a price alert ${proBadge()}<span class="onb-sub">Pro · start free trial</span></span>
            <span class="onb-go" aria-hidden="true">see plan ↗</span>
          </button>` : `
          <a class="onb-step${d3 ? " done" : ""}" href="#/contract/${esc(target)}">
            <span class="onb-check" aria-hidden="true">${CHECK_SVG}</span>
            <span class="onb-label">Set a price alert<span class="onb-sub">${d3 ? "armed" : "get pinged when a level crosses"}</span></span>
            <span class="onb-go" aria-hidden="true">${d3 ? "" : "contract ↗"}</span>
          </a>`}
        </li>
      </ul>
    </div>`;
}

function doneHtml(reduced) {
  return `
    <div class="onb-done${reduced ? "" : " onb-pop"}" role="status">
      <span class="onb-done-mark" aria-hidden="true">${CHECK_SVG}</span>
      <span class="onb-done-body">
        <span class="onb-done-title">Desk ready</span>
        <span class="onb-done-sub">Watchlist, Radar and alerts are all live. This card retires itself.</span>
      </span>
    </div>`;
}

// Clearing to EXACTLY "" matters: the CSS releases the watchlist's own empty-state
// line via #dash-onboard:not(:empty), and :empty tolerates no whitespace.
function clear(host) { host.innerHTML = ""; }

function evaluate(host, sig) {
  if (celebrating) return; // the "Desk ready" frame owns the host for its dwell
  if (!state) {
    // First-run test — a question about the DESK, so it waits for the watchlist
    // to actually load. On a live boot the dashboard paints before /api/watchlist
    // resolves; activating there would hand the checklist to established users
    // whose stars simply hadn't arrived yet.
    if (pulling || !watchlistReady() || starredSymbols().length > 0) { clear(host); return; }
    state = { active: true, radarVisited: radarSeen, celebrated: false, dismissed: false };
    save();
  }
  if (state.dismissed || state.celebrated) { clear(host); return; }
  const gated = tier() !== "pro";
  const d1 = starredSymbols().length > 0;
  const d2 = state.radarVisited;
  const d3 = alertsReady() && alertCount() > 0;
  // Celebrating is irreversible, so it only fires on signals that are known to
  // describe THIS account — never on a store left over from the last one.
  if (d1 && d2 && d3 && watchlistReady()) { celebrate(host, sig); return; }
  host.innerHTML = cardHtml(d1, d2, d3, starredSymbols()[0] || "ZC", gated);
}

function celebrate(host, sig) {
  // Commit BEFORE the first celebratory frame: navigating away mid-dwell can cut
  // the moment short, but it can never replay it.
  state.celebrated = true;
  save();
  celebrating = true;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  host.innerHTML = doneHtml(reduced);
  const t = setTimeout(() => { celebrating = false; clear(host); }, DONE_MS); // timers, never animationend
  sig?.addEventListener("abort", () => { clearTimeout(t); celebrating = false; });
}

function repaint() {
  if (!view || view.sig?.aborted || !view.host.isConnected) return;
  evaluate(view.host, view.sig);
}

function onClick(ev) {
  const act = ev.target.closest("[data-onb]");
  if (!act || !view) return;
  if (act.dataset.onb === "alerts") { openUpgradeDialog("alerts"); return; }
  if (!state) return;
  state.dismissed = true;
  save();
  clear(view.host);
  document.getElementById("view")?.focus({ preventScroll: true }); // the × just vanished — keep focus in the page
}

/* ---------- exported API ---------- */

// Called by the dashboard on every render with the (empty) host div and the
// page's abort signal. Everything below the mount is event-driven from there.
export function mountOnboarding(host, sig) {
  if (!host || !isLoggedIn()) return;
  syncUser();
  state = orMerge(state, readLocal()); // pick up a flip made in another tab
  view = { host, sig };
  sig?.addEventListener("abort", () => { if (view && view.host === host) view = null; });
  host.addEventListener("click", onClick, { signal: sig });
  window.addEventListener("gf:watchlist", repaint, { signal: sig });
  window.addEventListener("gf:alert", repaint, { signal: sig });
  // Tier flips need no listener here: gf:auth already re-navigates (main.js), which
  // re-renders the dashboard and re-runs this mount with the new tier.
  const me = who();
  if (isLive() && pulledFor !== me) {
    pulledFor = me;
    pulling = true;
    pull(); // first paint waits — another device may already have dismissed this
  } else {
    repaint();
  }
}

// Step 2's signal, called from the radar page's render. A no-op unless a
// checklist is live: writing state here would create stored state for a user who
// has never seen the card, permanently defeating the first-run test.
export function markRadarVisited() {
  if (!isLoggedIn()) return;
  syncUser();
  state = orMerge(state, readLocal());
  if (!state) { radarSeen = true; return; } // remembered for this session, folded in at activation
  if (state.radarVisited || state.dismissed || state.celebrated) return;
  state.radarVisited = true;
  save();
}
