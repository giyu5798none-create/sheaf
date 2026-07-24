// Live timestamps that age WITHOUT a repaint.
//
// The problem this exists to solve (review prompt E2): the news page — the one
// page a person actually reads — used to innerHTML-swap itself once a minute
// purely to move "38 min ago" to "39 min ago". Every swap destroyed the
// reader's text selection and any keyboard focus inside the page.
//
// The contract instead: a render site stamps the epoch ms onto the element
// that carries the label, and this module rewrites ONLY that element's
// textContent on a 60 s tick. Nothing else in the DOM is touched, so
// selection, focus, scroll and open menus all survive.
//
//   past   <time${tsAttr(item.t)}>${newsAgo(item)}</time>
//   future <span class="in"${untilAttr(r.when)}>${untilLabel(r.when)}</span>
//
// An element with no attribute (fixture news items carrying a canned "38 min"
// with no real timestamp) is left alone by the tick — it has nothing to
// recompute from, and guessing would be dishonest.
//
// Teardown follows the house convention: the caller passes pageSignal() (or a
// widget ctx.signal) and the interval dies with the route/widget. Named
// imports/exports only — the share bundler (tools/build_share.py) requires it.

import { agoLabel, untilLabel } from "./format.js";

const TICK_MS = 60_000;

// Attribute fragments, so every render site stamps the same way and a null
// timestamp degrades to "no attribute" instead of a bogus epoch 0.
export const tsAttr = (t) => (t == null ? "" : ` data-ts="${Number(t)}"`);
export const untilAttr = (when) => (when == null ? "" : ` data-until="${Number(when)}"`);

// Relabel every stamped node under root. Returns true if a [data-until]
// deadline has passed, which is the caller's cue that its LIST is now wrong
// (a scheduled release dropping into the past needs a real re-render, not a
// relabel) — see the onExpired hook below.
export function paintStamps(root, now = Date.now()) {
  let expired = false;
  for (const el of root.querySelectorAll("[data-ts]")) {
    const t = Number(el.dataset.ts);
    if (Number.isFinite(t)) el.textContent = agoLabel(t, now);
  }
  for (const el of root.querySelectorAll("[data-until]")) {
    const t = Number(el.dataset.until);
    if (!Number.isFinite(t)) continue;
    el.textContent = untilLabel(t, now);
    if (t <= now) expired = true;
  }
  return expired;
}

// Start the 60 s relabel tick for a subtree. onExpired (optional) fires when a
// countdown reaches zero so the caller can re-render just that list.
export function startStamps(root, signal, onExpired) {
  const timer = setInterval(() => {
    if (paintStamps(root) && onExpired) onExpired();
  }, TICK_MS);
  signal?.addEventListener("abort", () => clearInterval(timer));
  return () => clearInterval(timer);
}
