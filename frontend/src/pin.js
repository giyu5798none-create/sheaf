// The pinned grain (F3) — which single root a free account reads in full depth.
//
// Free tier = the Grain Radar for ONE grain, all five factors, plus band-only
// postures for the other seven. This module owns which one. The SERVER decides
// what it will hand over (backend/app/api/routes.py reads the same pref before
// answering COT/S&D/curve); this is the client's copy of that answer, so the UI
// can render the locked/full split WITHOUT waiting for a 403 to tell it.
//
// That last point is load-bearing: snapshot builds serve every baked path
// regardless of tier, so error-driven gating would render the review bundle as
// if everything were unlocked. Rendering reads tier() + pinnedRoot(); a 403 is
// only the backstop.
//
// DEPENDENCY DIRECTION: pin.js → {auth.js, radar.js}, never back. radar.js
// listens for `gf:pin` on window rather than importing this module — a cycle
// would break the share bundler, whose __require destructures at require time
// (build_share.py) and would hand out undefined bindings.

import { authMode, authedCall, currentUser } from "./auth.js";
import { RADAR_ROOTS } from "./radar.js";

const LKEY = "sheaf-radar-pin"; // new key — no legacy grainflow-* blob to migrate (E3)
const PREF = "radar.pin";       // server KV key (prefs.py accepts ^[a-z0-9_.-]{1,64}$)
const DEFAULT_ROOT = "ZC";      // corn — the same default the backend falls back to

// Live = a real account on a real origin. Demo / file:// / snapshot sessions keep
// the pin in localStorage and never touch the network (onboarding.js idiom).
const isLive = () => authMode() === "live" && location.protocol !== "file:";
const who = () => currentUser()?.email || "";

let pulledFor = null; // account whose server pref we already fetched this session

/* ---------- state ---------- */

function valid(root) {
  return typeof root === "string" && RADAR_ROOTS.includes(root) ? root : null;
}

// One browser, several accounts: a pin is scoped to the email that set it, so a
// shared machine never renders user A's grain as user B's (the F1 lesson).
function readLocal() {
  try {
    const raw = JSON.parse(localStorage.getItem(LKEY) || "null");
    return raw && raw.who === who() ? valid(raw.root) : null;
  } catch {
    return null; // private mode / corrupt blob
  }
}

function writeLocal(root) {
  try { localStorage.setItem(LKEY, JSON.stringify({ root, who: who() })); } catch { /* quota / private mode */ }
}

/**
 * The grain this account reads in full depth. Always one of RADAR_ROOTS —
 * anything unreadable, foreign or stale resolves to the default, which is also
 * what the server assumes for an account that has never pinned.
 */
export function pinnedRoot() {
  return readLocal() || DEFAULT_ROOT;
}

/**
 * Move the pin. Resolves once the change is durable, rejects if the server
 * refused it — the caller (the confirm strip on the Radar) shows a pending
 * state until then.
 *
 * SERVER FIRST, deliberately: entitlement lives on the backend, so writing
 * locally on optimism would paint the new grain's full five-factor layout while
 * every factor fetch still 403s against the old pin — a split brain that reads
 * as five "Pro feature" rows inside a panel promising full depth. Demo and
 * file:// sessions have no server to disagree with and apply at once.
 */
export async function setPinnedRoot(root) {
  const next = valid(root);
  if (!next) throw new Error(`unknown root ${root}`);
  if (isLive()) await authedCall(`/api/prefs/${PREF}`, { method: "PUT", body: { value: { root: next } } });
  apply(next);
  return next;
}

// Local write + broadcast. `gf:pin` carries no detail (house style): listeners
// re-read pinnedRoot(). radar.js clears its cache on it — the old root's cached
// 200s and the new root's cached GATED sentinels are both stale now.
function apply(root) {
  if (root === pinnedRoot() && readLocal()) return;
  writeLocal(root);
  window.dispatchEvent(new CustomEvent("gf:pin"));
}

/* ---------- sync ---------- */

// The server's pin wins on sign-in: it is what the API will actually enforce,
// and it follows the account across devices. NEVER pushed back — a default
// resolved before the pull lands must not overwrite a real pin (the F1 race:
// main.js re-navigates on gf:auth before every store has loaded).
function pull() {
  const me = who();
  authedCall(`/api/prefs/${PREF}`)
    .then((row) => valid(row && row.value && row.value.root))
    .catch(() => null) // 404 = never pinned; anything else = local-only session
    .then((server) => {
      if (!server || who() !== me) return; // account switched while the request was out
      apply(server);
    });
}

window.addEventListener("gf:auth", () => {
  const me = who();
  if (!isLive() || !me) { pulledFor = null; return; }
  if (pulledFor === me) return;
  pulledFor = me;
  pull();
});

// Another tab moved the pin (or signed out): re-broadcast so this tab's Radar
// repaints and drops its now-wrong cached reads. Without it tab B keeps showing
// the old grain unlocked until its next sign-in.
window.addEventListener("storage", (e) => {
  if (e.key === LKEY) window.dispatchEvent(new CustomEvent("gf:pin"));
});
