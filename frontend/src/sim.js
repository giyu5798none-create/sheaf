// Simulated tick engine — the loops that move the tape. Purely cosmetic —
// pages listen for "gf:tick" and flash the cells they own; the live pipeline
// replaces this with a websocket/poll feed. All state it mutates lives in
// store.js (contracts rows), gated by sessions.js sessionOpen().

import { contracts, liveSymbols, repairQuote } from "./store.js";
import { sessionOpen } from "./sessions.js";

/* ---------- PRO micro-ticks (labeled preview — simulated microstructure) ----------
   A 300ms beat that makes the tape feel split-second for Pro accounts.
   INTEGRITY RULES: live symbols oscillate ±1–2 ticks CLAMPED to liveAnchor±3
   (the anchor is the last REAL delayed print, recorded by live.js); prevSettle,
   history, dayHigh/dayLow are NEVER touched, and every real poll overwrites
   `last` with truth — so the oscillation reverts by construction and nothing
   derived is poisoned. Sim symbols just tick faster via the normal step. */

let microTimer = null;
export function microTicksOn() { return !!microTimer; }

export function setMicroTicks(on) {
  if (on === !!microTimer) return;
  if (!on) { clearInterval(microTimer); microTimer = null; return; }
  microTimer = setInterval(() => {
    const n = 2 + Math.floor(Math.random() * 3); // 2–4 contracts per beat
    for (let i = 0; i < n; i++) {
      const c = contracts[Math.floor(Math.random() * contracts.length)];
      // Session-closed honesty: a closed market prints nothing — sim symbols
      // stop walking AND live symbols' preview jitter pauses (the liveAnchor
      // stays; a still board over a settled print is the correct picture).
      if (!sessionOpen(c.category)) continue;
      let step;
      if (liveSymbols.has(c.symbol)) {
        step = (Math.random() < 0.5 ? -1 : 1) * c.tick * (1 + Math.floor(Math.random() * 2));
        const anchor = c.liveAnchor != null ? c.liveAnchor : c.last;
        let lo = anchor - 3 * c.tick, hi = anchor + 3 * c.tick;
        // Never print outside the REAL session range: jitter is clamped to
        // [dayLow, dayHigh] too (anchor is inside it after hydration repair).
        if (lo < c.dayLow) lo = c.dayLow;
        if (hi > c.dayHigh) hi = c.dayHigh;
        c.last = +Math.min(hi, Math.max(lo, c.last + step)).toFixed(6);
        repairQuote(c); // chg/pct on the settle basis; range untouched by construction
        // no history push, no high/low move — preview jitter only
      } else {
        step = simStep(c);
      }
      window.dispatchEvent(new CustomEvent("gf:tick", { detail: { symbol: c.symbol, dir: step > 0 ? "up" : "down" } }));
    }
  }, 300);
}

/* ---------- Simulated live ticks ---------- */
// Every few seconds nudge 1–2 contracts by a tick or two and announce it.

// One simulated tick applied to contract c (shared by the 4s loop and the
// PRO micro-tick beat). The walk is tethered to a per-category limit-move
// band around prevSettle (capPct, baked at load): a step that would leave the
// band BOUNCES back toward settle instead of pinning at the edge, so the tape
// keeps moving without ever exceeding a plausible daily move.
function simStep(c) {
  let step = (Math.random() < 0.5 ? -1 : 1) * c.tick * (1 + Math.floor(Math.random() * 2));
  const cap = Math.abs(c.prevSettle) * c.capPct;
  if (Math.abs(c.last + step - c.prevSettle) > cap) {
    step = (c.last + step > c.prevSettle ? -1 : 1) * Math.abs(step); // reflect toward settle
  }
  c.last = +(c.last + step).toFixed(4);
  c.history.push(c.last);
  if (c.history.length > 30) c.history.shift();
  repairQuote(c); // widen high/low to include last + recompute chg/pct
  return step;
}

let ticking = false;
export function startTicks(intervalMs = 4000) {
  if (ticking) return;
  ticking = true;
  setInterval(() => {
    // Session gate: only sim symbols whose exchange is OPEN keep walking —
    // closed markets sit still at their settled state (honest; the countdown
    // chips already tell the user when trade resumes).
    const simulated = contracts.filter((c) => !liveSymbols.has(c.symbol) && sessionOpen(c.category));
    if (!simulated.length) return; // everything is live or closed — nothing to simulate
    const n = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < n; i++) {
      const c = simulated[Math.floor(Math.random() * simulated.length)];
      const step = simStep(c);
      window.dispatchEvent(new CustomEvent("gf:tick", { detail: { symbol: c.symbol, dir: step > 0 ? "up" : "down" } }));
    }
  }, intervalMs);
}
