// Hero canvas: an isometric field of glowing columns pulsing outward from the
// center — data made landscape (the Arqitel reference, redrawn as price bars /
// grain elevators). Vanilla 2D canvas, devicePixelRatio-aware, ~30fps, pauses
// when offscreen or the tab is hidden, renders one static frame under
// prefers-reduced-motion. Color comes from --field-rgb so themes swap live.

function valueNoise(seedX, seedY) {
  const h = Math.sin(seedX * 127.1 + seedY * 311.7) * 43758.5453;
  return h - Math.floor(h);
}

export function mountFieldPulse(canvas, { signal, intensity = 1 } = {}) {
  const ctx = canvas.getContext("2d");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let rgb = "237, 107, 41";
  let w = 0, h = 0, dpr = 1;
  let running = false, rafId = 0, last = 0;
  let level = intensity;            // global brightness/amplitude multiplier
  let wave = null;                  // { x, y, t0 } — radial "bell wave" burst
  const FPS = 1000 / 30;

  const readTheme = () => {
    rgb = getComputedStyle(document.documentElement).getPropertyValue("--field-rgb").trim() || rgb;
  };

  const resize = () => {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const r = canvas.getBoundingClientRect();
    w = r.width; h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const N = 26;                 // grid is N×N columns
  function draw(t) {
    ctx.clearRect(0, 0, w, h);
    const cx = w * 0.62;        // field sits right-of-center, under the copy
    const cy = h * 0.46;
    const sx = Math.min(w, 1100) / (N * 1.55);
    const sy = sx * 0.42;

    for (let gy = 0; gy < N; gy++) {
      for (let gx = 0; gx < N; gx++) {
        const dx = gx - N / 2, dy = gy - N / 2;
        const dist = Math.hypot(dx, dy);
        const falloff = Math.exp(-(dist * dist) / (2 * (N * 0.30) ** 2));
        if (falloff < 0.04) continue;

        const x = cx + (dx - dy) * sx;
        const y = cy + (dx + dy) * sy;
        const n = valueNoise(gx * 3.7, gy * 2.9);
        const pulse = Math.sin(dist * 0.55 - t * 1.6 + n * 2.2) * 0.5 + 0.5;
        let colH = (6 + pulse * 46 * falloff + n * 8 * falloff) * level;
        let a = falloff * (0.14 + pulse * 0.5) * level;

        // bell wave: columns flare as the expanding front passes them
        if (wave) {
          const elapsed = performance.now() - wave.t0;
          if (elapsed > 2400) { wave = null; }
          else {
            const front = elapsed * 1.4;                     // px/ms
            const d = Math.abs(Math.hypot(x - wave.x, y - wave.y) - front);
            if (d < 120) {
              const boost = (1 - d / 120) * falloff;
              a = Math.min(0.95, a + boost * 0.8);
              colH += boost * 42;
            }
          }
        }

        // column
        const grad = ctx.createLinearGradient(0, y - colH, 0, y);
        grad.addColorStop(0, `rgba(${rgb}, ${a})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.strokeStyle = grad;
        ctx.lineWidth = Math.max(1.4, sx * 0.32);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y - colH);
        ctx.stroke();

        // cap
        ctx.fillStyle = `rgba(${rgb}, ${Math.min(0.95, a + 0.15)})`;
        ctx.beginPath();
        ctx.arc(x, y - colH, Math.max(0.8, sx * 0.13), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function loop(ts) {
    if (!running) return;
    if (ts - last >= FPS) { last = ts; draw(ts / 1000); }
    rafId = requestAnimationFrame(loop);
  }

  const start = () => {
    if (running || reduced) return;
    running = true;
    rafId = requestAnimationFrame(loop);
  };
  const stop = () => { running = false; cancelAnimationFrame(rafId); };

  readTheme();
  resize();
  if (reduced) { draw(1.4); }
  else {
    const io = new IntersectionObserver(([e]) => (e.isIntersecting ? start() : stop()));
    io.observe(canvas);
    document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()), { signal });
    signal?.addEventListener("abort", () => { stop(); io.disconnect(); });
  }
  window.addEventListener("resize", () => { resize(); if (reduced) draw(1.4); }, { signal });

  return {
    burst(x, y) { if (!reduced) wave = { x, y, t0: performance.now() }; },
    setIntensity(v) { level = v; },
  };
}
