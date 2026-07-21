// Dot-matrix canvas — vanilla 2D port of the login component's WebGL shader
// (React/three.js original; no CDN or three.js allowed in this stack).
// A grid of small white dots: per-cell opacity flicker from a bucket table,
// plus a center-out radial intro reveal with per-cell jitter — the same
// visual grammar as the shader's step(dist*k + rnd, time) gate.
// Mechanics (DPR, sync first frame, signal teardown) follow fieldpulse.js.

const CELL = 20;      // grid pitch (px)  — shader u_total_size
const DOT = 3;        // dot radius       — shader u_dot_size/2
const OPACITIES = [0.3, 0.3, 0.3, 0.5, 0.5, 0.5, 0.8, 0.8, 0.8, 1.0];
const BUCKETS = 5;    // alpha quantization for batched drawing
const REVEAL_S = 1.2; // intro duration

// Deterministic per-cell hash → [0,1) (replaces the shader's PHI-tan random)
function hash2(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 2246822519) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function mountDotMatrix(canvas, { signal } = {}) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ctx = canvas.getContext("2d");
  let w = 0, h = 0, cols = 0, rows = 0, cx = 0, cy = 0;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(w / CELL) + 1;
    rows = Math.ceil(h / CELL) + 1;
    cx = cols / 2; cy = rows / 2;
  }

  const start = performance.now();

  function draw(now) {
    const t = (now - start) / 1000;
    ctx.clearRect(0, 0, w, h);
    const flickerEpoch = Math.floor(t * 1.25); // cell alpha re-rolls ~every 0.8s
    const buckets = Array.from({ length: BUCKETS }, () => []);

    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const rnd = hash2(gx, gy, 7);
        // intro gate: center-out with jitter (shader: dist*0.01 + rnd*0.15 vs t*3)
        const revealAt = (Math.hypot(gx - cx, gy - cy) * 0.022 + rnd * 0.35) * REVEAL_S;
        if (!reduced && t < revealAt) continue;
        // flicker: re-hash per epoch, offset per cell so cells don't sync
        const roll = hash2(gx, gy, flickerEpoch + Math.floor(rnd * 97));
        let alpha = OPACITIES[Math.floor(roll * OPACITIES.length)];
        // brief pop right as a dot reveals (shader's 1.25x clamp flash)
        if (!reduced && t < revealAt + 0.12) alpha = Math.min(1, alpha * 1.6);
        const k = Math.min(BUCKETS - 1, Math.floor(alpha * BUCKETS));
        buckets[k].push(gx * CELL + CELL / 2, gy * CELL + CELL / 2);
      }
    }
    for (let k = 0; k < BUCKETS; k++) {
      const pts = buckets[k];
      if (!pts.length) continue;
      ctx.fillStyle = `rgba(255, 255, 255, ${((k + 1) / BUCKETS) * 0.85})`;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += 2) {
        ctx.moveTo(pts[i] + DOT, pts[i + 1]);
        ctx.arc(pts[i], pts[i + 1], DOT, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }

  resize();
  draw(performance.now()); // synchronous first frame (rAF stalls while pane hidden)
  window.addEventListener("resize", resize, { signal });

  if (!reduced) {
    let last = 0;
    const loop = (now) => {
      if (signal?.aborted) return;
      if (now - last > 33) { draw(now); last = now; } // ~30fps is plenty
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }
}
