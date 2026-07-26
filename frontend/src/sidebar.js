// Primary navigation SIDEBAR — the app shell's left rail (replaces the old topbar
// Menu dropdown + account chip). A vanilla port of the pasted Aceternity sidebar:
// a collapsed icon rail that HOVER-EXPANDS to labels (CSS width transition — no
// framer-motion), a full-height brand→nav→account column, and an off-canvas
// drawer on mobile. Logged-out shows a sign-in prompt; logged-in shows the pages
// + an account menu. Repaints on gf:auth; the router's markNav() lights the
// active link. Named single-line imports/exports — the share bundler requires it.

import { PAGES } from "./nav.js";
import { isLoggedIn, currentUser, authMode, tier, baseTier, org, logout, downgrade, trialActive, trialDaysLeft, subscribed } from "./auth.js";
import { openAuthModal } from "./authmodal.js";
import { esc } from "./format.js";
import { proBadge, openUpgradeDialog } from "./paywall.js";
import { dropdown } from "./topbar.js";

const SIGNIN_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/></svg>`;
const TAG_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12l-8 8-9-9V4h7z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>`;

export function initSidebar() {
  const nav = document.getElementById("gf-sb-nav");
  const foot = document.getElementById("gf-sb-foot");
  const sidebar = document.getElementById("gf-sidebar");
  const burger = document.getElementById("gf-burger");
  const scrim = document.getElementById("gf-scrim");
  if (!nav || !foot || !sidebar) return;

  /* ---------- nav links ---------- */
  function paintNav() {
    if (!isLoggedIn()) {
      nav.innerHTML = `<button type="button" class="gf-sb-link" data-auth="signin"><span class="gf-sb-ico">${SIGNIN_ICON}</span><span class="gf-sb-label">Sign in to navigate</span></button>`;
      return;
    }
    const page = document.documentElement.dataset.page;
    const active = page === "contract" ? "markets" : page;
    nav.innerHTML = PAGES.map((p) => `
      <a class="gf-sb-link" href="${esc(p.hash)}" data-route="${esc(p.route)}"${p.route === active ? ' aria-current="page"' : ""} title="${esc(p.label)}">
        <span class="gf-sb-ico">${/* safe: fixed in-repo svg from nav.js PAGES */ p.icon}</span>
        <span class="gf-sb-label">${esc(p.label)}</span>
        ${p.pro ? `<span class="gf-sb-pro gf-sb-label">${proBadge()}</span>` : ""}
      </a>`).join("");
  }

  /* ---------- account foot (moved from topbar) ---------- */
  function paintFoot() {
    if (!isLoggedIn()) {
      foot.innerHTML = `
        <button type="button" class="gf-sb-link" data-acct="pricing"><span class="gf-sb-ico">${TAG_ICON}</span><span class="gf-sb-label">Pricing</span></button>
        <button type="button" class="gf-sb-link gf-sb-signin" data-acct="signin"><span class="gf-sb-ico">${SIGNIN_ICON}</span><span class="gf-sb-label">Sign in / Log in</span></button>`;
      return;
    }
    const u = currentUser();
    const initials = esc((u.name || u.email).slice(0, 2).toUpperCase());
    const eff = tier(), base = baseTier();
    // Pro via a Desk org — which requires an ORG, not merely the shape
    // "effective pro over a free base tier". A paid subscriber has exactly that
    // shape too (F4 resolves subscriptions at read time and never writes
    // users.tier), so inferring from the tiers alone told every paying customer
    // their Pro came from an organization they are not in.
    const deskPro = !!org() && eff === "pro" && base === "free" && !subscribed();
    const onTrial = trialActive();
    const paid = subscribed();
    // Chip follows the EFFECTIVE tier (an expired trial reads FREE even though
    // users.tier still says pro); an active trial wears its countdown. A paid
    // plan is checked BEFORE the trial: subscribing mid-trial leaves the trial
    // dates on the account, and counting down at someone who has already paid
    // reads as though their access is about to end.
    const chip = deskPro ? "PRO · DESK" : paid ? "PRO" : onTrial ? `PRO · trial · ${esc(trialDaysLeft())}d left` : esc(eff.toUpperCase());
    const chipClass = eff === "pro" ? "pro" : "free";
    foot.innerHTML = `
      <button type="button" class="gf-sb-acct" id="gf-acct-btn" aria-haspopup="menu" aria-expanded="false" aria-label="Account menu">
        <span class="gf-sb-avatar" aria-hidden="true">${initials}</span>
        <span class="gf-sb-label gf-sb-acct-meta">
          <span class="gf-sb-acct-name">${esc(u.name || u.email.split("@")[0])}</span>
          <span class="gf-sb-acct-tier ${chipClass}">${chip}</span>
        </span>
      </button>
      <div class="menu-pop gf-acct-pop" id="gf-acct-pop" role="menu" hidden>
        <div class="acct-head">
          ${u.name ? `<span class="acct-name">${esc(u.name)}</span>` : ""}
          <span class="acct-email">${esc(u.email)}</span>
          <span class="acct-tier ${chipClass}">${chip}</span>
          ${authMode() === "demo" ? `<span class="microlabel">OFFLINE DEMO — sign-in simulated</span>` : ""}
        </div>
        <a href="#/account" role="menuitem">Manage account</a>
        ${org() ? `<a href="#/org" role="menuitem">Organization</a>` : ""}
        ${eff === "free"
          ? `<button type="button" role="menuitem" data-acct="upgrade">Upgrade to Pro${proBadge()}</button>`
          : deskPro
            ? `<div class="acct-proline">Pro · included with ${esc(org()?.name ?? "your organization")}</div>`
            : subscribed()
              ? `<div class="acct-proline">Pro · paid plan</div>
                 <a href="#/account" role="menuitem">Manage billing</a>`
              : onTrial
              ? `<div class="acct-proline">Pro trial — ${esc(trialDaysLeft())}d left</div>
                 <button type="button" role="menuitem" data-acct="cancel">Cancel Pro trial</button>`
              : `<div class="acct-proline">Pro active</div>
                 <button type="button" role="menuitem" data-acct="cancel">Cancel Pro</button>`}
        <button type="button" role="menuitem" data-acct="logout">Log out</button>
      </div>`;
    dropdown(foot.querySelector("#gf-acct-btn"), foot.querySelector("#gf-acct-pop"));
  }

  /* ---------- account / auth actions (delegated) ---------- */
  const onAcct = (ev) => {
    const t = ev.target.closest("[data-acct], [data-auth]");
    if (!t) return;
    if (t.dataset.auth === "signin" || t.dataset.acct === "signin") openAuthModal({ mode: "signin" });
    else if (t.dataset.acct === "upgrade") openUpgradeDialog();
    else if (t.dataset.acct === "cancel") downgrade();
    else if (t.dataset.acct === "logout") logout();
    else if (t.dataset.acct === "pricing") document.getElementById("pricing")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  nav.addEventListener("click", onAcct);
  foot.addEventListener("click", onAcct);

  /* ---------- mobile drawer ---------- */
  const openDrawer = () => { sidebar.classList.add("open"); scrim?.classList.add("show"); burger?.setAttribute("aria-expanded", "true"); };
  const closeDrawer = () => { sidebar.classList.remove("open"); scrim?.classList.remove("show"); burger?.setAttribute("aria-expanded", "false"); };
  burger?.addEventListener("click", () => (sidebar.classList.contains("open") ? closeDrawer() : openDrawer()));
  scrim?.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && sidebar.classList.contains("open")) closeDrawer(); });
  // Selecting a page (or brand) closes the drawer on mobile.
  sidebar.addEventListener("click", (ev) => { if (ev.target.closest("a[href]")) closeDrawer(); });

  window.addEventListener("gf:auth", () => { paintNav(); paintFoot(); }); // safe: boot singleton — initSidebar runs once, after bootAuth (B1 review)
  paintNav();
  paintFoot();
}
