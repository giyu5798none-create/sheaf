// Ambient cursor aura — a fixed underlay disc (z:-1, styled in app.css) that
// lerps after the pointer. It paints in the page-background gaps between the
// opaque panels (same slot as the body::before ambient glows) so it can never
// sit above popovers, the gate, or the auth modal. Pure DOM + rAF — no
// fetches, file:// safe. Mounts NOTHING under prefers-reduced-motion or on
// coarse-pointer (touch) devices.
const SIZE = 760; // must match .aura width/height in app.css
const HALF = SIZE / 2;
const LERP = 0.12;
const IDLE_MS = 2500;

let mounted = false; // singleton guard

export function mountAura() {
  if (mounted) return;
  mounted = true;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (window.matchMedia("(pointer: coarse)").matches) return;

  let el = null;
  let raf = 0;
  let idle = 0;
  let snap = false; // set while hidden: next move teleports instead of lerping
  let tx = innerWidth / 2, ty = innerHeight * 0.3;
  let x = tx, y = ty;

  const ensure = () => {
    if (el) return el;
    el = document.createElement("div");
    el.className = "aura";
    el.setAttribute("aria-hidden", "true");
    el.style.transform = `translate3d(${x - HALF}px, ${y - HALF}px, 0)`;
    document.body.prepend(el); // above body::before (same z:-1, later in tree), below .app
    return el;
  };

  const frame = () => {
    raf = 0;
    x += (tx - x) * LERP;
    y += (ty - y) * LERP;
    el.style.transform = `translate3d(${x - HALF}px, ${y - HALF}px, 0)`;
    // transform-only writes; loop self-terminates once settled so idle cost is zero
    if (Math.abs(tx - x) > 0.5 || Math.abs(ty - y) > 0.5) raf = requestAnimationFrame(frame);
  };
  const schedule = () => { if (!raf) raf = requestAnimationFrame(frame); };

  window.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return; // touch input on fine-primary hybrids
    tx = e.clientX;
    ty = e.clientY;
    if (snap) { snap = false; x = tx; y = ty; } // no cross-screen swoosh after a hidden spell
    ensure().classList.add("on");
    clearTimeout(idle);
    idle = setTimeout(() => el.classList.remove("on"), IDLE_MS);
    schedule();
  }, { passive: true });

  // Hidden tab: stop all work; reappear at the cursor when the tab returns.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(idle);
    if (el) el.classList.remove("on");
    snap = true;
  });
}
