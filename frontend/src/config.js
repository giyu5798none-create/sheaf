// Where the API lives. Resolved once, here, for every module that calls it.
//
// Until G3 this line was copy-pasted into auth.js, live.js and telemetry.js,
// each with its own hardcoded `http://127.0.0.1:8000` fallback — three places
// to miss when the app stops being a localhost app.
//
// Resolution order:
//   1. window.SHEAF_API — an explicit global, set by a self-hosted script.
//      Kept because test rigs use it to repoint a copy of the frontend at a
//      backend on a spare port without editing anything tracked.
//      (window.GRAINFLOW_API is the pre-rebrand spelling — deprecated
//      fallback, REMOVE AFTER 2026-10-23; see storage.js.)
//   2. <meta name="sheaf-api" content="…"> in index.html.
//   3. Same origin — the empty string, so every call is a root-relative
//      "/api/…" against whatever host served the page.
//
// Why a meta tag and not a config.js the deployer edits: C3's CSP is
// `script-src 'self'` with no inline scripts, so the global route needs a
// SEPARATE committed .js file — an extra request that 404s the day someone
// forgets to deploy it, to set one string. A <meta> is not a script: CSP
// ignores it, it costs no request, it is readable before any module runs
// (module scripts are deferred, so the head is parsed), and it is one
// greppable line in the file a deployer is already editing. serve.py's C3
// header comment flagged the self-hosted-script awkwardness as a known wart;
// this is the fix for it.
//
// Why same-origin is the DEFAULT: the deployment docs/deploy.md describes puts
// one reverse proxy in front, serving the static frontend and proxying /api to
// uvicorn — one origin, no CORS involved at all. Defaulting to it means a
// deployment that configures nothing behaves correctly, instead of shipping a
// browser that calls the user's own 127.0.0.1. The localhost default now lives
// in the dev server that injects it (serve.py), where it is true.
//
// Named imports/exports only — the share bundler requires it. This module
// imports nothing, so it is safe to import from anywhere (no cycles).

function metaApi() {
  const el = document.querySelector('meta[name="sheaf-api"]');
  return el ? el.getAttribute("content") || "" : "";
}

// Trailing slashes are stripped so callers can keep writing `${API}/api/x`:
// "https://api.example.com/" would otherwise produce a double slash, which
// some proxies 404 and others redirect (dropping the Authorization header on
// a cross-origin hop).
export const API = String(window.SHEAF_API || window.GRAINFLOW_API || metaApi() || "")
  .trim().replace(/\/+$/, "");
