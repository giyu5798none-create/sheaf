// Auth state — real backend accounts with an honest offline fallback.
//
// Modes:
//   "live"  — session validated against the FastAPI backend
//   "demo"  — sign-in SIMULATED locally, labeled "OFFLINE DEMO" everywhere it
//             surfaces. Reachable ONLY in demo contexts (C5): the file://
//             share bundle (no backend exists) or an explicit ?demo=1 query
//             (preview the sandbox over http). On real http(s) origins a
//             network failure during sign-in surfaces as an error in the
//             auth modal — it never manufactures a demo session.
//   "none"  — logged out
//
// All state changes dispatch window "gf:auth"; the router guard, topbar
// account chip, and the pro micro-tick engine listen to it.
// Named imports/exports only — the share bundler requires it.

import { migrateKey } from "./storage.js";
import { API } from "./config.js";

const KEY = migrateKey(localStorage, "session");
const TIMEOUT_MS = 2500;

// `sub` mirrors the server's subscription block ({status, currentPeriodEnd,
// pro}) purely so the UI can SAY what the plan is. It never decides access —
// the server resolves that in _effective_tier and the tier fields carry the
// answer here (F4).
let state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };

function persist() {
  try {
    if (state.token) localStorage.setItem(KEY, JSON.stringify(state));
    else localStorage.removeItem(KEY);
  } catch { /* private mode */ }
}

function announce() {
  window.dispatchEvent(new CustomEvent("gf:auth"));
}

function offline() {
  return location.protocol === "file:";
}

// Demo contexts: the file:// share bundle and an explicit ?demo=1 opt-in
// (lives in location.search, so it survives hash navigation but not a link
// shared without it). Governs the sign-in fallback only — an existing live
// session is never demoted by the flag; everything else keys off state.demo.
export function demoContext() {
  return offline() || new URLSearchParams(location.search).get("demo") === "1";
}

