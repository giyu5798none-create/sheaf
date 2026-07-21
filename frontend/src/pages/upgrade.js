// Upgrade page — the full "why Pro" pitch, shown at #/upgrade (and at #/myspace
// for free accounts). It mirrors the ACTUAL value-based gates: advanced charts,
// price alerts, and the My Space desk — described once in paywall.PRO_FEATURES
// so every gate on the site tells the same story.
//
// Honest by construction: the split-second tape is a labeled PRO PREVIEW around
// the real delayed feed, and the trial flip is instant because no payment system
// exists yet — both facts are in the copy. An optional feature context (from the
// route param or ?feature= in the hash) headlines the relevant feature.

import { upgrade, currentUser, authMode, org, tier, baseTier } from "../auth.js";
import { pageSignal } from "../router.js";
import { esc } from "../format.js";
import { PRO_FEATURES, featureFromHash, proBadge } from "../paywall.js";

const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

// The order the benefit grid lists the gated features.
const FEATURE_ORDER = ["charts", "alerts", "myspace"];

const ICON = {
  charts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l3-3 3 2 4-5"/></svg>`,
  alerts: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
  myspace: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>`,
};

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

export function render(el, params = {}) {
  const featureKey = (params && params.feature) || featureFromHash();
  const focus = featureKey && PRO_FEATURES[featureKey];
  const user = currentUser();
  const o = org();
  const managed = !!o && tier() === "pro" && baseTier() === "free"; // Pro from a Desk org, not an individual trial

  const headline = focus ? `${focus.title} is a Pro feature.` : "Everything on your desk, unlocked.";
  const lede = focus
    ? `${focus.blurb} It's part of Sheaf Pro, alongside advanced charting, price alerts and your My Space desk.`
    : "Sheaf Pro turns the terminal into a working desk — advanced charting, price alerts, and My Space, the free-form desk you arrange like a trading floor.";

  el.innerHTML = `
    <section class="upgrade-hero" aria-label="Sheaf Pro">
      <span class="microlabel">Sheaf ${proBadge()}</span>
      <h1>${esc(headline)}</h1>
      <p class="lede">${esc(lede)}</p>

      <div class="pw-grid">
        ${FEATURE_ORDER.map((k) => featureCard(k, k === featureKey)).join("")}
      </div>

      ${managed
        ? `<div class="upgrade-managed" role="note">
             <p>Your Pro access is included with <b>${esc(o.name)}</b> (Desk). Manage it in the Organization console.</p>
             <a class="btn-gold" href="#/org">Organization console</a>
           </div>`
        : `<div class="pw-pay">
             <p class="pw-pay-price">Pro — <b>$29/mo</b> · start a free trial, no card</p>
             <button type="button" class="btn-gold" id="start-trial">Start free Pro trial</button>
             <p class="upgrade-fine">Demo product: billing isn't wired up yet, so the trial flips your account to
             Pro immediately${user ? ` · signed in as ${esc(user.email)}` : ""}${authMode() === "demo" ? " · OFFLINE DEMO" : ""}.
             No card, no charge.</p>
           </div>`}
    </section>`;

  el.querySelector("#start-trial")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "Unlocking…";
    try {
      await upgrade();          // gf:auth fires → navigate() → myspace renders
      location.hash = "#/myspace";
    } catch {
      btn.disabled = false;
      btn.textContent = "Start free Pro trial";
    }
  }, { signal: pageSignal() });
}
