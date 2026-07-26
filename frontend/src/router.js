// Minimal hash router with an auth guard. Logged out → only the landing
// (#/home) is reachable; logged in → #/home redirects to the markets desk.
// Each page module exports render(el, params).

import { isLoggedIn } from "./auth.js";
import { closeAllOverlays } from "./overlays.js";
import { trackPageView } from "./telemetry.js";

const routes = [];
let pageCtrl = null;

// Routes reachable without an account.
const PUBLIC = new Set(["home"]);

export function route(pattern, render) {
  routes.push({ pattern, render });
}

// Signal aborted on every navigation — pages hang window listeners on it
// so tick subscriptions don't pile up across route changes.
export function pageSignal() {
  return pageCtrl?.signal;
}

export function parseHash() {
  // Strip any ?query (e.g. #/upgrade?feature=charts) before matching routes —
  // the query is read separately by the page (see paywall.featureFromHash).
  const hash = location.hash.replace(/^#\/?/, "").split("?")[0] || "home";
  return hash.split("/").filter(Boolean);
}

export function navigate() {
  const segs = parseHash();
  // The router owns "no overlay survives a route change": tear down any open
  // modal (upgrade dialog, auth modal) before rendering, so a hash change is a
  // close path like Esc/backdrop. Without this a stale modal left .app[inert]
  // around the new page and hid it (BUG-2). No-op when nothing is open.
  closeAllOverlays();
  // Auth guard — redirect via hash reentry (same pattern as the fallback below).
  if (!isLoggedIn() && !PUBLIC.has(segs[0])) { location.hash = "#/home"; return; }
  // (#/home now renders the dashboard for logged-in users — no redirect to markets.)
  const view = document.getElementById("view");
  pageCtrl?.abort();
  pageCtrl = new AbortController();
  for (const { pattern, render } of routes) {
    const p = pattern.split("/");
    if (p.length !== segs.length) continue;
    const params = {};
    let ok = true;
    p.forEach((seg, i) => {
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(segs[i]);
      else if (seg !== segs[i]) ok = false;
    });
    if (!ok) continue;
    // Before render(): page code consults navOnce() during its own render,
    // and this is what clears that per-navigation set. The pattern root names
    // the route; the parsed segments are what make two contracts distinct
    // without making "" and "#/home" two different pages.
    trackPageView(p[0], segs.join("/"));
    render(view, params);
    markNav(p[0]);
    clearStaleInert(view);
    view.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    return;
  }
  location.hash = "#/home";
}

// Belt-and-suspenders watchdog (the pattern gate.js documents): after a route
// renders, no ANCESTOR of the outlet should still be inert. closeAllOverlays()
// already tears down every registered overlay, so reaching here with a stale
// inert means something inerted an ancestor without registering — an inert
// ancestor hides the whole page, so clear it and warn. The opening gate
// legitimately inerts .app while it's up and owns its own teardown; bail while
// it's present so we never fight it.
function clearStaleInert(view) {
  if (document.querySelector(".gate")) return;
  for (let node = view.parentElement; node; node = node.parentElement) {
    if (node.hasAttribute("inert")) {
      node.removeAttribute("inert");
      node.removeAttribute("aria-hidden");
      document.body.style.overflow = "";
      console.warn("[router] cleared stale inert on", node.className || node.nodeName, "— an overlay didn't tear down on navigation");
    }
  }
}

function markNav(root) {
  // Pages live in the sidebar rail (src/sidebar.js); null-safe (may be empty on boot).
  document.querySelectorAll("#gf-sb-nav [data-route]").forEach((a) => {
    if (a.dataset.route === (root === "contract" ? "markets" : root)) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  document.documentElement.dataset.page = root; // sidebar paint reads this for the active link
}