// `timeout` overrides the 2.5s default for the rare call that legitimately
// takes longer: creating a Stripe Checkout session is a round trip THROUGH our
// backend TO Stripe, and aborting it early would strand the user on a dead
// button while a session was in fact created (F4).
async function call(path, { method = "POST", body, token, timeout = TIMEOUT_MS } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API + path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- reads ---------- */

export function isLoggedIn() { return !!state.token; }
export function org() { return state.org; }
export function baseTier() { return state.tier; }

// ---- trial state (A2) ----
// state.trial = trialEndsAt ISO string from the backend (null = no trial on
// record). Expiry is mirrored client-side so a stale session degrades to free
// on load without waiting for /me — the server re-derives it independently.
function trialLapsed() { return !!state.trial && new Date(state.trial).getTime() <= Date.now(); }
export function trialEndsAt() { return state.trial; }
// Whole days left on an active trial — null when none, ceil'd so the last 24h reads "1d".
export function trialDaysLeft() {
  if (!state.trial) return null;
  const ms = new Date(state.trial).getTime() - Date.now();
  return ms > 0 ? Math.ceil(ms / 86400000) : 0;
}
export function trialActive() { return state.tier === "pro" && !!state.trial && !trialLapsed(); }
// The one free trial is spent (expired, or canceled early) — drives the honest
// "trial used" UI states. False during an active trial and for pre-trial-era Pro.
export function trialUsed() { return !!state.trial && !trialActive(); }

// ---- subscription state (F4) ----
// The server's block: {status, currentPeriodEnd, pro} — null when the account
// has never checked out. For DISPLAY and for deciding whether to offer the
// billing portal; access itself is always the tier fields above, which the
// server already resolved. A demo/offline session never has one.
export function subscription() { return state.sub || null; }
// A paid plan is currently carrying this account (as opposed to a trial, an org
// seat, or nothing) — the signal for "show Manage billing, not Start trial".
// The period end is re-checked here, not just trusted from the last /me, so a
// session left open across the renewal boundary degrades on its own exactly
// like an expired trial does. The server re-derives it independently.
export function subscribed() {
  const s = state.sub;
  if (!s || !s.pro) return false;
  return !s.currentPeriodEnd || new Date(s.currentPeriodEnd).getTime() > Date.now();
}

export function tier() {
  if (state.org && (state.org.plan === "desk" || state.org.plan === "enterprise")) return "pro";
  // A live subscription outranks trial expiry, mirroring the server's
  // _effective_tier ordering — a customer who paid mid-trial must not be
  // downgraded here by the trial clock the moment it runs out.
  if (subscribed()) return "pro";
  if (state.tier === "pro" && trialLapsed()) return "free"; // expired trial ⇒ effective free
  return state.tier;
}
export function currentUser() { return state.token ? { email: state.email, name: state.name, tier: state.tier } : null; }
export function displayName() { return state.name; }
export function authMode() { return state.token ? (state.demo ? "demo" : "live") : "none"; }

// Authed fetch for feature modules (alerts) — same 2.5s-timeout JSON call,
// current session token attached; throws {status} on 4xx/5xx.
export function authedCall(path, { method = "GET", body } = {}) {
  return call(path, { method, body, token: state.token });
}

// Raw bearer for the shared data-fetch path (live.js getJSON): the COT/S&D/
// curve routes are Pro-gated server-side, so data fetches must carry the
// session. Live sessions only — the "demo" placeholder token must never be
// sent to a real backend (it would just 401).
export function authToken() {
  return state.token && !state.demo ? state.token : null;
}

/* ---------- writes ---------- */

// Sandbox tier for a demo sign-in, baked at BUILD time by build_share.py
// (--demo-tier). This is deliberately NOT inferred from the page's contents: a
// rule like "a snapshot is embedded, therefore Pro" is the wrong shape to keep in
// the auth module of a product that sells tiers, even where it is contained. And
// it is contained — a demo session holds the fake "demo" token, which authToken()
// never sends and bootAuth() drops on a real origin, so this only changes what a
// self-contained build shows its own reader, over data already baked into it.
// A real origin has no such global and stays free.
function demoDefaultTier() {
  return window.__SHEAF_DEMO_TIER === "pro" ? "pro" : "free";
}

function demoSession(email) {
  // Honest local sandbox: keeps the offline bundle / ?demo=1 preview alive. A demo
  // session already in memory keeps the tier it chose, so the sandbox's own
  // upgrade/cancel sticks; a fresh sign-in takes the build's default.
  const demoTier = state.demo ? state.tier : demoDefaultTier();
  state = { token: "demo", email, name: state.name || null, tier: demoTier, org: null, demo: true };
  persist();
  announce();
  return { demo: true };
}

async function credentialCall(path, email, password) {
  if (demoContext()) return demoSession(email);
  // Real origin: every failure propagates. 4xx carries .status for the form's
  // copy; a network failure / 2.5s timeout has none and the modal reads
  // "can't reach". Demo-degrading here would convert a failed credential
  // check into an apparent login — the C5 bug.
  const data = await call(path, { body: { email, password } });
  state = { token: data.token, email: data.user.email, name: data.user.displayName ?? null, tier: data.user.tier, org: data.user.org ?? null, trial: data.user.trialEndsAt ?? null, sub: data.user.subscription ?? null, demo: false };
  persist();
  announce();
  return { demo: false };
}

export function login(email, password) { return credentialCall("/api/auth/login", email, password); }
export function signup(email, password) { return credentialCall("/api/auth/signup", email, password); }

export async function logout() {
  const t = state.token;
  state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };
  persist();
  announce();
  if (t && t !== "demo" && !offline()) {
    try { await call("/api/auth/logout", { token: t }); } catch { /* session dies server-side on expiry */ }
  }
}

// Start the no-card 14-day Pro trial (A2), one per account — 409 once spent.
// F4's checkout landed beside this, not on top of it: paying is
// startCheckout() below, a full-page redirect with every priced state owned
// by #/upgrade, and the two coexist because they answer different questions
// ("let me try it" vs "I'll pay"). No webhook writes a tier anywhere — the
// server resolves access at read time and /me delivers it (see the block on
// backend upgrade()).
export async function upgrade() {
  if (state.demo || offline()) {
    // Labeled sandbox — demo sessions and the backend-less file:// bundle
    // only; a live http(s) session always takes the real endpoint below.
    // Mirrors the 14-day window but stays repeatable (a demo dead-end with
    // no billing would be pointless), so no one-per-account rule.
    state.tier = "pro";
    state.trial = new Date(Date.now() + 14 * 86400000).toISOString();
    persist();
    announce();
    return { tier: "pro", trialEndsAt: state.trial, demo: true };
  }
  const data = await call("/api/auth/upgrade", { token: state.token }); // 409 = trial spent / already pro
  state.tier = data.tier;
  state.trial = data.trialEndsAt ?? null;
  persist();
  announce();
  return data;
}

// Cancel Pro → back to 'free' (mirror of upgrade()). Live sessions keep
// state.trial — canceling does NOT refund the one-per-account trial (server
// keeps its columns too); the demo sandbox clears it to stay repeatable.
// Desk-org members keep effective Pro via the org.
export async function downgrade() {
  if (state.demo || offline()) {
    state.tier = "free";
    state.trial = null;
    persist();
    announce();
    return { tier: "free", demo: true };
  }
  const data = await call("/api/auth/downgrade", { token: state.token });
  state.tier = data.tier;
  persist();
  announce();
  return data;
}

