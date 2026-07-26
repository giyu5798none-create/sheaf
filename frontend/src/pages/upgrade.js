// Upgrade page — the full "why Pro" pitch, shown at #/upgrade (and at #/myspace
// for free accounts). It mirrors the ACTUAL value-based gates: advanced charts,
// price alerts, and the My Space desk — described once in paywall.PRO_FEATURES
// so every gate on the site tells the same story.
//
// Honest by construction: the split-second tape is a labeled PRO PREVIEW around
// the real delayed feed, and every payment state names what is actually true of
// this deployment. An optional feature context (from the route param or
// ?feature= in the hash) headlines the relevant feature.
//
// F4 — this page owns checkout. Two paths coexist deliberately: the no-card
// 14-day trial (A2) and paid Checkout. Which controls appear depends on
// billingConfigured from /api/meta AND on the session being live, because a
// snapshot/offline build bakes /api/meta and would otherwise offer a purchase
// its sandbox cannot make. Card data never touches this code — the buttons
// redirect to a Stripe-hosted page.

import { upgrade, currentUser, authMode, org, tier, baseTier, trialActive, trialUsed, trialDaysLeft, trialEndsAt, subscription, subscribed, startCheckout, billingPortal, refreshAccount } from "../auth.js";
import { pageSignal } from "../router.js";
import { esc } from "../format.js";
import { getJSON } from "../live.js";
import { PRO_FEATURES, featureFromHash, proBadge } from "../paywall.js";
import { track, flush } from "../telemetry.js";

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

// The order the benefit grid lists the gated features.
const FEATURE_ORDER = ["charts", "alerts", "myspace"];

// Published pricing. These are the PRODUCT's prices and are shown regardless of
// whether this deployment holds Stripe keys — what changes without keys is
// whether a purchase can be started, not what Pro costs. The Stripe price
// objects are the source of truth for what is actually charged; keep them in
// step (backend/.env: STRIPE_PRICE_MONTHLY / STRIPE_PRICE_ANNUAL).
const PRICE_MONTHLY = "$49/mo";
const PRICE_ANNUAL = "$470/yr";
const ANNUAL_NOTE = "2 months free";

