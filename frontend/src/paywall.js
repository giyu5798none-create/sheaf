// Unified paywall / "Upgrade to Pro" toolkit — one place that describes what
// Pro unlocks and renders every gate the same way. This module ADDS NO GATING:
// the value-based gates already live in contract.js (advanced charts + price
// alerts) and main.js (My Space). This is presentation only.
//
// Three surfaces, one voice:
//   proBadge()               — the canonical "PRO" chip markup.
//   proLockCard(key)         — an inline lock CARD (icon + line + blurb + a link
//                              to the full #/upgrade page for that feature).
//   openUpgradeDialog(key)   — a focus-trapped modal that starts the 14-day
//                              Pro trial in place (server-enforced, one per
//                              account — see backend upgrade()), reusing the
//                              house modal pattern from authmodal.js / gate.js.
//
// Honest by construction: the trial is auth.upgrade() (14 days, one per account,
// 409 once spent — the dialog shows a disabled "trial used" state) and nothing
// here fabricates a payment. This dialog stays the TRIAL surface even after F4
// wired real checkout: paying is a full-page redirect to Stripe, which belongs
// on #/upgrade (linked below), not inside a modal a click could dismiss
// mid-purchase. Pure DOM — the file:// bundle still works.
// Named single-line imports/exports only — the share bundler requires it.

import { isLoggedIn, tier, upgrade, trialUsed } from "./auth.js";
import { openAuthModal } from "./authmodal.js";
import { registerOverlay } from "./overlays.js";
import { esc } from "./format.js";
import { track, navOnce } from "./telemetry.js";

// The three actually-gated features, described once. blurb = one honest line;
// benefits = 3 short, true strings (no fabricated realtime / payment claims).
export const PRO_FEATURES = {
  radar: {
    title: "The whole Grain Radar",
    blurb: "Every grain's five factors, not just your pinned one — momentum, fund positioning, the balance sheet, weather and the curve, on all eight roots.",
    benefits: [
      "All 8 grain roots in full five-factor depth",
      "The factor history behind every published posture",
      "The positioning, S&D and curve desks the factors are read from",
    ],
  },
  charts: {
    title: "Advanced charting",
    blurb: "RSI, MACD, Bollinger Bands, drawing tools and saved views on every contract.",
    benefits: [
      "RSI, MACD & Bollinger Band studies",
      "Trendline & horizontal-line drawing tools",
      "Per-contract saved views that reload as you left them",
    ],
  },
  alerts: {
    title: "Price alerts",
    blurb: "Set above / below levels on any contract and get an instant in-app ping when they cross.",
    benefits: [
      "Above / below triggers on any instrument",
      "Instant in-app pings with a triggered-alert bell",
      "Up to 20 live alerts across your board",
    ],
  },
  myspace: {
    title: "My Space desk",
    blurb: "A free-form desk you arrange like a trading floor, on a faster tape than the standard terminal.",
    benefits: [
      "Drag, resize & stack charts, boards, movers and notes",
      "Your layout persists exactly as you leave it",
      "Faster ~300ms preview tape around the delayed feed",
    ],
  },
  screener: {
    title: "Full market screener",
    blurb: "Scan all 42 contracts in one sortable, filterable table — range-position bars, category pills and your starred watchlist.",
    benefits: [
      "The whole universe as one flat, sortable scan",
      "Filter by category, text, or your ★ watchlist",
      "Per-row range-position bars — where each sits in its day",
    ],
  },
  positioning: {
    title: "CFTC positioning desk",
    blurb: "Weekly managed-money net positioning across the 8 CBOT grain roots, with ~3 years of history.",
    benefits: [
      "Managed-money net + 4-week change per grain root",
      "~3 years of weekly positioning history charts",
      "Real CFTC disaggregated futures-only data",
    ],
  },
  snd: {
    title: "Supply & demand balance sheets",
    blurb: "USDA PSD balance sheets by market year, with a computed stocks-to-use trend and a live WASDE countdown.",
    benefits: [
      "Production, trade, use & stocks by market year — World & US",
      "A computed stocks-to-use trend line",
      "Official USDA FAS PSD data, tied to the WASDE calendar",
    ],
  },
  tools: {
    title: "Hedging & planning tools",
    blurb: "Cash-basis, planting break-even, hedge-ratio and price-move calculators — computed live against the delayed board.",
    benefits: [
      "Basis, break-even, hedge-ratio & price-move math",
      "Every formula is shown — nothing is a black box",
      "Runs live against the board upstairs, not static tables",
    ],
  },
};

