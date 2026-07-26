// telemetry.js — first-party usage events (F5). track() queues, flush() ships
// a batch to POST /api/telemetry. Everything here is best-effort by design:
// a failed send is dropped, never retried and never surfaced, because a
// telemetry fault must not become a user-visible one.
//
// Transport is fetch({keepalive:true}), NOT navigator.sendBeacon. sendBeacon
// cannot set an Authorization header, so every event would arrive anonymous —
// and a beacon carrying an application/json Blob is a preflighted cross-origin
// request, which beacons can't perform (the app is served from :4173 and the
// API lives on :8000). keepalive gives the same survives-the-unload guarantee
// with headers, which is what this needs.
//
// What is deliberately NOT collected: no IP (the server never reads it), no
// user agent, no page contents, no identifiers beyond the account already
// signed in. The session id below is random per TAB and is never derived from
// the auth token. README.md's "Telemetry" section is the promise; the server's
// ALLOWED map is the enforcement.
//
// One timing note worth knowing: the Authorization header is read at FLUSH
// time, so events queued while logged out ship under whichever session is live
// 30 seconds later. That attributes a pre-signup visit to the account it
// became, which is what a funnel wants — but it means "logged out" can never
// be inferred from a missing user_id. page_view carries an explicit `view`
// prop for exactly that reason.
//
// Named single-line imports/exports only — the share bundler requires it.
import { authToken, isLoggedIn, demoContext } from "./auth.js";
import { getErrorSummary } from "./errwatch.js";

const API = window.SHEAF_API || window.GRAINFLOW_API || "http://127.0.0.1:8000";
const FLUSH_MS = 30_000;
const MAX_QUEUE = 100;  // hard bound; past this, new events are dropped
const BATCH = 25;       // the server's per-request cap
const MAX_STR = 120;    // mirrors MAX_STR in backend/app/api/telemetry.py
const ERRORS_PER_FLUSH = 3;
const TAB_KEY = "sheaf-tab"; // new key — no legacy grainflow-* blob to migrate (E3)

/* ---------- state ---------- */

const queue = [];
let lastKey = null;          // location.hash of the last REAL navigation
const navSeen = new Set();   // once-per-navigation tags (see navOnce)
let tabId = null;
const errSeen = new Map();   // error signature -> count already reported

// Demo sandboxes and the offline/snapshot share build have no backend of their
// own — and a reviewer clicking through a bundle is not a user to measure.
function enabled() {
  return !demoContext() && !window.__SHEAF_SNAPSHOT;
}

// Per-TAB, per-session id: sessionStorage dies with the tab, which is the
// intended lifetime. Private mode can throw on access — fall back to a
// value held in memory rather than losing the batch.
function tab() {
  if (tabId) return tabId;
  const mint = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  try {
    tabId = sessionStorage.getItem(TAB_KEY);
    if (!tabId) {
      tabId = (crypto.randomUUID && crypto.randomUUID()) || mint();
      sessionStorage.setItem(TAB_KEY, tabId);
    }
  } catch {
    tabId = tabId || mint();
  }
  return tabId;
}

/* ---------- public API ---------- */

export function track(name, props) {
  if (!enabled() || queue.length >= MAX_QUEUE) return;
  queue.push({ name, props: props || {}, t: new Date().toISOString() });
}

// One page_view per real navigation. The router re-renders the SAME route on
// every gf:auth announce — cold boot's /me revalidation, login, logout, the
// profile save, and the post-checkout poll that calls refreshAccount() every
// 2s for a minute. Keying on the full hash collapses all of those, and can't
// swallow a genuine navigation because hashchange only fires when the hash
// actually changed. lastKey starts null so the first render still counts.
// `path` is the router's PARSED path (segments joined), not location.hash —
// "" and "#/home" are the same page and must dedupe to one view, while
// contract/ZC and contract/ZW must stay distinct. Keying on the raw hash got
// the first of those wrong: the auth guard's bounce to "#/home" re-counted
// every landing visit.
export function trackPageView(root, path) {
  const props = { route: root };
  // "home" renders two completely different pages; the funnel needs them apart
  // — and the key has to say so too, or signing in (landing → dashboard, with
  // no hash change) would be read as a re-render and never counted.
  if (root === "home") props.view = isLoggedIn() ? "dashboard" : "landing";
  const key = `${path || root}${props.view ? `|${props.view}` : ""}`;
  if (key === lastKey) return;
  lastKey = key;
  navSeen.clear();
  track("page_view", props);
}

// True the first time a tag is asked for since the last real navigation —
// the shared dedupe for panels that re-render with the route (the paywall
// teaser, the radar page, the dashboard's flip feed). trackPageView runs
// before render(), so the set is already clear when page code consults it.
export function navOnce(tag) {
  if (navSeen.has(tag)) return false;
  navSeen.add(tag);
  return true;
}

export function flush() {
  if (!enabled()) return;
  collectErrors();
  if (!queue.length) return;
  const events = queue.splice(0, BATCH);
  const headers = { "Content-Type": "application/json" };
  const token = authToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    fetch(`${API}/api/telemetry`, {
      method: "POST",
      headers,
      keepalive: true,
      body: JSON.stringify({ session: tab(), events }),
    }).catch(() => { /* dropped on purpose — see the header */ });
  } catch {
    /* fetch itself refused; same answer */
  }
}

/* ---------- client errors (retires errwatch's F5 hook) ---------- */

// errwatch.js counts uncaught errors but deliberately imports nothing (it has
// to load first, before anything it might have to report on). So the pull is
// here: each flush, diff its summary and report what's new.
function collectErrors() {
  let summary;
  try {
    summary = getErrorSummary();
  } catch {
    return;
  }
  let sent = 0;
  for (const e of summary) {
    if (sent >= ERRORS_PER_FLUSH || queue.length >= MAX_QUEUE) break;
    const sig = `${e.message} @ ${e.source}`;
    const already = errSeen.get(sig) || 0;
    if (e.count <= already) continue;
    errSeen.set(sig, e.count);
    queue.push({
      name: "client_error",
      props: {
        message: String(e.message).slice(0, MAX_STR),
        source: String(e.source).slice(0, MAX_STR),
        count: e.count - already,
      },
      t: new Date().toISOString(),
    });
    sent += 1;
  }
}

/* ---------- lifecycle (module singletons — one tab, one set) ---------- */

setInterval(flush, FLUSH_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flush();
});
// The router's page teardown only covers in-app navigation; a reload, a close
// or a redirect off-site needs its own flush (same reasoning as myspace.js).
window.addEventListener("pagehide", flush);
