// Pre-login landing. This page is only reachable logged OUT (the router guard
// bounces authenticated users to #/markets), so every CTA funnels into the
// auth modal — JOIN opens sign-up, Sign in opens sign-in. The cinematic hero,
// count-ups, and glow cards survive from the original home page.

import { contracts, bySymbol, reportCalendar, regions } from "../data.js";
import { esc, formatPrice, formatPct, direction, arrowSvg } from "../format.js";
import { sessionInfo } from "../components.js";
import { pageSignal } from "../router.js";
import { mountFieldPulse } from "../fieldpulse.js";
import { mountGlow } from "../glow.js";
import { openAuthModal } from "../authmodal.js";

const CHECK = `<span class="pb-ico pb-yes" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>`;
const CROSS = `<span class="pb-ico pb-no" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></span>`;

// Pricing tiers. Ported from the "dark-gradient-pricing" shadcn component.
// These are the PRODUCT's published prices, shown to logged-out visitors — the
// CTAs funnel into sign-up, and paid checkout lives behind the account on
// #/upgrade (which is also the only page that knows whether this deployment has
// Stripe keys). Desk/Enterprise remain contact-only and genuinely unbilled.
const TIERS = [
  {
    tier: "Free", price: "$0/mo", bestFor: "One grain, in full depth, forever.", cta: "Get started free", join: true,
    benefits: [
      [true, "Grain Radar — your pinned grain's five factors, free forever"],
      [true, "Every grain's posture, band & flips"],
      [true, "Delayed board & basic charts on 50+ instruments"],
      [true, "News & calendar, weather & crop condition"],
      [false, "All 8 grains in full factor depth"],
      [false, "Positioning, S&D, screener & hedging desks"],
    ],
  },
  {
    tier: "Pro", price: "$49/mo", bestFor: "For the working trader.", cta: "Start free trial", featured: true,
    benefits: [
      [true, "Everything in Free"],
      [true, "All 8 grains — full factors & posture history"],
      [true, "Positioning, S&D, screener & hedging desks"],
      [true, "Advanced charts & price alerts"],
      [true, "My Space — your draggable pro desk"],
      [false, "Licensed real-time exchange data (soon)"],
    ],
  },
  {
    // Per SEAT per MONTH. It read "/yr" until 2026-07-27, which priced a
    // 5-seat team at $395/yr against $588 for one Pro subscription — the team
    // tier undercutting the individual tier it is a superset of.
    tier: "Desk", price: "$79/seat/mo", bestFor: "For the trading team — 5+ seats, billed annually.", cta: "Talk to the desk", contact: true,
    benefits: [
      [true, "Everything in Pro, per seat"],
      [true, "Shared org watchlist"],
      [true, "Shared desk templates"],
      [true, "Roles & invite codes"],
      [true, "Org admin console"],
      [false, "SSO & licensed real-time (Enterprise)"],
    ],
  },
];

function priceCard(t) {
  return `
    <article class="price-card${t.featured ? " featured" : ""}" aria-label="${esc(t.tier)} plan">
      ${t.featured ? `<span class="price-flag">MOST POPULAR</span>` : ""}
      <div class="price-head">
        <span class="price-tier">${esc(t.tier)}</span>
        <span class="price-amount">${esc(t.price)}</span>
        <span class="price-for">${esc(t.bestFor)}</span>
      </div>
      <ul class="price-benefits">
        ${t.benefits.map(([ok, text]) => `<li>${ok ? CHECK : CROSS}<span>${esc(text)}</span></li>`).join("")}
      </ul>
      <button type="button" class="price-cta${t.featured ? " primary" : ""}" ${t.contact ? 'data-contact' : t.join ? 'data-join' : 'data-demo'}>${esc(t.cta)}</button>
    </article>`;
}

const ICONS = {
  board: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/></svg>`,
  news: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h13v14H4z"/><path d="M17 8h3v11H6"/><path d="M7 9h7M7 12h7M7 15h4"/></svg>`,
  weather: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19a4.5 4.5 0 1 0-.4-8.98A6 6 0 1 0 6 16.5"/><path d="M8 19h.01M12 21h.01M16 21h.01"/></svg>`,
  myspace: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="8" height="10" rx="1.5"/><rect x="13" y="3" width="8" height="6" rx="1.5"/><rect x="13" y="11" width="8" height="10" rx="1.5"/><rect x="3" y="15" width="8" height="6" rx="1.5"/></svg>`,
  arrow: `<svg class="d-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>`,
};