// Generic pitch when a surface doesn't name a specific feature (e.g. the account
// menu's plain "Upgrade to Pro").
const GENERIC = {
  title: "Sheaf Pro",
  blurb: "Advanced charting, price alerts and your own My Space desk — the working-desk tier.",
  benefits: [
    "Advanced charts — RSI, MACD, Bollinger & drawing tools",
    "Price alerts with instant in-app pings",
    "My Space — your free-form, persistent desk",
  ],
};

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

// One small mark per feature (plus a padlock fallback) for the lock card + dialog.
const FEATURE_ICON = {
  radar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/></svg>`,
  charts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l3-3 3 2 4-5"/></svg>`,
  alerts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
  myspace: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>`,
  screener: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18M6 12h12M10 19h4"/></svg>`,
  positioning: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 14l3-4 3 3 5-7"/></svg>`,
  snd: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path d="M9 12h7M9 16h5"/></svg>`,
  tools: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01"/></svg>`,
};
const LOCK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;

const feat = (key) => PRO_FEATURES[key] || GENERIC;
const iconFor = (key) => FEATURE_ICON[key] || LOCK_ICON;

// The trial IS the no-card path, so this line stays true whether or not this
// deployment can take a payment; #/upgrade owns the priced checkout states.
const PRICE_LINE = "Pro — $49/mo · 14-day free trial, no card";

// Read ?feature=<key> off the current hash (e.g. #/upgrade?feature=charts).
// Only returns a KNOWN feature key; unknown / absent → null so callers fall
// back to the generic pitch. The router strips the query when matching routes.
export function featureFromHash() {
  const q = location.hash.split("?")[1];
  if (!q) return null;
  const key = new URLSearchParams(q).get("feature");
  return key && Object.prototype.hasOwnProperty.call(PRO_FEATURES, key) ? key : null;
}

// The one canonical "PRO" chip — replaces scattered ad-hoc `.pro-chip` literals.
export function proBadge() {
  return `<span class="pro-chip">PRO</span>`;
}

// Inline lock CARD for spots that want a static gate in the page body (e.g. the
// free-tier alerts panel). The CTA is a LINK to the full upgrade page carrying
// the feature context — the modal is a separate affordance (openUpgradeDialog).
export function proLockCard(featureKey) {
  const f = feat(featureKey);
  return `
    <div class="pw-lock" role="group" aria-label="${esc(f.title)} — a Pro feature">
      <span class="pw-lock-icon" aria-hidden="true">${iconFor(featureKey)}</span>
      <div class="pw-lock-body">
        <p class="pw-lock-title">${esc(f.title)} is a Pro feature ${proBadge()}</p>
        <p class="pw-lock-blurb">${esc(f.blurb)}</p>
        <a class="btn-gold pw-lock-cta" href="#/upgrade?feature=${encodeURIComponent(featureKey || "")}">Upgrade to Pro</a>
      </div>
    </div>`;
}

