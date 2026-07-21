// GlowingEffect, ported to vanilla JS from the Aceternity React component:
// a conic border glow that chases the pointer around each card's edge.
// Same behavior as the original (inactive center zone, proximity activation,
// shortest-path angle tween with an expo ease); `motion/react`'s animate() is
// replaced by a ~20-line rAF tween. Colors come from the Sheaf palette.
// Pure hover garnish: skipped entirely under prefers-reduced-motion.

const EASE = (t) => 1 - Math.pow(1 - t, 3);

export function mountGlow(els, {
  proximity = 64,
  inactiveZone = 0.01,
  spread = 40,
  borderWidth = 2,
  movementDuration = 1200,
  signal,
} = {}) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const cards = els.map((el) => {
    el.classList.add("glow-card");
    el.style.setProperty("--spread", spread);
    el.style.setProperty("--gb-width", `${borderWidth}px`);
    return { el, angle: 0, anim: 0 };
  });

  const last = { x: 0, y: 0 };
  let raf = 0;

  function tween(card, from, to) {
    cancelAnimationFrame(card.anim);
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / movementDuration);
      card.angle = from + (to - from) * EASE(p);
      card.el.style.setProperty("--start", String(card.angle));
      if (p < 1) card.anim = requestAnimationFrame(step);
    };
    card.anim = requestAnimationFrame(step);
  }

  function update() {
    raf = 0;
    for (const card of cards) {
      const { left, top, width, height } = card.el.getBoundingClientRect();
      if (!width) continue;
      const cx = left + width / 2;
      const cy = top + height / 2;

      if (Math.hypot(last.x - cx, last.y - cy) < 0.5 * Math.min(width, height) * inactiveZone) {
        card.el.style.setProperty("--active", "0");
        continue;
      }

      const active =
        last.x > left - proximity && last.x < left + width + proximity &&
        last.y > top - proximity && last.y < top + height + proximity;
      card.el.style.setProperty("--active", active ? "1" : "0");
      if (!active) continue;

      const target = (180 * Math.atan2(last.y - cy, last.x - cx)) / Math.PI + 90;
      const diff = ((target - card.angle + 180) % 360 + 360) % 360 - 180;
      tween(card, card.angle, card.angle + diff);
    }
  }

  const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };

  window.addEventListener("pointermove", (e) => {
    last.x = e.clientX;
    last.y = e.clientY;
    schedule();
  }, { passive: true, signal });
  window.addEventListener("scroll", schedule, { passive: true, signal });

  signal?.addEventListener("abort", () => {
    cancelAnimationFrame(raf);
    cards.forEach((c) => cancelAnimationFrame(c.anim));
  });
}
