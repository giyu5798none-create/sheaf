// Drawing tools for the candle chart — a self-contained SVG overlay stacked on
// top of the candle SVG. Two primitives:
//   trendline — 2-point (click-drag) segment, anchored to (time, price)
//   hline     — 1-click horizontal price level, anchored to price
// Anchoring in DATA space (bar timestamps + prices) — NOT pixels — means the
// drawings survive range switches and resizes: on every redraw we re-project
// them through the live candle mapping (el._chartGeom, stashed by candles.js).
//
// Interaction model that coexists with the candle crosshair:
//   • overlay container is pointer-events:none, so hovering empty chart still
//     drives the candle crosshair underneath;
//   • individual drawings re-enable pointer-events on their stroke, so they stay
//     clickable/selectable in cursor mode;
//   • while a draw tool is active a full-pane capture rect turns pointer-events
//     on to catch the create gesture.
// Selection: click a drawing (or Tab to it) → Delete/Backspace removes it.
// Per-symbol persistence to localStorage("sheaf-draw-<symbol>").
// No animations anywhere → reduced-motion safe by construction.
//
// Named single-declaration export only — the share bundler requires it.

import { migrateKey } from "./storage.js";

const SVGNS = "http://www.w3.org/2000/svg";

export function createDrawLayer(host, { symbol, getGeometry, formatValue, signal } = {}) {
  const storeKey = migrateKey(localStorage, `draw-${symbol}`);
  const fmt = typeof formatValue === "function" ? formatValue : (v) => v.toFixed(2);
  let drawings = load();
  let tool = "cursor";           // "cursor" | "trend" | "hline"
  let selectedId = null;
  let pending = null;            // in-progress trendline: { t, price }
  let geom = null;              // last projected geometry

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(storeKey) || "[]");
      return Array.isArray(raw) ? raw : [];
    } catch { return []; }
  }
  function save() {
    try { localStorage.setItem(storeKey, JSON.stringify(drawings)); } catch { /* private mode */ }
  }
  const uid = () => `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  // ── overlay scaffold ──
  const overlay = document.createElementNS(SVGNS, "svg");
  overlay.classList.add("draw-overlay");
  overlay.setAttribute("role", "group");
  overlay.setAttribute("aria-label", "Chart drawings");
  const capture = document.createElementNS(SVGNS, "rect");
  capture.classList.add("draw-capture");
  const shapes = document.createElementNS(SVGNS, "g");
  shapes.classList.add("draw-shapes");
  const preview = document.createElementNS(SVGNS, "g");
  preview.classList.add("draw-preview");
  overlay.append(capture, shapes, preview);

  // Pointer position → viewBox coordinates (same space the candles draw in).
  function toVB(ev) {
    const r = overlay.getBoundingClientRect();
    if (!r.width || !r.height || !geom) return null;
    return { vx: ((ev.clientX - r.left) / r.width) * geom.w, vy: ((ev.clientY - r.top) / r.height) * geom.h };
  }
  // Clamp a viewBox y into the price plot band (never draw into the subgraph).
  const clampY = (vy) => Math.max(geom.plot.y0, Math.min(geom.plot.y1, vy));

  // ── projection / render ──
  function project(dr) {
    if (dr.type === "hline") {
      const py = geom.priceToY(dr.price);
      return { y: py };
    }
    // trend
    return {
      x1: geom.timeToX(dr.a.t), y1: geom.priceToY(dr.a.price),
      x2: geom.timeToX(dr.b.t), y2: geom.priceToY(dr.b.price),
    };
  }

  function renderShapes() {
    if (!geom) return;
    let html = "";
    for (const dr of drawings) {
      const sel = dr.id === selectedId;
      if (dr.type === "hline") {
        const p = project(dr);
        const label = fmt(dr.price); // safe: numeric line geometry + price label (template below)
        html += `<g class="draw-item${sel ? " selected" : ""}" data-id="${dr.id}" tabindex="0" role="button" aria-label="Horizontal line at ${label}. Press Delete to remove.">
          <line class="hit" x1="${geom.plot.x0}" x2="${geom.plot.x1}" y1="${p.y.toFixed(1)}" y2="${p.y.toFixed(1)}"/>
          <line class="ln" x1="${geom.plot.x0}" x2="${geom.plot.x1}" y1="${p.y.toFixed(1)}" y2="${p.y.toFixed(1)}"/>
          <rect class="tag" x="${(geom.plot.x1 + 2).toFixed(1)}" y="${(p.y - 8).toFixed(1)}" width="52" height="16" rx="3"/>
          <text class="tag-t" x="${(geom.plot.x1 + 6).toFixed(1)}" y="${(p.y + 3.5).toFixed(1)}">${label}</text>
        </g>`;
      } else {
        const p = project(dr); // safe: numeric trend geometry (template below)
        html += `<g class="draw-item${sel ? " selected" : ""}" data-id="${dr.id}" tabindex="0" role="button" aria-label="Trend line. Press Delete to remove.">
          <line class="hit" x1="${p.x1.toFixed(1)}" y1="${p.y1.toFixed(1)}" x2="${p.x2.toFixed(1)}" y2="${p.y2.toFixed(1)}"/>
          <line class="ln" x1="${p.x1.toFixed(1)}" y1="${p.y1.toFixed(1)}" x2="${p.x2.toFixed(1)}" y2="${p.y2.toFixed(1)}"/>
          ${sel ? `<circle class="handle" cx="${p.x1.toFixed(1)}" cy="${p.y1.toFixed(1)}" r="3.5"/><circle class="handle" cx="${p.x2.toFixed(1)}" cy="${p.y2.toFixed(1)}" r="3.5"/>` : ""}
        </g>`;
      }
    }
    shapes.innerHTML = html; // safe: composed from the audited geometry templates above
  }

  // Attach the overlay over the candle SVG and mirror its box, then repaint.
  function redraw() {
    geom = getGeometry && getGeometry();
    if (!geom) return;
    const candleSvg = host.querySelector("svg:not(.draw-overlay)");
    if (!candleSvg) return;
    if (overlay.parentNode !== host) host.appendChild(overlay); // innerHTML wipes on each render — re-attach
    overlay.setAttribute("viewBox", `0 0 ${geom.w} ${geom.h}`);
    overlay.setAttribute("preserveAspectRatio", "xMidYMid meet");
    overlay.style.left = `${candleSvg.offsetLeft}px`;
    overlay.style.top = `${candleSvg.offsetTop}px`;
    overlay.style.width = `${candleSvg.offsetWidth}px`;
    overlay.style.height = `${candleSvg.offsetHeight}px`;
    capture.setAttribute("x", geom.plot.x0);
    capture.setAttribute("y", geom.plot.y0);
    capture.setAttribute("width", Math.max(0, geom.plot.x1 - geom.plot.x0));
    capture.setAttribute("height", Math.max(0, geom.plot.y1 - geom.plot.y0));
    renderShapes();
  }

  function setTool(next) {
    tool = next === "trend" || next === "hline" ? next : "cursor";
    pending = null;
    preview.innerHTML = "";
    const drawing = tool !== "cursor";
    overlay.classList.toggle("drawing", drawing);
    capture.style.pointerEvents = drawing ? "auto" : "none";
    overlay.style.cursor = drawing ? "crosshair" : "";
  }

  function selectDrawing(id) {
    selectedId = id;
    renderShapes();
    if (id) {
      const node = shapes.querySelector(`[data-id="${id}"]`);
      if (node) node.focus?.();
    }
  }

  function removeSelected() {
    if (!selectedId) return;
    drawings = drawings.filter((d) => d.id !== selectedId);
    selectedId = null;
    save();
    renderShapes();
  }

  function clearAll() {
    if (!drawings.length) return;
    drawings = [];
    selectedId = null;
    pending = null;
    preview.innerHTML = "";
    save();
    renderShapes();
  }

  // ── create gesture (capture rect, only live while a draw tool is active) ──
  capture.addEventListener("pointerdown", (ev) => {
    if (tool === "cursor" || !geom) return;
    ev.preventDefault();
    const pt = toVB(ev);
    if (!pt) return;
    if (tool === "hline") {
      drawings.push({ id: uid(), type: "hline", price: geom.yToPrice(clampY(pt.vy)) });
      save();
      renderShapes();
      return;
    }
    // trendline: first point down, drag preview, commit on up
    pending = { t: geom.xToTime(pt.vx), price: geom.yToPrice(clampY(pt.vy)), vx: pt.vx, vy: clampY(pt.vy) };
    capture.setPointerCapture?.(ev.pointerId);
  });
  capture.addEventListener("pointermove", (ev) => {
    if (tool !== "trend" || !pending || !geom) return;
    const pt = toVB(ev);
    if (!pt) return;
    const vy = clampY(pt.vy);
    preview.innerHTML = `<line class="ln preview" x1="${pending.vx.toFixed(1)}" y1="${pending.vy.toFixed(1)}" x2="${pt.vx.toFixed(1)}" y2="${vy.toFixed(1)}"/>`;
  });
  function commitTrend(ev) {
    if (tool !== "trend" || !pending || !geom) return;
    const pt = toVB(ev);
    preview.innerHTML = "";
    if (pt) {
      const b = { t: geom.xToTime(pt.vx), price: geom.yToPrice(clampY(pt.vy)) };
      // ignore an accidental zero-length click
      if (Math.hypot(pt.vx - pending.vx, clampY(pt.vy) - pending.vy) > 4) {
        drawings.push({ id: uid(), type: "trend", a: { t: pending.t, price: pending.price }, b });
        save();
        renderShapes();
      }
    }
    pending = null;
  }
  capture.addEventListener("pointerup", commitTrend);
  capture.addEventListener("pointercancel", () => { pending = null; preview.innerHTML = ""; });

  // ── selection (cursor mode) via delegation on the drawings ──
  shapes.addEventListener("pointerdown", (ev) => {
    const g = ev.target.closest?.(".draw-item");
    if (!g) return;
    ev.stopPropagation();
    selectDrawing(g.dataset.id);
  });
  shapes.addEventListener("keydown", (ev) => {
    const g = ev.target.closest?.(".draw-item");
    if (!g) return;
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectDrawing(g.dataset.id); }
    else if (ev.key === "Delete" || ev.key === "Backspace") {
      ev.preventDefault();
      selectedId = g.dataset.id;
      removeSelected();
    }
  });
  // Delete/Backspace with a selection while focus is anywhere on the overlay.
  overlay.addEventListener("keydown", (ev) => {
    if ((ev.key === "Delete" || ev.key === "Backspace") && selectedId) { ev.preventDefault(); removeSelected(); }
    else if (ev.key === "Escape") { pending = null; preview.innerHTML = ""; selectDrawing(null); }
  });

  // Keep the overlay glued to the candle SVG as the panel resizes (fullscreen,
  // window). ResizeObserver → reposition only (data unchanged).
  const ro = new ResizeObserver(() => redraw());
  ro.observe(host);

  if (signal) signal.addEventListener("abort", () => {
    ro.disconnect();
    overlay.remove();
  });

  return { setTool, clearAll, redraw, removeSelected, get tool() { return tool; } };
}