// Soft-teaser gate for a whole PAGE. The already-rendered view is moved into an
// inert, blurred layer and a sharp "unlock" card is floated over it — a free
// visitor sees the SHAPE of a Pro page without reaching its controls (Tab/click
// can't enter the inert content). The page keeps its own (blurred) data; the
// unlock button flips to Pro and gf:auth → navigate() re-renders WITHOUT the
// teaser, so there's no teardown to manage. Called by main.js's proGate wrapper;
// presentation only — the tier decision lives at the route registration.
export function mountTeaser(el, featureKey) {
  const f = feat(featureKey);
  const content = document.createElement("div");
  content.className = "pw-teaser-content";
  content.setAttribute("aria-hidden", "true");
  content.setAttribute("inert", "");
  while (el.firstChild) content.appendChild(el.firstChild); // reparent — node identity (and closures) preserved

  const wrap = document.createElement("div");
  wrap.className = "pw-teaser";
  wrap.appendChild(content);

  const lock = document.createElement("div");
  lock.className = "pw-teaser-lock";
  lock.innerHTML = `
    <div class="pw-teaser-card" role="group" aria-label="${esc(f.title)} — a Pro feature">
      <span class="pw-teaser-icon" aria-hidden="true">${iconFor(featureKey)}</span>
      <p class="pw-teaser-eyebrow">Sheaf ${proBadge()}</p>
      <h2 class="pw-teaser-title">${esc(f.title)}</h2>
      <p class="pw-teaser-blurb">${esc(f.blurb)}</p>
      <ul class="pw-teaser-benefits">
        ${f.benefits.map((b) => `<li>${CHECK}<span>${esc(b)}</span></li>`).join("")}
      </ul>
      <div class="pw-teaser-actions">
        <button type="button" class="btn-gold pw-teaser-cta">Unlock with Pro</button>
        <a class="pw-teaser-link" href="#/upgrade?feature=${encodeURIComponent(featureKey || "")}">See what's included</a>
      </div>
      <p class="pw-teaser-fine">14-day free trial — no card, no charge.</p>
    </div>`;
  wrap.appendChild(lock);
  el.appendChild(wrap);

  lock.querySelector(".pw-teaser-cta")?.addEventListener("click", () => {
    track("paywall_cta", { feature: featureKey || "generic", surface: "teaser" });
    openUpgradeDialog(featureKey);
  });

  // Deduped per navigation: the router re-renders a gated route on every
  // gf:auth announce, and each of those would otherwise look like a new view.
  if (navOnce(`paywall_view:${featureKey || "generic"}`)) {
    track("paywall_view", { feature: featureKey || "generic", surface: "teaser" });
  }
}

// Single-instance guard — mirrors authmodal.js. Only one Pro dialog at a time.
let openCtrl = null;

