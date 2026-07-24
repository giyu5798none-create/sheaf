import { news, reportCalendar, dataMode } from "../data.js";
import { arrowSvg, esc, newsAgo, untilLabel } from "../format.js";
import { pageSignal } from "../router.js";
import { startStamps, tsAttr, untilAttr } from "../stamps.js";

const impactTag = (impact) => {
  if (!impact) return ""; // real items carry no fabricated directional tag
  const label = impact === "bull" ? "Bullish" : impact === "bear" ? "Bearish" : "Neutral";
  const cls = impact === "bull" ? "bull" : impact === "bear" ? "bear" : "neutral";
  const arrow = impact === "bull" ? arrowSvg("up") : impact === "bear" ? arrowSvg("down") : arrowSvg("flat");
  return `<span class="tag ${cls}">${arrow}${label}</span>`;
};

const fmtWhen = (d) =>
  d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) +
  " · " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

// Both ageing labels on this page live in their own element carrying the raw
// epoch ms, so the 60 s tick can rewrite the text alone (see stamps.js). The
// countdown moved to format.untilLabel — it was a byte-for-byte twin of the
// one in widgets.js.
const calRows = () => reportCalendar().map((r) => `
            <div class="cal-item">
              <div class="what">
                <span class="name">${esc(r.name)}</span>
                <span class="src">${esc(r.src)}</span>
              </div>
              <div class="when">
                <span class="date">${fmtWhen(r.when)}</span>
                <span class="in"${untilAttr(r.when)}>${esc(untilLabel(r.when))}</span>
              </div>
            </div>`).join("");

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
              <span>${esc(n.src || "—")} · <time${tsAttr(n.t)}>${newsAgo(n)}</time> ago</span>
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
          <div class="cal-list">${calRows()}
          </div>
        </section>
      </div>
    </div>`;
  };
  paint();

  // Real headlines hydrated (or re-polled) → repaint with LIVE badge + links.
  // live.js only fires this when the item set actually CHANGED, so re-polling
  // the same 30 GDELT headlines no longer swaps the page out from under a
  // reader either.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope === "news") paint();
  }, { signal: pageSignal() });

  // Ages and countdowns stay honest on a long-open tab by rewriting the text
  // of the stamped nodes only — never the page. Mounted ONCE (not inside
  // paint) so repaints can't stack intervals; the tick re-queries the live
  // DOM each time, so it keeps working across repaints. When a release's
  // countdown reaches zero the calendar list itself is stale — re-render just
  // that panel, which never disturbs the headline the reader is on.
  startStamps(el, pageSignal(), () => {
    const list = el.querySelector(".cal-list");
    if (list) list.innerHTML = calRows();
  });
}
