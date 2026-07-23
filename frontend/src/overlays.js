// Overlay registry — the router owns the invariant "no overlay survives a route
// change." Any full-screen overlay that dims + inerts the app (the upgrade
// dialog in paywall.js, the auth modal in authmodal.js) registers its teardown
// here when it opens and drops it when it closes; router.js calls
// closeAllOverlays() before rendering a new route, so a hash change is now a
// close path for every overlay — not only Esc / backdrop / unlock.
//
// This fixes BUG-2: the upgrade modal set .app[inert] but only tore down on its
// own close paths, so navigating with it open left a stale overlay over — and an
// inert ancestor around — the freshly rendered page (looked blank / broken).
//
// The opening gate (gate.js) is deliberately NOT registered: it owns its own
// once-per-session lifecycle + focus trap, and the only navigation it triggers
// (VIEW MARKETS) already happens inside its own teardown sequence.
//
// Named single-line exports only — the share bundler requires it.

const openOverlays = new Set();

// Register an overlay's teardown fn. Returns a deregister fn the overlay MUST
// call from its own teardown, so a self-closed overlay is never invoked again.
export function registerOverlay(teardown) {
  openOverlays.add(teardown);
  return () => openOverlays.delete(teardown);
}

// Tear down every open registered overlay. Each teardown is idempotent (guards
// on its own controller) and deregisters itself; we iterate a snapshot so a
// teardown mutating the set mid-loop can't skip a sibling, then clear for safety.
export function closeAllOverlays() {
  if (!openOverlays.size) return;
  for (const teardown of [...openOverlays]) {
    try { teardown(); } catch (e) { console.warn("[overlays] teardown threw", e); }
  }
  openOverlays.clear();
}