function untilShort(when, now = new Date()) {
  const ms = when - now;
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((ms % 3600000) / 60000);
  return `${h}h ${m}m`;
}

export function render(el) {
  const zc = bySymbol("ZC");
  const zcDir = direction(zc.chg);
  const sessions = sessionInfo();
  const nextReport = reportCalendar()[0];
  const topMover = [...contracts].sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))[0];
  const tmDir = direction(topMover.chg);
  const stressed = [...regions].sort((a, b) => a.ndvi - b.ndvi)[0];
  const today = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });

  el.innerHTML = `
    <section class="cine-hero" aria-label="Sheaf">
      <canvas id="field" aria-hidden="true"></canvas>
      <div class="ch-content">
        <span class="microlabel">${today} · The grain desk</span>
        <h1>
          <span class="line"><span>Every market that</span></span>
          <span class="line"><span>moves <em>the harvest.</em></span></span>
        </h1>
        <p class="lede">Grains to crude, gold to the dollar — 40+ instruments on one tape,
        beside field weather, crop condition, and the report clock that sets the day.</p>
        <div class="hero-cta">
          <button type="button" class="btn-gold" data-join>JOIN — it's free ${ICONS.board}</button>
          <button type="button" class="btn-ghost" data-signin>Sign in</button>
        </div>
        <div class="brief" role="list" aria-label="Session brief">
          ${sessions.map((s) => `
          <div class="brief-item" role="listitem">
            <span class="b-label">${esc(s.name)} session</span>
            <span class="b-val">${s.open ? "Open" : "Closed"} · ${esc(s.label)}</span>
          </div>`).join("")}
          <div class="brief-item" role="listitem" data-home-corn>
            <span class="b-label">Corn · Dec 26</span>
            <span class="b-val ${zcDir}">${formatPrice(zc, zc.last)} · ${formatPct(zc.pct)}</span>
          </div>
        </div>
      </div>
      <span class="scroll-cue">Scroll
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14m-6-6 6 6 6-6"/></svg>
      </span>
    </section>

    <div class="strip-outline" aria-hidden="true">
      <div class="strip-row" data-drift="-1">CORN · <b>CRUDE</b> · GOLD · COFFEE · <b>CATTLE</b> · WHEAT · SUGAR · <b>S&P</b> · DOLLAR&nbsp;</div>
      <div class="strip-row" data-drift="1">CHICAGO · <b>PARIS</b> · NYMEX · COMEX · <b>ICE</b> · GLOBEX · ODESA&nbsp;</div>
    </div>

    <section class="stats-cine" data-reveal aria-label="Coverage">
      <div class="stat-cine"><div class="n"><span data-count="40">0</span><em>+</em></div><div class="d">Instruments on the tape</div></div>
      <div class="stat-cine"><div class="n"><span data-count="8">0</span></div><div class="d">Venues · CBOT to ICE</div></div>
      <div class="stat-cine"><div class="n"><span data-count="8">0</span></div><div class="d">Growing regions watched</div></div>
      <div class="stat-cine"><div class="n"><span data-count="6">0</span></div><div class="d">Scheduled releases tracked</div></div>
    </section>

    <div class="section-head">
      <h2>Inside the terminal.</h2>
      <button type="button" class="linklike" data-join>Create your account →</button>
    </div>

    <div class="desk-grid" data-reveal>
      <a class="desk-card" href="#/markets" data-join>
        ${ICONS.arrow}
        <span class="d-icon">${ICONS.board}</span>
        <h2>Markets desk</h2>
        <p>The live board — futures, FX, spreads, cash prices, and the day-change map across every category.</p>
        <span class="d-stat">Top mover&nbsp;<b>${esc(topMover.symbol)}</b>
          <span class="${tmDir}" style="display:inline-flex;align-items:center;gap:3px">${arrowSvg(tmDir)}${formatPct(topMover.pct)}</span>
        </span>
      </a>
      <a class="desk-card" href="#/news" data-join>
        ${ICONS.arrow}
        <span class="d-icon">${ICONS.news}</span>
        <h2>Intelligence desk</h2>
        <p>Headlines tagged by commodity and impact, beside the report calendar that sets the clock.</p>
        <span class="d-stat">${esc(nextReport.name)}&nbsp;<b>in ${untilShort(nextReport.when)}</b></span>
      </a>
      <a class="desk-card" href="#/weather" data-join>
        ${ICONS.arrow}
        <span class="d-icon">${ICONS.weather}</span>
        <h2>Field desk</h2>
        <p>Real weather anomalies and crop condition across the regions that feed the board.</p>
        <span class="d-stat">Watching&nbsp;<b>${esc(stressed.name)}</b>&nbsp;<span class="down">${stressed.ndvi.toFixed(2)}× NDVI</span></span>
      </a>
      <a class="desk-card" href="#/myspace" data-join>
        ${ICONS.arrow}
        <span class="d-icon">${ICONS.myspace}</span>
        <h2>My Space <span class="pro-chip">PRO</span></h2>
        <p>Your own draggable desk with a split-second tape — the professional tier of the terminal.</p>
        <span class="d-stat">Build the desk your way</span>
      </a>
    </div>

    <section class="pricing-sec" id="pricing" data-reveal aria-label="Pricing">
      <div class="section-head section-head-center">
        <h2>Pricing.</h2>
        <p class="pricing-sub">Trade free. Upgrade when your desk needs the split-second tape.</p>
      </div>
      <div class="price-grid">
        ${TIERS.map(priceCard).join("")}
      </div>
      <div class="enterprise-strip">
        <p class="es-copy"><span class="es-tier">Enterprise</span> — SSO · licensed real-time exchange data · SLA · seat volume</p>
        <button type="button" class="price-cta es-cta" data-contact>Contact us</button>
      </div>
      <p class="price-fine" id="price-fine">Pro starts as a 14-day free trial — one per account, no card. Desk and Enterprise are contact-only for now.</p>
    </section>

    <section class="join-band" data-reveal>
      <h2>Open your session.</h2>
      <p>Free account · the full terminal, news, and field weather. No card, no catch.</p>
      <button type="button" class="btn-gold" data-join>JOIN Sheaf</button>
    </section>

    <section class="contact-sec" id="contact" data-reveal aria-label="Contact us">
      <div class="contact-info">
        <span class="microlabel">Contact us</span>
        <h2>Talk to the desk.</h2>
        <p>Questions, data requests, or a desk demo — we read everything.
        The terminal trades around the clock; so does the inbox.</p>
        <dl class="contact-rows">
          <div><dt>Email</dt><dd>desk@sheaf.app</dd></div>
          <div><dt>Desks</dt><dd>Chicago · Paris · Odesa</dd></div>
          <div><dt>Hours</dt><dd>Sun 17:00 – Fri 16:00 CT · market hours</dd></div>
        </dl>
        <div class="contact-social" aria-label="Social links">
          <a href="#" aria-label="X (Twitter)" data-social><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.9 1.15h3.68l-8.04 9.19L24 22.85h-7.41l-5.8-7.58-6.64 7.58H.47l8.6-9.83L0 1.15h7.59l5.24 6.93ZM17.61 20.64h2.04L6.49 3.24H4.3Z"/></svg></a>
          <a href="#" aria-label="LinkedIn" data-social><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.45 20.45h-3.56v-5.57c0-1.33-.03-3.04-1.85-3.04-1.86 0-2.14 1.45-2.14 2.94v5.67H9.34V9h3.41v1.56h.05a3.74 3.74 0 0 1 3.37-1.85c3.6 0 4.27 2.37 4.27 5.46ZM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13ZM7.12 20.45H3.55V9h3.57ZM22.22 0H1.77C.79 0 0 .77 0 1.72v20.55C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.72C24 .77 23.2 0 22.22 0Z"/></svg></a>
          <a href="#" aria-label="GitHub" data-social><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.477 2 12c0 4.42 2.865 8.166 6.839 9.489.5.092.682-.217.682-.482 0-.237-.008-.866-.013-1.699-2.782.603-3.369-1.34-3.369-1.34-.454-1.156-1.11-1.462-1.11-1.462-.908-.62.069-.608.069-.608 1.003.07 1.531 1.03 1.531 1.03.892 1.529 2.341 1.087 2.91.831.092-.646.35-1.086.636-1.336-2.22-.253-4.555-1.11-4.555-4.943 0-1.091.39-1.984 1.029-2.683-.103-.253-.446-1.27.098-2.647 0 0 .84-.269 2.75 1.025A9.578 9.578 0 0 1 12 6.836c.85.004 1.705.114 2.504.336 1.909-1.294 2.747-1.025 2.747-1.025.546 1.379.203 2.394.1 2.647.64.699 1.028 1.592 1.028 2.683 0 3.842-2.339 4.687-4.566 4.935.359.309.678.919.678 1.852 0 1.336-.012 2.415-.012 2.743 0 .267.18.577.688.48C19.138 20.161 22 16.416 22 12c0-5.523-4.477-10-10-10z"/></svg></a>
        </div>
      </div>
      <form class="contact-form" novalidate>
        <label class="visually-hidden" for="cf-name">Name</label>
        <input id="cf-name" type="text" placeholder="Your name" autocomplete="name" required />
        <label class="visually-hidden" for="cf-email">Email</label>
        <input id="cf-email" type="email" placeholder="you@work-email.com" autocomplete="email" required />
        <label class="visually-hidden" for="cf-msg">Message</label>
        <textarea id="cf-msg" rows="4" placeholder="What can the desk help with?" required></textarea>
        <button type="submit" class="btn-gold">Send message</button>
        <p class="contact-note" role="status" hidden>Demo build — the contact desk isn't connected to a mailbox yet.</p>
      </form>
    </section>`;

  const signal = pageSignal();
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* Every CTA funnels to the auth modal; demo-only pricing CTAs and social
     links point at the fine print instead of pretending to work. */
  el.addEventListener("click", (ev) => {
    const join = ev.target.closest("[data-join]");
    if (join) { ev.preventDefault(); openAuthModal({ mode: "signup" }); return; }
    const signin = ev.target.closest("[data-signin]");
    if (signin) { ev.preventDefault(); openAuthModal({ mode: "signin" }); return; }
    const contact = ev.target.closest("[data-contact]");
    if (contact) {
      ev.preventDefault();
      el.querySelector("#contact")?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      return;
    }
    if (ev.target.closest("[data-demo]") || ev.target.closest("[data-social]")) {
      ev.preventDefault();
      const fine = el.querySelector("#price-fine");
      if (fine && ev.target.closest("[data-demo]")) {
        fine.classList.remove("flash");
        void fine.offsetWidth;
        fine.classList.add("flash");
      }
    }
  }, { signal });

  /* Contact form — honest demo: nothing is sent anywhere */
  el.querySelector(".contact-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const note = el.querySelector(".contact-note");
    if (note) note.hidden = false;
  }, { signal });

  /* Canvas field */
  mountFieldPulse(el.querySelector("#field"), { signal });

  /* Pointer-chasing border glow on the feature cards */
  mountGlow([...el.querySelectorAll(".desk-card")], {
    proximity: 64, inactiveZone: 0.01, spread: 40, borderWidth: 2, signal,
  });

  /* Scroll-reveal */
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("inview"); io.unobserve(e.target); } });
  }, { threshold: 0.25 });
  el.querySelectorAll("[data-reveal]").forEach((s) => io.observe(s));
  signal?.addEventListener("abort", () => io.disconnect());

  /* Count-up stats */
  const cio = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      cio.unobserve(e.target);
      const target = +e.target.dataset.count;
      if (reduced) { e.target.textContent = target; return; }
      const t0 = performance.now();
      const dur = 1100;
      // rAF freezes when the tab is hidden — always land on the target
      const settle = setTimeout(() => { e.target.textContent = target; }, dur + 400);
      const step = (now) => {
        const p = Math.min(1, (now - t0) / dur);
        e.target.textContent = Math.round(target * (1 - Math.pow(1 - p, 3)));
        if (p < 1 && !signal?.aborted) requestAnimationFrame(step);
        else clearTimeout(settle);
      };
      requestAnimationFrame(step);
    });
  }, { threshold: 0.6 });
  el.querySelectorAll("[data-count]").forEach((n) => cio.observe(n));
  signal?.addEventListener("abort", () => cio.disconnect());

  /* Outline strip drifts with scroll */
  if (!reduced) {
    const rows = [...el.querySelectorAll(".strip-row")];
    let raf = 0;
    const drift = () => {
      raf = 0;
      const y = window.scrollY;
      rows.forEach((r) => {
        r.style.transform = `translateX(${(+r.dataset.drift) * (y * 0.22) - 60}px)`;
      });
    };
    window.addEventListener("scroll", () => { if (!raf) raf = requestAnimationFrame(drift); }, { passive: true, signal });
    drift();
  }

  /* Live corn quote in the brief */
  window.addEventListener("gf:tick", (ev) => {
    if (ev.detail.symbol !== "ZC") return;
    const slot = el.querySelector("[data-home-corn] .b-val");
    if (!slot) return;
    const dir = direction(zc.chg);
    slot.className = `b-val ${dir}`;
    slot.textContent = `${formatPrice(zc, zc.last)} · ${formatPct(zc.pct)}`;
  }, { signal });
}
