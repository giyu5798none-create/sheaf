// errwatch.js — global error visibility (review B3). BUG-1 (the per-refresh
// ticker storm) and BUG-2 (the stale-overlay blank page) both shipped
// unnoticed because uncaught exceptions die silently in a console nobody is
// watching. This module counts window "error"/"unhandledrejection" events,
// dedupes by message + source line, and reports at most ONE consolidated
// console.warn per signature per 60s window — visibility without adding to
// the noise. Network reporting is telemetry.js's job: it PULLS
// getErrorSummary() on its flush timer (this module imports nothing, so it can
// load before whatever breaks).

const WINDOW_MS = 60_000;
const WARN_AFTER = 3; // repeats within one window before we speak up

const table = new Map(); // signature -> counts + window state

// The badge mounts only where a developer is looking; capture still runs on
// file:// / deployed hosts (getErrorSummary() works from devtools) but
// nothing user-visible ever mounts there.
const DEV = location.hostname === "localhost" || location.hostname === "127.0.0.1";

export function getErrorSummary() {
  return [...table.values()].map((e) => ({
    message: e.message, source: e.source, count: e.count,
    first: new Date(e.first).toISOString(), last: new Date(e.last).toISOString(),
  }));
}

function capture(message, source) {
  const now = Date.now();
  const sig = `${message} @ ${source}`;
  let e = table.get(sig);
  if (!e) {
    e = { message, source, count: 0, first: now, last: now, winStart: now, winCount: 0, warned: false };
    table.set(sig, e);
  }
  if (now - e.winStart > WINDOW_MS) { e.winStart = now; e.winCount = 0; e.warned = false; }
  e.count += 1; e.winCount += 1; e.last = now;
  if (e.winCount >= WARN_AFTER && !e.warned) {
    e.warned = true; // one consolidated line per signature per window
    console.warn(`[errwatch] ×${e.count} total (${e.winCount} in ${WINDOW_MS / 1000}s): ${sig}`);
  }
  // F5: telemetry.js pulls getErrorSummary() on its own flush cadence and
  // reports what's new as client_error. The pull direction is deliberate —
  // this module imports nothing so it can load before anything it may have to
  // report on, and batching here would mean sending on the error path.
  paintBadge();
}

let badge = null;
function paintBadge() {
  if (!DEV) return;
  const n = [...table.values()].reduce((s, e) => s + e.count, 0);
  if (!badge) {
    badge = document.createElement("button");
    badge.type = "button";
    badge.id = "errwatch-badge";
    // Inline styles on purpose: the badge must render even when app.css never
    // loaded or the app failed to mount — exactly the situations this module
    // exists to surface. Tokens with hard fallbacks keep it on-theme.
    badge.style.cssText =
      "position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:480;" +
      "font:600 12px var(--font-num,monospace);color:var(--text-primary,#ececec);" +
      "background:var(--surface-3,#1a1a1d);border:1px solid var(--down,#f97066);" +
      "border-radius:var(--radius-pill,999px);padding:6px 14px;cursor:pointer;" +
      "box-shadow:var(--shadow-float,0 12px 36px rgba(0,0,0,0.5));";
    badge.addEventListener("click", () => console.table(getErrorSummary()));
    (document.body || document.documentElement).appendChild(badge);
  }
  badge.textContent = `⚠ ${n} js error${n === 1 ? "" : "s"} — see console`;
}

// Listener bodies are try/caught so the watcher can never become the storm.
window.addEventListener("error", (ev) => {
  try {
    capture(String(ev.message || "unknown error"), `${ev.filename || "?"}:${ev.lineno || 0}`);
  } catch { /* the watcher never rethrows */ }
});
window.addEventListener("unhandledrejection", (ev) => {
  try {
    const r = ev.reason;
    const line = ((r && String(r.stack || "").split("\n")[1]) || "promise").trim();
    capture(`unhandled rejection: ${r && r.message ? r.message : String(r)}`, line);
  } catch { /* the watcher never rethrows */ }
});
