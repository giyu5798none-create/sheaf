// Dot globe — vanilla canvas-2D port of a React-Three-Fiber component
// (DotGlobeHero: wireframe sphere, 21st.dev-style drop-in). No three.js on
// this machine, so the sphere is a lat/long polyline grid + intersection
// dots pushed through a hand-rolled perspective projection.
//
// Motion model matches the source component exactly:
//   rotation.y += speed; rotation.x += speed * 0.3; rotation.z += speed * 0.1
// Camera at z=3, fov 75°, radius 1 — the <PerspectiveCamera> defaults it used.
//
// Improvements over the flat-opacity original: depth-faded lines/dots
// (far side dimmer) and an open() exit flourish — spin-up + zoom-through +
// fade — used by the gate when the session opens.

const CAM_Z = 3;
const FOCAL = 1 / Math.tan((75 / 2) * (Math.PI / 180)); // ≈ 1.303
const RINGS = 15;      // latitude circles
const MERIDIANS = 24;  // longitude semicircles
const SEG = 72;        // samples per polyline
const LINE_BUCKETS = 6;
const DOT_BUCKETS = 4;
const EXIT_MS = 900;

function cssColor(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  const s = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(s, 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

/* Unit-sphere polylines (precomputed once) + dot cloud at grid crossings */
function buildGeometry() {
  const lines = [];
  for (let i = 1; i <= RINGS; i++) {
    const phi = -Math.PI / 2 + (i / (RINGS + 1)) * Math.PI;
    const y = Math.sin(phi), r = Math.cos(phi);
    const pts = new Float32Array(SEG * 3);
    for (let j = 0; j < SEG; j++) {
      const t = (j / (SEG - 1)) * Math.PI * 2;
      pts[j * 3] = r * Math.cos(t); pts[j * 3 + 1] = y; pts[j * 3 + 2] = r * Math.sin(t);
    }
    lines.push(pts);
  }
  for (let i = 0; i < MERIDIANS; i++) {
    const th = (i / MERIDIANS) * Math.PI * 2;
    const pts = new Float32Array(SEG * 3);
    for (let j = 0; j < SEG; j++) {
      const phi = -Math.PI / 2 + (j / (SEG - 1)) * Math.PI;
      const r = Math.cos(phi);
      pts[j * 3] = r * Math.cos(th); pts[j * 3 + 1] = Math.sin(phi); pts[j * 3 + 2] = r * Math.sin(th);
    }
    lines.push(pts);
  }
  const dots = [];
  for (let i = 1; i <= RINGS; i++) {
    const phi = -Math.PI / 2 + (i / (RINGS + 1)) * Math.PI;
    const y = Math.sin(phi), r = Math.cos(phi);
    for (let j = 0; j < MERIDIANS; j++) {
      const th = (j / MERIDIANS) * Math.PI * 2;
      dots.push(r * Math.cos(th), y, r * Math.sin(th));
    }
  }
  return { lines, dots: new Float32Array(dots) };
}

export function mountGlobe(canvas, { signal, speed = 0.004, radius = 1 } = {}) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ctx = canvas.getContext("2d");
  const lineRgb = hexToRgb(cssColor("--text-primary") || "#f4efe9");
  const dotRgb = cssColor("--field-rgb") || "237, 107, 41";
  const { lines, dots } = buildGeometry();

  let w = 0, h = 0, dpr = 1;
  let rx = -0.32, ry = 0.7, rz = 0.06; // opening pose (also the static pose)
  let exitStart = 0;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function draw(now) {
    // Exit flourish: accelerate, zoom through, fade
    let scale = radius, alphaMul = 1, speedMul = 1;
    if (exitStart) {
      const t = Math.min((now - exitStart) / EXIT_MS, 1);
      const e = 1 - Math.pow(1 - t, 3); // cubic out
      speedMul = 1 + 9 * e;
      scale = radius * (1 + 1.35 * e);
      alphaMul = 1 - e;
    }
    const s = speed * speedMul;
    ry += s; rx += s * 0.3; rz += s * 0.1;

    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    const unit = (Math.min(w, h) / 2) * FOCAL;
    const midX = w / 2, midY = h / 2;

    // R = Rz · Ry · Rx applied to (x, y, z), then perspective divide
    const project = (px, py, pz, out) => {
      const y1 = py * cx - pz * sx, z1 = py * sx + pz * cx;
      const x2 = px * cy + z1 * sy, z2 = -px * sy + z1 * cy;
      const x3 = x2 * cz - y1 * sz, y3 = x2 * sz + y1 * cz;
      const d = CAM_Z - z2 * scale;
      out[0] = midX + (x3 * scale / d) * unit;
      out[1] = midY - (y3 * scale / d) * unit;
      out[2] = (z2 + 1) / 2; // depth 0 (far) → 1 (near)
    };

    ctx.clearRect(0, 0, w, h);
    if (alphaMul <= 0.01) return;

    // Lines: depth-bucketed batches (one stroke per alpha level)
    const buckets = Array.from({ length: LINE_BUCKETS }, () => []);
    const a = [0, 0, 0], b = [0, 0, 0];
    for (const pts of lines) {
      project(pts[0], pts[1], pts[2], a);
      for (let j = 1; j < SEG; j++) {
        project(pts[j * 3], pts[j * 3 + 1], pts[j * 3 + 2], b);
        const depth = (a[2] + b[2]) / 2;
        const k = Math.min(LINE_BUCKETS - 1, Math.floor(depth * LINE_BUCKETS));
        buckets[k].push(a[0], a[1], b[0], b[1]);
        a[0] = b[0]; a[1] = b[1]; a[2] = b[2];
      }
    }
    ctx.lineWidth = 1;
    for (let k = 0; k < LINE_BUCKETS; k++) {
      const seg = buckets[k];
      if (!seg.length) continue;
      const alpha = (0.04 + (k / (LINE_BUCKETS - 1)) * 0.14) * alphaMul;
      ctx.strokeStyle = `rgba(${lineRgb}, ${alpha})`;
      ctx.beginPath();
      for (let i = 0; i < seg.length; i += 4) {
        ctx.moveTo(seg[i], seg[i + 1]);
        ctx.lineTo(seg[i + 2], seg[i + 3]);
      }
      ctx.stroke();
    }

    // Dots at grid crossings — the "dot" in DotGlobeHero
    const dotBuckets = Array.from({ length: DOT_BUCKETS }, () => []);
    for (let i = 0; i < dots.length; i += 3) {
      project(dots[i], dots[i + 1], dots[i + 2], a);
      const k = Math.min(DOT_BUCKETS - 1, Math.floor(a[2] * DOT_BUCKETS));
      dotBuckets[k].push(a[0], a[1], a[2]);
    }
    for (let k = 0; k < DOT_BUCKETS; k++) {
      const ds = dotBuckets[k];
      if (!ds.length) continue;
      const alpha = (0.22 + (k / (DOT_BUCKETS - 1)) * 0.62) * alphaMul;
      ctx.fillStyle = `rgba(${dotRgb}, ${alpha})`;
      ctx.beginPath();
      for (let i = 0; i < ds.length; i += 3) {
        const r = 0.9 + ds[i + 2] * 1.5;
        ctx.moveTo(ds[i] + r, ds[i + 1]);
        ctx.arc(ds[i], ds[i + 1], r, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }

  resize();
  draw(performance.now()); // synchronous first frame (rAF can stall while the pane is hidden)
  window.addEventListener("resize", resize, { signal });

  if (!reduced) {
    const loop = (now) => {
      if (signal?.aborted) return;
      draw(now);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  return {
    /** Session-open flourish: spin up, zoom through, fade out. */
    open() {
      if (!reduced && !exitStart) exitStart = performance.now();
    },
  };
}
