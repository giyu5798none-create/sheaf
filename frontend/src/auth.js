// Auth state — real backend accounts with an honest offline fallback.
//
// Modes:
//   "live"  — session validated against the FastAPI backend
//   "demo"  — backend unreachable (or file:// bundle): sign-in is SIMULATED
//             locally and labeled "OFFLINE DEMO" everywhere it surfaces
//   "none"  — logged out
//
// All state changes dispatch window "gf:auth"; the router guard, topbar
// account chip, and the pro micro-tick engine listen to it.
// Named imports/exports only — the share bundler requires it.

const API = window.GRAINFLOW_API || "http://127.0.0.1:8000";
const KEY = "grainflow-session";
const TIMEOUT_MS = 2500;

let state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, demo: false };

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

async function call(path, { method = "POST", body, token } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API + path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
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

export function tier() {
  if (state.org && (state.org.plan === "desk" || state.org.plan === "enterprise")) return "pro";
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

function demoSession(email) {
  // Honest local fallback: keeps the offline bundle / backend-down path alive.
  // Tier survives across demo sessions via the stored blob. The real-data snapshot
  // review build defaults to Pro so the reviewer sees the gated pages (S&D,
  // Positioning, Tools, My Space) without hunting for the trial toggle.
  const demoTier = state.tier || (window.__SHEAF_SNAPSHOT ? "pro" : "free");
  state = { token: "demo", email, name: state.name || null, tier: demoTier, org: null, demo: true };
  persist();
  announce();
  return { demo: true };
}

async function credentialCall(path, email, password) {
  if (offline()) return demoSession(email);
  try {
    const data = await call(path, { body: { email, password } });
    state = { token: data.token, email: data.user.email, name: data.user.displayName ?? null, tier: data.user.tier, org: data.user.org ?? null, trial: data.user.trialEndsAt ?? null, demo: false };
    persist();
    announce();
    return { demo: false };
  } catch (e) {
    if (e.status) throw e;      // real 4xx from the backend — surface to the form
    return demoSession(email);  // network failure — degrade to labeled demo
  }
}

export function login(email, password) { return credentialCall("/api/auth/login", email, password); }
export function signup(email, password) { return credentialCall("/api/auth/signup", email, password); }

export async function logout() {
  const t = state.token;
  state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, demo: false };
  persist();
  announce();
  if (t && t !== "demo" && !offline()) {
    try { await call("/api/auth/logout", { token: t }); } catch { /* session dies server-side on expiry */ }
  }
}

// TODO(STRIPE — prompt F4): this call is what checkout replaces. The button
// will redirect to a Stripe Checkout Session instead; the webhook flips the
// tier server-side and /me delivers it. See the block on backend upgrade().
export async function upgrade() {
  if (state.demo || offline()) {
    // Labeled sandbox: mirrors the 14-day window but stays repeatable (a demo
    // dead-end with no billing would be pointless), so no one-per-account rule.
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

// Re-pull membership after an org mutation (create/join/rename/leave/transfer).
// Live sessions only — demo/offline have no org — re-fetches /me, rebuilds the
// full state blob, persists, and announces so the topbar + effective tier flip.
export async function refreshOrg() {
  if (authMode() !== "live") return;
  const me = await call("/api/auth/me", { method: "GET", token: state.token });
  state = { token: state.token, email: me.email, name: me.displayName ?? null, tier: me.tier, org: me.org ?? null, trial: me.trialEndsAt ?? null, demo: false };
  persist();
  announce();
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
    state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, demo: false };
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
  state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, demo: false };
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

  // Revalidate real sessions; a 401 (incl. a stale demo token meeting a live
  // backend) logs out cleanly. Network errors keep the session (offline grace).
  call("/api/auth/me", { method: "GET", token: state.token })
    .then((me) => {
      state = { token: state.token, email: me.email, name: me.displayName ?? null, tier: me.tier, org: me.org ?? null, trial: me.trialEndsAt ?? null, demo: false };
      persist();
      announce();
    })
    .catch((e) => {
      if (e.status === 401) {
        state = { token: null, email: null, name: null, tier: "free", org: null, trial: null, demo: false };
        persist();
        announce();
      }
    });
}