// Re-pull the account from /me and rebuild the full state blob: membership,
// tier, trial and subscription. Live sessions only (demo/offline have neither
// an org nor billing). Persists and announces, so the sidebar, router guard and
// effective tier all follow. Used after an org mutation and, in F4, to poll for
// a webhook landing after checkout.
export async function refreshAccount() {
  if (authMode() !== "live") return;
  const me = await call("/api/auth/me", { method: "GET", token: state.token });
  state = { token: state.token, email: me.email, name: me.displayName ?? null, tier: me.tier, org: me.org ?? null, trial: me.trialEndsAt ?? null, sub: me.subscription ?? null, demo: false };
  persist();
  announce();
}

// The name the org flows have always called it by — same function.
export const refreshOrg = refreshAccount;

/* ---------- billing (F4) ---------- */

// Both return a Stripe-hosted URL for a FULL-PAGE redirect; neither ever sees
// card data. The 12s timeout replaces the 2.5s default because each is a round
// trip through our backend to Stripe — the default would abort a session that
// Stripe then goes on to create, stranding the user.
//
// Demo sessions are refused locally rather than sent: the "demo" token would
// 401 anyway, and a sandbox must not appear to start a real purchase.
function requireLiveBilling() {
  if (authMode() !== "live") {
    throw Object.assign(new Error("Billing isn't available in the offline demo."), { demo: true });
  }
}

export async function startCheckout(plan) {
  requireLiveBilling();
  const data = await call("/api/billing/checkout", { body: { plan }, token: state.token, timeout: 12000 });
  return data.url;
}

export async function billingPortal() {
  requireLiveBilling();
  const data = await call("/api/billing/portal", { token: state.token, timeout: 12000 });
  return data.url;
}

/* ---------- account management ---------- */

function requireLive() {
  // Honest backstop — the account page disables these controls in demo mode.
  if (state.demo || offline()) throw Object.assign(new Error("offline demo"), { demo: true });
}

export async function updateProfile(name) {
  requireLive();
  const data = await call("/api/auth/profile", { method: "PATCH", token: state.token, body: { display_name: name } });
  state.name = data.displayName;
  persist();
  announce(); // gf:auth re-announce → topbar repaints initials
  return data;
}

export function changePassword(current, next) {
  requireLive();
  return call("/api/auth/password", {
    method: "PATCH", token: state.token,
    body: { current_password: current, new_password: next },
  });
}

export function listSessions() {
  requireLive();
  return call("/api/auth/sessions", { method: "GET", token: state.token });
}

export async function revokeSession(sid) {
  requireLive();
  const r = await call(`/api/auth/sessions/${sid}`, { method: "DELETE", token: state.token });
  if (r.current) { // revoking your own session = logout
    state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };
    persist();
    announce();
  }
  return r;
}

export function revokeOtherSessions() {
  requireLive();
  return call("/api/auth/sessions", { method: "DELETE", token: state.token });
}

export async function deleteAccount(password) {
  requireLive();
  await call("/api/auth/account", { method: "DELETE", token: state.token, body: { password } });
  state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };
  persist();
  announce(); // guard then routes to #/home
}

/* ---------- boot ---------- */

export function bootAuth() {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "null");
    if (stored && stored.token) state = { tier: "free", name: null, org: null, trial: null, demo: false, ...stored };
  } catch { /* corrupted blob — stay logged out */ }

  if (!state.token || offline()) return;

  // A stored demo session only exists in demo contexts. Under ?demo=1 it
  // persists as-is (nothing to validate); on a real origin it isn't a
  // session at all — drop it locally rather than 401-ing a known-fake
  // token against the backend.
  if (state.demo) {
    if (demoContext()) return;
    state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };
    persist();
    announce();
    return;
  }

  // Revalidate real sessions; a 401 logs out cleanly. Network errors keep
  // the session — feed-loss grace; live.js banners the outage (C5 keeps this).
  call("/api/auth/me", { method: "GET", token: state.token })
    .then((me) => {
      state = { token: state.token, email: me.email, name: me.displayName ?? null, tier: me.tier, org: me.org ?? null, trial: me.trialEndsAt ?? null, sub: me.subscription ?? null, demo: false };
      persist();
      announce();
    })
    .catch((e) => {
      if (e.status === 401) {
        state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, sub: null, demo: false };
        persist();
        announce();
      }
    });
}
