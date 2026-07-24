// Inline SVG sparkline: 2px line, end-dot with a 2px surface ring.
// `tone` — "dir" colors by day direction; "muted" draws the de-emphasis line
// with only the end-dot in the direction color (stat-tile style).

export function sparkline(points, dir, { width = 110, height = 34, tone = "dir" } = {}) {
  const pad = 5;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const step = (width - pad * 2) / (points.length - 1);
  const x = (i) => pad + i * step;
  const y = (v) => height - pad - ((v - min) / span) * (height - pad * 2);

  const d = points.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const ex = x(points.length - 1).toFixed(1);
  const ey = y(points[points.length - 1]).toFixed(1);

  const dirColor = dir === "up" ? "var(--up-mark)" : dir === "down" ? "var(--down-mark)" : "var(--flat-mark)";
  const lineColor = tone === "muted" ? "var(--text-muted)" : dirColor;

  // safe: numeric geometry; dims/dir come from in-repo callers (template below)
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" class="spark-draw" style="--pathlen:100" role="img" aria-label="intraday trend, ${dir}">
    <path d="${d}" pathLength="100" fill="none" stroke="${lineColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${ex}" cy="${ey}" r="5" fill="var(--surface-1)"/>
    <circle cx="${ex}" cy="${ey}" r="3" fill="${dirColor}"/>
  </svg>`;
}
