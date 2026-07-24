import { esc } from "../format.js";
import { regions, dataMode, regionStatus } from "../data.js";
import { pageSignal } from "../router.js";

// Anomaly bar: signed fill from a center line. Sign is also carried by the
// printed value, never by color alone.
function anomBar(value, max, colorVar) {
  const t = Math.max(-1, Math.min(1, value / max));
  const half = 50;
  const wPct = Math.abs(t) * half;
  const left = t < 0 ? half - wPct : half;
  return `
    <div class="anom-track" aria-hidden="true">
      <span class="a-mid"></span>
      <span class="a-fill" style="left:${left}%;width:${wPct}%;background:var(${esc(colorVar)})"></span>
    </div>`;
}

// Status chip DERIVED from the (possibly live) anomaly numbers — never a
// canned label that can contradict the bars beside it. See regionStatus().
function statusTag(r) {
  const s = regionStatus(r.tempAnom, r.precipAnom);
  const cls = s === "Stressed" ? "bear" : s === "Watch" ? "neutral" : "plain";
  return `<span class="tag ${cls}" title="Derived from the temperature and precipitation anomalies shown below">${esc(s)}</span>`;
}

// NASS crop-condition line — only shown for US regions when a real reading exists.
function conditionLine(c) {
  if (!c || c.pctGE == null) return "";
  const crop = (c.commodity || "").toLowerCase();
  return `<p class="r-condition"><b>${esc(c.pctGE)}%</b> good/excellent
    <span>· ${esc(c.state)} ${esc(crop)} · NASS wk ${esc(c.week)}</span></p>`;
}

function card(r) {
  const lede = dataMode.weather === "live"
    ? "Real temp &amp; rainfall anomalies (Open-Meteo vs NASA POWER normals)."
    : "Simulated anomalies.";
  return `
    <article class="region-card" aria-label="${esc(r.name)}">
      <div class="r-head">
        <div>
          <h2 class="r-name">${esc(r.name)}</h2>
          <span class="r-crop">${esc(r.crop)}</span>
        </div>
        ${statusTag(r)}
      </div>
      <div class="anom">
        <div class="anom-row">
          <span class="a-label">Temp anomaly</span>
          ${anomBar(r.tempAnom, 3, r.tempAnom > 0 ? "--down-mark" : "--up-mark")}
          <span class="a-val">${r.tempAnom > 0 ? "+" : ""}${r.tempAnom.toFixed(1)}°C</span>
        </div>
        <div class="anom-row">
          <span class="a-label">Precip anomaly</span>
          ${anomBar(r.precipAnom, 50, r.precipAnom < 0 ? "--down-mark" : "--up-mark")}
          <span class="a-val">${r.precipAnom > 0 ? "+" : ""}${esc(r.precipAnom)}%</span>
        </div>
        <div class="anom-row">
          <span class="a-label">NDVI vs 5-yr <i class="sim-tag">sim</i></span>
          ${anomBar(r.ndvi - 1, 0.15, r.ndvi < 1 ? "--down-mark" : "--up-mark")}
          <span class="a-val">${r.ndvi.toFixed(2)}×</span>
        </div>
      </div>
      ${conditionLine(r.condition)}
      <p class="panel-note" style="margin:0" title="Static commentary — not derived from the live anomalies"><i class="sim-tag" style="margin-left:0;margin-right:4px">desk note</i>${esc(r.note)}</p>
    </article>`;
}

export function render(el) {
  const paint = () => {
    const src = dataMode.weather === "live"
      ? "Live temperature and rainfall anomalies against climatological normals (Open-Meteo + NASA POWER); NDVI is illustrative pending a satellite feed."
      : "Temperature and rainfall anomalies with illustrative satellite NDVI — the supply side of every price upstairs.";
    el.innerHTML = `
      <header class="page-head">
        <span class="microlabel">Field intelligence</span>
        <h1>Weather over the growing regions</h1>
        <p>${src}</p>
      </header>
      <div class="region-grid">${regions.map(card).join("")}</div>`;
  };
  paint();

  // Real region anomalies arrived → repaint with live numbers + condition lines.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "regions") paint();
  }, { signal: pageSignal() });
}