const ICON = {
  charts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l3-3 3 2 4-5"/></svg>`,
  alerts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
  myspace: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>`,
};

// /api/meta is small, cached by the browser, and its billing flag does not
// change within a session — remember the answer so re-entering the page (or
// re-rendering after a poll) doesn't refetch. null = not asked yet.
let billingCfg = null;

function fmtDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d) ? null : d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

// The checkout result, held across a re-render of this same page visit.
//
// Every cold boot renders the landing route TWICE: bootAuth restores the
// session synchronously, main.js navigates, and then bootAuth's async /me
// revalidation announces gf:auth, which makes main.js navigate() again. The
// first render consumes ?checkout= from the URL, so a purely per-render read
// left the second render with nothing — the "cancelled" notice vanished, and a
// customer returning from a SUCCESSFUL payment had their "confirming…" panel
// (and its polling) replaced by a "Go Pro" button, which is precisely the
// never-leave-a-paid-user-guessing case this flow exists to prevent.
let pendingCheckout = null;

// It rides location.SEARCH, not the hash: a fragment never reaches the server,
// and the SPA's own parseHash strips a hash query anyway. Read once, then
// scrubbed from the URL so a refresh (or a shared link) doesn't replay it.
function takeCheckoutResult() {
  const params = new URLSearchParams(location.search);
  const result = params.get("checkout");
  if (!result) return null;
  params.delete("checkout");
  const qs = params.toString();
  history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : "") + location.hash);
  return result;
}

function featureCard(key, focused) {
  const f = PRO_FEATURES[key];
  return `
    <article class="pw-card${focused ? " is-focus" : ""}"${focused ? ' aria-current="true"' : ""}>
      <span class="pw-card-icon" aria-hidden="true">${ICON[key]}</span>
      <h3 class="pw-card-title">${esc(f.title)}${focused ? proBadge() : ""}</h3>
      <p class="pw-card-blurb">${esc(f.blurb)}</p>
      <ul class="pw-card-list">
        ${f.benefits.map((b) => `<li>${CHECK}<span>${esc(b)}</span></li>`).join("")}
      </ul>
    </article>`;
}

// The two Stripe buttons plus the fine print that applies to both.
function payButtons(heading) {
  return `
    <p class="pw-pay-price">${esc(heading)}</p>
    <div class="pw-pay-plans">
      <button type="button" class="btn-gold" data-plan="monthly">Go Pro — ${esc(PRICE_MONTHLY)}</button>
      <span class="pw-pay-annual">
        <button type="button" class="btn-ghost" data-plan="annual">Annual — ${esc(PRICE_ANNUAL)}</button>
        <span class="pw-pay-save">${esc(ANNUAL_NOTE)}</span>
      </span>
    </div>
    <p class="af-err" id="pay-err" role="alert"></p>`;
}

const STRIPE_FINE = `Checkout is handled by Stripe — Sheaf never sees your card. Promo codes are accepted at checkout. Cancel anytime from <a href="#/account">your account</a>.`;

function trialButton(user, mode) {
  return `
    <button type="button" class="btn-ghost" id="start-trial">Start free 14-day trial</button>
    <p class="af-err" id="trial-err" role="alert"></p>
    <p class="upgrade-fine">No card for the trial — one per account${user ? ` · signed in as ${esc(user.email)}` : ""}${mode === "demo" ? " · OFFLINE DEMO" : ""}.</p>`;
}

// The payment panel: everything that depends on plan/billing state.
function payPanel(ctx) {
  const { managed, o, onTrial, used, legacyPro, endsDate, canPay, user, mode, sub, paid, confirming } = ctx;

  if (confirming) {
    // Never leave someone who just paid staring at a free-tier page.
    return `
      <div class="pw-pay" id="pay-confirm" role="status" aria-live="polite">
        <p class="pw-pay-price">Confirming your payment…</p>
        <p class="upgrade-fine" id="confirm-note">Stripe has taken the payment. Waiting for it to reach your account — this is usually a second or two.</p>
      </div>`;
  }

  if (managed) {
    return `
      <div class="upgrade-managed" role="note">
        <p>Your Pro access is included with <b>${esc(o.name)}</b> (Desk). Manage it in the Organization console.</p>
        <a class="btn-gold" href="#/org">Organization console</a>
      </div>`;
  }

  if (paid) {
    const renews = fmtDate(sub && sub.currentPeriodEnd);
    const ending = sub && sub.status === "canceled";
    return `
      <div class="pw-pay">
        <p class="pw-pay-price">Pro is <b>active</b> — paid plan</p>
        <p class="upgrade-fine">${ending
          ? `Your subscription is set to end${renews ? ` on ${esc(renews)}` : ""}. You keep Pro until then.`
          : renews ? `Renews ${esc(renews)}.` : "Billed through Stripe."}
          ${sub && sub.status === "past_due" ? "Your last payment failed — update your card to avoid losing access. " : ""}</p>
        <button type="button" class="btn-gold" id="manage-billing">Manage billing</button>
        <p class="af-err" id="pay-err" role="alert"></p>
      </div>`;
  }

  if (legacyPro) {
    return `
      <div class="pw-pay">
        <p class="pw-pay-price">Pro is <b>active</b> on this account.</p>
        <p class="upgrade-fine">Manage your plan from <a href="#/account">your account</a>.</p>
      </div>`;
  }

  if (onTrial) {
    const left = `${trialDaysLeft()} day${trialDaysLeft() === 1 ? "" : "s"} left`;
    // The conversion moment: someone on a trial that is visibly running out is
    // exactly who should be able to buy without hunting for the button.
    return `
      <div class="pw-pay">
        ${canPay
          ? payButtons(`Pro trial active — ${left}. Keep it after ${endsDate ? endsDate : "the trial"}:`)
          : `<p class="pw-pay-price">Pro trial active — <b>${esc(left)}</b></p>`}
        <p class="upgrade-fine">Your trial ends ${esc(endsDate || "in " + left)}, then the account returns to Free.
        ${canPay ? STRIPE_FINE : `Pro is ${esc(PRICE_MONTHLY)} — checkout isn't available on this build.`}</p>
      </div>`;
  }

  if (used) {
    return `
      <div class="pw-pay">
        ${canPay ? payButtons("Pro") : `<p class="pw-pay-price">Pro — <b>${esc(PRICE_MONTHLY)}</b></p>`}
        <p class="upgrade-fine">This account's one free 14-day trial has been used${endsDate ? ` (it ran until ${esc(endsDate)})` : ""}.
        ${canPay ? STRIPE_FINE : "Checkout isn't available on this build, so Pro can't be purchased here today. Nothing is charged in the meantime."}</p>
      </div>`;
  }

  // Never subscribed, trial still available.
  return `
    <div class="pw-pay">
      ${canPay ? payButtons("Pro") : `<p class="pw-pay-price">Pro — <b>${esc(PRICE_MONTHLY)}</b> · 14-day free trial, no card</p>`}
      ${canPay ? `<p class="pw-pay-or">or try it first —</p>` : ""}
      ${trialButton(user, mode)}
      ${canPay ? `<p class="upgrade-fine">${STRIPE_FINE}</p>`
        : `<p class="upgrade-fine">Checkout isn't available on this build, so the trial is the way in. No card, no charge.</p>`}
    </div>`;
}

export function render(el, params = {}) {
  const featureKey = (params && params.feature) || featureFromHash();
  const focus = featureKey && PRO_FEATURES[featureKey];
  const fromUrl = takeCheckoutResult();
  if (fromUrl) pendingCheckout = fromUrl;
  const checkoutResult = pendingCheckout;
  const sig = pageSignal();

  // Drop it only when the visitor actually LEAVES this page. The boot
  // re-render aborts this signal too, but with the hash unchanged — and by the
  // time abort fires the router has already applied the new hash, so comparing
  // it distinguishes "re-rendering #/upgrade" from "gone somewhere else".
  sig.addEventListener("abort", () => {
    if (!location.hash.startsWith("#/upgrade")) pendingCheckout = null;
  }, { once: true });

  // Transient view flags that must SURVIVE a repaint. The page paints more than
  // once (on entry, when /api/meta resolves, when the post-checkout poll lands),
  // and passing these per-call meant whichever repaint came next silently
  // dropped them — a "Checkout cancelled" notice vanished the moment /api/meta
  // answered. Held here and merged, so a repaint only changes what it names.
  const view = {
    confirming: checkoutResult === "success",
    cancelled: checkoutResult === "cancelled",
    slow: false,
  };

  // Everything else is read fresh from auth on each paint, so a state change
  // (trial started, webhook landed) just re-renders.
  function paint(patch = {}) {
    Object.assign(view, patch);
    const state = view;
    const user = currentUser();
    const o = org();
    const mode = authMode();
    const sub = subscription();
    const paid = subscribed();
    const managed = !!o && tier() === "pro" && baseTier() === "free" && !paid; // Pro from a Desk org
    const onTrial = trialActive();
    const used = trialUsed();
    const legacyPro = !managed && !paid && tier() === "pro" && !onTrial;
    const endsDate = fmtDate(trialEndsAt());
    // A purchase needs BOTH a deployment that can take payment and a real
    // session to attach it to — the offline/snapshot sandbox has a baked
    // /api/meta and a fake token, so the flag alone would offer a dead button.
    const canPay = billingCfg === true && mode === "live";

    const headline = focus ? `${focus.title} is a Pro feature.` : "Everything on your desk, unlocked.";
    const lede = focus
      ? `${focus.blurb} It's part of Sheaf Pro, alongside advanced charting, price alerts and your My Space desk.`
      : "Sheaf Pro turns the terminal into a working desk — advanced charting, price alerts, and My Space, the free-form desk you arrange like a trading floor.";

    el.innerHTML = `
      <section class="upgrade-hero" aria-label="Sheaf Pro">
        <span class="microlabel">Sheaf ${proBadge()}</span>
        <h1>${esc(headline)}</h1>
        <p class="lede">${esc(lede)}</p>

        ${state.cancelled ? `<p class="upgrade-note" role="status">Checkout cancelled — nothing was charged.</p>` : ""}
        ${state.slow ? `<p class="upgrade-note" role="status">Your payment went through. Pro will appear here within a minute or two — no need to pay again. <a href="#/account">Check your account</a> if it doesn't.</p>` : ""}

        <div class="pw-grid">
          ${FEATURE_ORDER.map((k) => featureCard(k, k === featureKey)).join("")}
        </div>

        ${payPanel({ managed, o, onTrial, used, legacyPro, endsDate, canPay, user, mode, sub, paid,
                     confirming: !!state.confirming })}
      </section>`;

    wire(state);
  }

  function wire(state) {
    el.querySelector("#start-trial:not([disabled])")?.addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = "Unlocking…";
      try {
        await upgrade();          // gf:auth fires → navigate() → myspace renders
        track("trial_start", { surface: "page" });
        location.hash = "#/myspace";
      } catch (e) {
        btn.textContent = "Start free 14-day trial";
        if (e.status === 409) {   // trial spent (or already pro) — server is the referee
          btn.disabled = true;
          btn.textContent = "Free trial already used";
          const errEl = el.querySelector("#trial-err");
          if (errEl) errEl.textContent = e.message || "This account's free trial has already been used.";
        } else {
          btn.disabled = false;
        }
      }
    }, { signal: sig });

    // Checkout: get a Stripe-hosted URL and hand the whole page over to it. A
    // full redirect (never an iframe) is what keeps card entry on Stripe's
    // origin — and what the C3 CSP permits.
    el.querySelectorAll("[data-plan]").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        const b = ev.currentTarget;
        const plans = el.querySelectorAll("[data-plan]");
        const label = b.textContent;   // plain text by construction — the
        plans.forEach((p) => { p.disabled = true; });  // annual note is a sibling
        b.textContent = "Opening checkout…";
        // Flush before the redirect: keepalive survives the unload, but the
        // queue has to have been handed to fetch() first.
        track("checkout_start", { plan: b.dataset.plan });
        flush();
        try {
          location.href = await startCheckout(b.dataset.plan);
        } catch (e) {
          plans.forEach((p) => { p.disabled = false; });
          b.textContent = label;
          const errEl = el.querySelector("#pay-err");
          if (errEl) {
            errEl.textContent = e.status === 401
              ? "Your session expired — sign in again to continue."
              : e.status === 503
              ? "Checkout isn't available on this deployment right now."
              : e.message || "Couldn't reach checkout. Please try again.";
          }
        }
      }, { signal: sig });
    });

    el.querySelector("#manage-billing")?.addEventListener("click", async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      b.textContent = "Opening…";
      try {
        location.href = await billingPortal();
      } catch (e) {
        b.disabled = false;
        b.textContent = "Manage billing";
        const errEl = el.querySelector("#pay-err");
        if (errEl) errEl.textContent = e.message || "Couldn't open the billing portal. Please try again.";
      }
    }, { signal: sig });
  }

  // Poll /me until the webhook has landed. Stripe redirects the customer back
  // before (or racing) its own webhook delivery, so the account is briefly
  // still free — the page must say so honestly and resolve itself rather than
  // showing a paid customer a "Go Pro" button.
  async function confirmCheckout() {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (sig.aborted) return;                       // navigated away
      try {
        await refreshAccount();
        if (subscribed()) { paint({ confirming: false }); return; }
      } catch { /* transient — keep waiting */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!sig.aborted) paint({ confirming: false, slow: true });
  }

  paint();
  if (checkoutResult === "success") confirmCheckout();

  // Resolve billing availability once, then re-paint if it changes what we can
  // offer. Failure is silent and simply leaves the trial-only view standing —
  // an unreachable backend must not produce a checkout button.
  if (billingCfg === null) {
    getJSON("/api/meta")
      .then((meta) => {
        billingCfg = !!(meta && meta.billingConfigured);
        if (billingCfg && !sig.aborted) paint();
      })
      .catch(() => { billingCfg = false; });
  }
}
