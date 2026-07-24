// Opening gate — "SESSION OPEN". A full-screen pre-open hero shown once per
// browser session: rotating dot globe (globe.js, ported from a React
// DotGlobeHero component), badge + gradient headline + lede, an OPEN SESSION
// CTA that is live from first paint, and a zoom-through exit into the app.
// The "armed" glow is a pure entrance flourish (timer / hover / focus / the
// press itself) — never a required second interaction. A setTimeout watchdog
// force-finishes the exit so completion never depends on rAF or CSS
// transitions actually painting (both freeze in backgrounded tabs).
//
// Invariants owned here: session gating, focus trap (cta ⇄ markets ⇄ skip),
// Esc, aria-modal + inert on the app, reduced-motion static variant, teardown.

import { bySymbol } from "./data.js";
import { esc, formatPrice } from "./format.js";
import { mountGlobe } from "./globe.js";
import { migrateKey } from "./storage.js";

const GATE_KEY = migrateKey(sessionStorage, "gate-seen");

export function shouldShowGate() {
  try { return sessionStorage.getItem(GATE_KEY) !== "1"; } catch { return true; }
}

function markGateSeen() {
  try { sessionStorage.setItem(GATE_KEY, "1"); } catch { /* private mode */ }
}

const QUOTE_SYMS = ["ZW", "ZC", "ZS", "CL", "GC", "ES"];
const ARM_AT = 1250;      // arm flourish once the CTA entrance animation lands
const WATCHDOG_MS = 1200; // force-finish the exit even if no frame ever paints

const fmtClock = () => {
  const now = new Date();
  const base = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", hour12: false,
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(now);
  return `${base}.${String(now.getMilliseconds()).padStart(3, "0")} CT`;
};

const sessionId = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `GF-${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-A`;
};

function bell() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const strike = (freq, gain) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.value = freq;
      g.gain.setValueAtTime(gain, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.5);
      osc.connect(g).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.55);
    };
    strike(1560, 0.05);
    strike(2340, 0.028);
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch { /* audio is garnish */ }
}

