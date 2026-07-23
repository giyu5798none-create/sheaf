// Auth modal — vanilla port of the pasted React "modern-login-signup"
// component: fullscreen black overlay, dot-matrix canvas reveal, vignette,
// centered dark card with sign-in/sign-up toggle, email+password (password
// added to both modes — the source component was email-only; real auth needs
// it), social buttons kept as "coming soon". Focus trap / inert / Esc follow
// the gate.js mechanics.

import { login, signup, authMode } from "./auth.js";
import { mountDotMatrix } from "./dotmatrix.js";
import { registerOverlay } from "./overlays.js";

const GOOGLE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>`;

let openCtrl = null;

export function openAuthModal({ mode = "signin" } = {}) {
  if (openCtrl) return; // already open
  const app = document.querySelector(".app");
  openCtrl = new AbortController();
  const { signal } = openCtrl;
  let cur = mode;

  const overlay = document.createElement("div");
  overlay.className = "authmodal";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Sign in to Sheaf");
  overlay.innerHTML = `
    <canvas class="am-canvas" aria-hidden="true"></canvas>
    <div class="am-vignette" aria-hidden="true"></div>
    <div class="am-card">
      <button type="button" class="am-close" aria-label="Close">×</button>
      <div class="am-logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 21V9"/><path d="M12 9c0-3 2.2-5 5-5 0 3-2.2 5-5 5Z"/><path d="M12 13c0-3-2.2-5-5-5 0 3 2.2 5 5 5Z"/><path d="M12 17c0-3 2.2-5 5-5 0 3-2.2 5-5 5Z"/></svg>
      </div>
      <h1 class="am-title"></h1>
      <p class="am-sub"></p>
      <form class="am-form" novalidate>
        <input class="am-input" name="email" type="email" placeholder="name@work-email.com" autocomplete="email" required />
        <input class="am-input" name="password" type="password" placeholder="Password (8+ characters)" autocomplete="current-password" required minlength="8" />
        <p class="am-error" role="alert" hidden></p>
        <button type="submit" class="am-primary"></button>
      </form>
      <div class="am-divider" aria-hidden="true"></div>
      <button type="button" class="am-social" data-social="Google">${GOOGLE}<span>Continue with Google</span></button>
      <p class="am-switch"></p>
      <p class="am-foot">Demo product — accounts are stored locally on this machine.<br/>
        No real payments, no data leaves your computer.</p>
    </div>`;
  document.body.appendChild(overlay);
  app?.setAttribute("inert", "");
  document.body.style.overflow = "hidden";
  // Register with the router so navigation is a close path too (BUG-2).
  const deregisterOverlay = registerOverlay(teardown);

  const canvas = overlay.querySelector(".am-canvas");
  const form = overlay.querySelector(".am-form");
  const emailEl = form.elements.email;
  const pwEl = form.elements.password;
  const errEl = overlay.querySelector(".am-error");
  const primary = overlay.querySelector(".am-primary");

  mountDotMatrix(canvas, { signal });

  function paint() {
    const signin = cur === "signin";
    overlay.querySelector(".am-title").textContent = signin ? "Sign in to Sheaf" : "Create your Sheaf account";
    overlay.querySelector(".am-sub").textContent = signin
      ? "Your terminal, your desk, your markets."
      : "Free account — full market terminal, news, and field weather.";
    primary.textContent = signin ? "Continue with Email" : "Sign Up with Email";
    pwEl.setAttribute("autocomplete", signin ? "current-password" : "new-password");
    overlay.querySelector(".am-switch").innerHTML = signin
      ? `Don't have an account? <button type="button" class="am-link" data-switch="signup">Sign Up</button>`
      : `Already have an account? <button type="button" class="am-link" data-switch="signin">Sign In</button>`;
    errEl.hidden = true;
  }
  paint();

  function fail(msg) {
    errEl.textContent = msg;
    errEl.hidden = false;
  }

  function teardown() {
    if (!openCtrl) return;              // idempotent (registry may also call this)
    openCtrl.abort();
    openCtrl = null;
    deregisterOverlay();
    overlay.remove();
    app?.removeAttribute("inert");
    document.body.style.overflow = "";
  }

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const email = emailEl.value.trim();
    const pw = pwEl.value;
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Enter a valid email address.");
    if (pw.length < 8) return fail("Password must be at least 8 characters.");
    primary.disabled = true;
    primary.textContent = "…";
    try {
      const res = cur === "signin" ? await login(email, pw) : await signup(email, pw);
      if (res.demo) {
        // brief honest interstitial, then proceed (file:// bundle / ?demo=1
        // preview only — nothing was sent to a server)
        fail("Offline demo — sign-in simulated locally; nothing was sent to a server.");
        errEl.classList.add("am-error-demo");
        setTimeout(teardown, 1400);
      } else {
        teardown();
      }
    } catch (e) {
      primary.disabled = false;
      paint();
      // Server copy is deliberately uniform (no account enumeration): signup
      // failures come back 400 "unable to create an account with these
      // details". Re-case it for the form and add generic, non-leaking advice.
      // No .status = network failure / timeout — the backend was never
      // reached; say so instead of demo-degrading (C5).
      fail(e.status === 401 ? "Invalid email or password."
        : e.status === 429 ? "Too many attempts — wait about 15 minutes, then try again."
        : e.status === 400 && cur === "signup" ? "Unable to create an account with these details. If you already have an account, try signing in."
        : !e.status ? "Can't reach Sheaf — check that the backend is running, then try again."
        : e.message || "Something went wrong.");
    }
  }, { signal });

  overlay.addEventListener("click", (ev) => {
    const sw = ev.target.closest("[data-switch]");
    if (sw) { cur = sw.dataset.switch; primary.disabled = false; paint(); emailEl.focus(); return; }
    const social = ev.target.closest(".am-social");
    if (social) {
      const label = social.querySelector("span");
      const orig = label.textContent;
      label.textContent = "Coming soon";
      setTimeout(() => { label.textContent = orig; }, 1500);
      return;
    }
    if (ev.target.closest(".am-close") || ev.target === overlay) teardown();
  }, { signal });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); teardown(); return; }
    if (ev.key === "Tab") {
      // trap focus inside the card
      const focusables = [...overlay.querySelectorAll("button, input, [tabindex]")].filter((n) => !n.disabled);
      const i = focusables.indexOf(document.activeElement);
      let next = i + (ev.shiftKey ? -1 : 1);
      if (i === -1 || next >= focusables.length) next = 0;
      if (next < 0) next = focusables.length - 1;
      ev.preventDefault();
      focusables[next].focus();
    }
  }, { signal });

  emailEl.focus({ preventScroll: true });
}