// Focus-trapped, Esc-closable, reduced-motion-safe upgrade modal. Token-based:
// a logged-out visitor is routed to sign-in first (mirrors existing gate
// behavior); an already-Pro visitor is a no-op. The primary button starts the
// 14-day trial via upgrade() (one per account — spent trials render a disabled
// explanation instead), then closes; gf:auth → navigate() refreshes the view.
export function openUpgradeDialog(featureKey) {
  if (openCtrl) return;                 // already open
  if (!isLoggedIn()) { openAuthModal({ mode: "signin" }); return; } // sign in first
  if (tier() === "pro") return;         // already unlocked — nothing to sell

  // Not nav-deduped, unlike the teaser: each open is a discrete user action.
  track("paywall_view", { feature: featureKey || "generic", surface: "dialog" });

  const f = feat(featureKey);
  const app = document.querySelector(".app");
  const prevFocus = document.activeElement;
  openCtrl = new AbortController();
  const { signal } = openCtrl;

  const overlay = document.createElement("div");
  overlay.className = "pw-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "pw-dlg-title");
  overlay.setAttribute("aria-describedby", "pw-dlg-blurb");
  overlay.innerHTML = `
    <div class="pw-dialog">
      <button type="button" class="pw-close" aria-label="Close">×</button>
      <p class="pw-eyebrow"><span class="pw-eyebrow-icon" aria-hidden="true">${iconFor(featureKey)}</span>Sheaf ${proBadge()}</p>
      <h2 class="pw-title" id="pw-dlg-title">${esc(f.title)}</h2>
      <p class="pw-blurb" id="pw-dlg-blurb">${esc(f.blurb)}</p>
      <ul class="pw-benefits">
        ${f.benefits.map((b) => `<li>${CHECK}<span>${esc(b)}</span></li>`).join("")}
      </ul>
      <p class="pw-price">${esc(PRICE_LINE)}</p>
      ${trialUsed()
        ? `<p class="pw-fine">This account's one free 14-day trial has been used —
           <a href="#/upgrade">see plans and pricing</a>. Nothing is charged in the meantime.</p>`
        : `<p class="pw-fine">The trial starts instantly and runs 14 days, one per account. No card, no charge —
           <a href="#/upgrade">see plans</a> when you're ready to subscribe.</p>`}
      <p class="pw-err" role="alert" hidden></p>
      <div class="pw-actions">
        <button type="button" class="btn-gold pw-primary"${trialUsed() ? " disabled" : ""}>${trialUsed() ? "Free trial already used" : "Start free Pro trial"}</button>
        <button type="button" class="pw-ghost" data-dismiss>${trialUsed() ? "Close" : "Maybe later"}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  app?.setAttribute("inert", "");
  document.body.style.overflow = "hidden";
  // Register with the router so navigation is a close path too (BUG-2).
  const deregisterOverlay = registerOverlay(teardown);

  const primary = overlay.querySelector(".pw-primary");
  const errEl = overlay.querySelector(".pw-err");

  function teardown() {
    if (!openCtrl) return;              // idempotent (registry may also call this)
    openCtrl.abort();
    openCtrl = null;
    deregisterOverlay();
    overlay.remove();
    app?.removeAttribute("inert");
    document.body.style.overflow = "";
    // Restore focus to the trigger if it's still in the DOM (a re-render after
    // upgrade() may have replaced it); otherwise fall back to the main view.
    if (prevFocus && document.contains(prevFocus)) prevFocus.focus({ preventScroll: true });
    else document.getElementById("view")?.focus({ preventScroll: true });
  }

  // The dialog stays the TRIAL surface after F4: a full-page redirect to
  // Stripe must not sit behind a dismissable modal, so checkout is offered on
  // #/upgrade instead. See FIXLOG F4.
  primary.addEventListener("click", async () => {
    primary.disabled = true;
    primary.textContent = "Unlocking…";
    errEl.hidden = true;
    track("paywall_cta", { feature: featureKey || "generic", surface: "dialog" });
    try {
      await upgrade();                  // gf:auth → main.js navigate() refreshes the view
      track("trial_start", { surface: "dialog" });
      teardown();
    } catch (e) {
      if (e.status === 409) {           // trial spent (server is the referee, e.g. stale client state)
        primary.textContent = "Free trial already used";
        errEl.textContent = e.message || "This account's free trial has already been used.";
      } else {
        primary.disabled = false;
        primary.textContent = "Start free Pro trial";
        errEl.textContent = "Couldn't start the trial — please try again.";
      }
      errEl.hidden = false;
    }
  }, { signal });

  overlay.addEventListener("click", (ev) => {
    if (ev.target.closest(".pw-close") || ev.target.closest("[data-dismiss]") || ev.target === overlay) teardown();
  }, { signal });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); teardown(); return; }
    if (ev.key === "Tab") {
      // Trap focus inside the dialog (same mechanic as authmodal.js / gate.js).
      const focusables = [...overlay.querySelectorAll("button, a[href], input, [tabindex]")].filter((n) => !n.disabled && n.offsetParent !== null);
      if (!focusables.length) return;
      const i = focusables.indexOf(document.activeElement);
      let next = i + (ev.shiftKey ? -1 : 1);
      if (i === -1 || next >= focusables.length) next = 0;
      if (next < 0) next = focusables.length - 1;
      ev.preventDefault();
      focusables[next].focus();
    }
  }, { signal });

  primary.focus({ preventScroll: true });
}