export function mountGate() {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const app = document.querySelector(".app");
  const timers = [];
  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const ctrl = new AbortController();
  const { signal } = ctrl;

  const gate = document.createElement("div");
  gate.className = "gate";
  gate.setAttribute("role", "dialog");
  gate.setAttribute("aria-modal", "true");
  gate.setAttribute("aria-label", "Sheaf — press Enter to open the session");
  gate.innerHTML = `
    <canvas class="gate-canvas" aria-hidden="true"></canvas>
    <div class="gate-blob gate-blob-a" aria-hidden="true"></div>
    <div class="gate-blob gate-blob-b" aria-hidden="true"></div>
    <div class="gate-vignette" aria-hidden="true"></div>

    <header class="gate-chrome gate-top">
      <span class="gate-wordmark">SHEAF ▸ TERMINAL v2.4</span>
      <span class="gate-clock" aria-hidden="true">${esc(fmtClock())}</span>
    </header>

    <div class="gate-hero">
      <p class="gate-badge"><i class="gb-dot" aria-hidden="true"></i>GLOBAL GRAIN NETWORK<i class="gb-dot gb-dot-2" aria-hidden="true"></i></p>
      <h1 class="gate-hl">
        <span class="gate-hl-light">Follow</span>
        <span class="gate-hl-main" data-text="the Grain">the Grain<i class="gate-hl-underline" aria-hidden="true"></i></span>
      </h1>
      <p class="gate-lede">Live-tracked grain markets across six continents —
        <span class="gate-lede-pill">futures, cash, weather &amp; freight</span> in one terminal.</p>
      <p class="gate-lede-sub">Prices tick. Ships load. Weather turns. Watch it move.</p>
      <div class="gate-actions">
        <button type="button" class="gate-cta" aria-describedby="gate-sub">
          <i class="gate-cta-shine" aria-hidden="true"></i>
          <span>OPEN SESSION</span>
          <svg class="cta-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
          <kbd>⏎</kbd>
        </button>
        <button type="button" class="gate-cta-ghost">
          <svg class="cta-zap" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
          <span>VIEW MARKETS</span>
        </button>
      </div>
      <p class="gate-sub" id="gate-sub">CME GLOBEX · PRE-OPEN</p>
    </div>
    <p class="visually-hidden" role="status" aria-live="polite" data-gate-announce></p>

    <footer class="gate-chrome gate-bottom">
      <div class="gate-quotes" aria-hidden="true">
        ${QUOTE_SYMS.map((s) => {
          const c = bySymbol(s);
          return `<span class="gq" data-gq="${esc(s)}"><b>${esc(c.symbol)}</b> ${c.month ? esc(c.month.replace(" ", "").toUpperCase()) + " " : ""}${formatPrice(c, c.prevSettle)} <i class="gq-tag">IND</i></span>`;
        }).join("")}
      </div>
      <button type="button" class="gate-skip">SKIP ▸</button>
    </footer>`;
  document.body.appendChild(gate);
  markGateSeen(); // a mid-gate reload still counts as seen

  app.setAttribute("inert", "");
  app.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "hidden";

  const cta = gate.querySelector(".gate-cta");
  const ctaGhost = gate.querySelector(".gate-cta-ghost");
  const sub = gate.querySelector(".gate-sub");
  const announce = gate.querySelector("[data-gate-announce]");
  const skipBtn = gate.querySelector(".gate-skip");
  const clockEl = gate.querySelector(".gate-clock");

  const globe = mountGlobe(gate.querySelector(".gate-canvas"), { signal, speed: 0.004 });

  const clockTimer = setInterval(() => { clockEl.textContent = fmtClock(); }, 47);
  timers.push(clockTimer);

  let armedVisual = false, opening = false, toMarkets = false, done = false;

  // Arm is a PURE VISUAL FLOURISH — the CTA is actionable from first paint.
  // It fires on the entrance timer, on hover/focus (reaching for the button
  // lights it up), or as the first beat of press() itself. Never a gate.
  function arm() {
    if (armedVisual) return;
    armedVisual = true;
    cta.classList.add("armed");
    gate.querySelector(".gate-quotes").classList.add("show");
    if (!opening) {
      sub.textContent = "READY — ENTER TO OPEN · ESC TO SKIP";
      announce.textContent = "Terminal connected. Press Enter to open the session.";
    }
  }

  // ONE interaction opens: the first click on the CTA (or Enter anywhere)
  // starts the open sequence immediately — no arm-then-press two-step.
  function press() {
    if (opening) return;
    opening = true;
    arm(); // flourish and press ride the same interaction
    cta.classList.add("pressed");
    if (!reduced) bell();
    if (toMarkets) location.hash = "#/markets";
    // Colour-only flourish: these quotes are fixture prevSettle values rendered
    // once and never updated, so they stay tagged IND. (They used to flip to
    // "LIVE" on press — a data claim the gate has no feed to back.)
    gate.querySelectorAll(".gq-tag").forEach((t) => t.classList.add("live"));
    sub.textContent = `SESSION OPEN · ${sessionId()}`;
    globe.open();
    announce.textContent = "Session open. Entering Sheaf.";

    if (reduced) {
      gate.classList.add("gate-skip-out");
      later(teardown, 220);
    } else {
      later(() => gate.classList.add("gate-out"), 150);
      later(teardown, 1050);
    }
    // Watchdog: the exit look is CSS transitions + the globe's rAF loop, but
    // COMPLETION must never depend on frames painting — rAF freezes in
    // backgrounded tabs. This independent timeout force-finishes (teardown is
    // idempotent via `done`): gate DOM removed, scroll/inert restored,
    // gate-seen marked — whichever path lands first wins exactly once.
    later(teardown, WATCHDOG_MS);
  }

  function pressMarkets() {
    toMarkets = true;
    press();
  }

  function skip() {
    if (opening) return;
    opening = true;
    gate.classList.add("gate-skip-out");
    later(teardown, 200);
    later(teardown, WATCHDOG_MS); // same watchdog guarantee as press()
  }

  function teardown() {
    if (done) return; // normal path and watchdog both land here
    done = true;
    markGateSeen(); // belt & braces — also marked at mount
    ctrl.abort();
    timers.forEach(clearTimeout);
    clearInterval(clockTimer);
    gate.remove();
    app.removeAttribute("inert");
    app.removeAttribute("aria-hidden");
    document.body.style.overflow = "";
    document.getElementById("view")?.focus({ preventScroll: true });
  }

  /* Arm flourish: entrance timer, or earlier if the user reaches for the CTA
     (reduced motion: no entrance, armed now) */
  if (reduced) arm();
  else later(arm, ARM_AT);
  cta.addEventListener("pointerenter", arm, { signal });

  /* Input */
  cta.addEventListener("click", press, { signal });
  ctaGhost.addEventListener("click", pressMarkets, { signal });
  skipBtn.addEventListener("click", skip, { signal });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); skip(); return; }
    if (ev.key === "Enter" && !ev.repeat) {
      ev.preventDefault();
      if (document.activeElement === skipBtn) skip();
      else if (document.activeElement === ctaGhost) pressMarkets();
      else press();
      return;
    }
    if (ev.key === "Tab") {
      // trap: cta → markets → skip → cta (reverse with shift)
      ev.preventDefault();
      const order = [cta, ctaGhost, skipBtn];
      const i = order.indexOf(document.activeElement);
      const next = order[(i + (ev.shiftKey ? -1 : 1) + order.length) % order.length];
      next.focus();
    }
  }, { signal });

  cta.focus({ preventScroll: true });
  // Focus-arm is wired AFTER the initial programmatic focus so the flourish
  // rides the entrance timer unless the user tabs back to the CTA first.
  cta.addEventListener("focus", arm, { signal });
}
