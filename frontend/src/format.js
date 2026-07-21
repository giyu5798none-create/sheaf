// Price formatting. CBOT grains trade in quarter-cents and are quoted in
// cents-and-eighths: 445.25 c/bu prints as 445'2 (2/8). Other contracts are decimal.

export function eighths(value) {
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const whole = Math.floor(abs);
  const frac = Math.round((abs - whole) * 8);
  if (frac === 8) return `${sign}${whole + 1}'0`;
  return `${sign}${whole}'${frac}`;
}

export function formatPrice(contract, value) {
  if (value == null) return "—"; // spot FX / not-yet-hydrated rows carry nulls
  switch (contract.quote) {
    case "eighths": return eighths(value);
    case "usd0": return value.toFixed(0);
    case "usd1": return value.toFixed(1);
    case "usd2": return value.toFixed(2);
    case "usd3": return value.toFixed(3);
    case "usd4": return value.toFixed(4);
    case "eur2": return value.toFixed(2);
    default: return value.toFixed(2);
  }
}

export function formatChange(contract, value) {
  if (value == null) return "—";
  const s = value > 0 ? "+" : "";
  return s + formatPrice(contract, value);
}

// Month suffix — continuous/spot instruments have no delivery month.
export function monthTag(c) {
  return c.month ? ` · ${c.month}` : "";
}

export function formatPct(pct) {
  const s = pct > 0 ? "+" : "";
  return `${s}${pct.toFixed(2)}%`;
}

export function formatVolume(n) {
  if (n == null) return "—"; // honest null — e.g. open interest isn't in the delayed feed
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

export function direction(chg) {
  if (chg > 0) return "up";
  if (chg < 0) return "down";
  return "flat";
}

// Escape untrusted text (real GDELT titles/domains/urls) before any innerHTML
// render. MANDATORY at every news render site.
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Age label for a news item. Real items carry t (epoch ms from seendate) and
// recompute honestly at render time; fixture items keep their canned label.
export function newsAgo(n, now = Date.now()) {
  if (n.t == null) return n.ago ?? "—";
  const m = Math.max(0, Math.round((now - n.t) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

// Arrow glyph so direction is never conveyed by color alone.
export function arrowSvg(dir) {
  if (dir === "flat") {
    return `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>`;
  }
  const d = dir === "up" ? "M6 2.5 10 8.5H2Z" : "M6 9.5 2 3.5h8Z";
  return `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="${d}" fill="currentColor"/></svg>`;
}
