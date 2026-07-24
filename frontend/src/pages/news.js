import { news, reportCalendar, dataMode } from "../data.js";
import { arrowSvg, esc, newsAgo } from "../format.js";
import { pageSignal } from "../router.js";

const impactTag = (impact) => {
  if (!impact) return ""; // real items carry no fabricated directional tag
  const label = impact === "bull" ? "Bullish" : impact === "bear" ? "Bearish" : "Neutral";
  const cls = impact === "bull" ? "bull" : impact === "bear" ? "bear" : "neutral";
  const arrow = impact === "bull" ? arrowSvg("up") : impact === "bear" ? arrowSvg("down") : arrowSvg("flat");
  return `<span class="tag ${cls}">${arrow}${label}</span>`;
};

function countdown(when, now = new Date()) {
  const ms = when - now;
  if (ms <= 0) return "now";
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  if (days > 0) return `in ${days}d ${hours}h`;
  const mins = Math.floor((ms % 3600000) / 60000);
  return `in ${hours}h ${mins}m`;
}

const fmtWhen = (d) =>
  d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) +
  " · " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

export function render(el) {
  const paint = () => {
    const live = dataMode.news === "live";
    el.innerHTML = `
    <header class="page-head">
      <span class="microlabel">Intelligence desk</span>
      <h1>News &amp; the report calendar</h1>
      <p>${live
        ? "Real headlines from the GDELT index, tagged by commodity keyword — beside the scheduled releases that set the market's clock."
        : "Headlines tagged by commodity, region, and directional impact — beside the scheduled releases that set the market's clock."}</p>
    </header>

    <div class="grid-main">
      <section class="panel" aria-labelledby="feed-title">
        <div class="panel-head">
          <h2 id="feed-title">Tagged headlines</h2>
          <span class="feed-badge${live ? " live" : ""}">${live ? "LIVE · GDELT" : "SIMULATED"}</span>
          <span class="panel-note">${live
            ? "real headlines · commodity tags by keyword · no impact scoring"
            : "Simulated feed · NLP tags illustrative"}</span>
        </div>
        <div class="news-list">
          ${news.map((n) => `
          <article class="news-item">
            <h3 class="headline">${n.url && /^https?:\/\//.test(n.url)
              ? `<a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">${esc(n.h)}</a>`
              : esc(n.h)}</h3>
            <div class="meta">
              ${impactTag(n.impact)}
              ${n.commodity ? `<span class="tag plain">${esc(n.commodity)}</span>` : ""}
              ${n.region ? `<span class="tag plain">${esc(n.region)}</span>` : ""}
              <span>${esc(n.src || "—")} · ${newsAgo(n)} ago</span>
            </div>
          </article>`).join("")}
        </div>
      </section>

      <div class="side-col">
        <section class="panel" aria-labelledby="cal-title">
          <div class="panel-head">
            <h2 id="cal-title">Upcoming releases</h2>
            <span class="panel-note">local time</span>
          </div>
          <div class="cal-list">
            ${reportCalendar().map((r) => `
            <div class="cal-item">
              <div class="what">
                <span class="name">${esc(r.name)}</span>
                <span class="src">${esc(r.src)}</span>
              </div>
              <div class="when">
                <span class="date">${fmtWhen(r.when)}</span>
                <span class="in">${countdown(r.when)}</span>
              </div>
            </div>`).join("")}
          </div>
        </section>
      </div>
    </div>`;
  };
  paint();

  // Real headlines hydrated (or re-polled) → repaint with LIVE badge + links.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "news") paint();
  }, { signal: pageSignal() });
  // 60 s repaint keeps "N min ago" honest on a long-open tab (same staleness
  // mechanic as the calendar widget). Static innerHTML swap — no motion.
  const t = setInterval(paint, 60_000);
  pageSignal()?.addEventListener("abort", () => clearInterval(t));
}
