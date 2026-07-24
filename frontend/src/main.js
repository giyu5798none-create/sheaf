// errwatch first, on purpose: it installs the window error hooks at module
// evaluation, before any other module gets a chance to throw (review B3).
import "./errwatch.js";
import { route, navigate } from "./router.js";
import { renderMarketStatus, renderTicker } from "./components.js";
import { contracts, bySymbol, tickerSymbols, startTicks, setMicroTicks } from "./data.js";
import { mountGate, shouldShowGate } from "./gate.js";
import { boot as bootLive } from "./live.js";
import { bootAuth, tier, isLoggedIn } from "./auth.js";
import { initTopbar } from "./topbar.js";
import { initSidebar } from "./sidebar.js";
import { initAlerts } from "./alerts.js";
import { initWatchlist } from "./watchlist.js";
import { mountAura } from "./aura.js";
import { render as home } from "./pages/home.js";
import { render as dashboard } from "./pages/dashboard.js";
import { render as markets } from "./pages/markets.js";
import { render as contract } from "./pages/contract.js";
import { render as news } from "./pages/news.js";
import { render as screener } from "./pages/screener.js";
import { render as positioning } from "./pages/positioning.js";
import { render as snd } from "./pages/snd.js";
import { render as weather } from "./pages/weather.js";
import { render as myspace } from "./pages/myspace.js";
import { render as upgrade } from "./pages/upgrade.js";
import { render as account } from "./pages/account.js";
import { render as org } from "./pages/org.js";
import { render as tools } from "./pages/tools.js";
import { render as radar } from "./pages/radar.js";
import { mountTeaser } from "./paywall.js";

// Pro gate with a soft teaser: render the real page, then (for non-Pro accounts)
// blur it under an "unlock" card. `preview:true` lets the page skip its heavy
// enrich fetches since the shape will be blurred anyway; gf:auth → navigate()
// re-runs this without the teaser once the account flips to Pro.
const proGate = (render, feature) => (el, params) => {
  const gated = tier() !== "pro";
  render(el, { ...params, preview: gated });
  if (gated) mountTeaser(el, feature);
};

// Home = the dense ops dashboard for logged-in users; the marketing landing for
// logged-out visitors (home stays in router PUBLIC). No more bounce to #/markets.
route("home", (el, params) => (isLoggedIn() ? dashboard(el, params) : home(el, params)));
route("markets", markets);
route("contract/:symbol", contract);
route("news", news);
// The deep single-purpose analytics pages are Pro (soft teaser for free
// accounts); Markets + Radar stay free as the funnel.
route("screener", proGate(screener, "screener"));
route("positioning", proGate(positioning, "positioning"));
route("snd", proGate(snd, "snd"));
// Grain Radar — the FREE market-state synthesis (the attraction / funnel-topper).
route("radar", radar);
route("weather", weather);
// My Space is the Pro tier — free accounts land on the upgrade pitch instead,
// framed as My Space via the feature context (the page headlines that feature).
route("myspace", (el, params) => (tier() === "pro" ? myspace(el, params) : upgrade(el, { feature: "myspace" })));
route("upgrade", upgrade);
// Not in router.js PUBLIC — the guard bounces logged-out visitors to #/home.
route("account", account);
route("org", org);
// Hedging & planning calculators — Pro (soft teaser for free accounts).
route("tools", proGate(tools, "tools"));

/* ---------- Theme (single chrome theme; clean up the old toggle's key) ---------- */

// Pre-rebrand key name on purpose: the toggle was deleted before the Sheaf
// rename, so "sheaf-theme" never existed. REMOVE AFTER 2026-10-23 with the
// storage.js shims.
try { localStorage.removeItem("grainflow-theme"); } catch { /* file:// private mode */ }

/* ---------- Scroll progress ---------- */

const bar = document.getElementById("scrollbar");
let barRaf = 0;
const paintBar = () => {
  barRaf = 0;
  const max = document.documentElement.scrollHeight - innerHeight;
  bar.style.width = max > 0 ? `${(scrollY / max) * 100}%` : "0";
};
window.addEventListener("scroll", () => { if (!barRaf) barRaf = requestAnimationFrame(paintBar); }, { passive: true });
window.addEventListener("hashchange", () => requestAnimationFrame(paintBar));

/* ---------- Topbar (menu dropdown, search, account chip) ---------- */

initTopbar();

/* ---------- Cursor aura (underlay; no-ops on touch / reduced-motion) ---------- */

mountAura();

/* ---------- Ticker, sessions, ticks ---------- */

renderTicker(document.getElementById("ticker"), tickerSymbols.map(bySymbol));
renderMarketStatus(document.getElementById("market-status"));
setInterval(() => renderMarketStatus(document.getElementById("market-status")), 60_000);
startTicks();

/* ---------- Auth ---------- */

bootAuth(); // restore + revalidate session BEFORE first navigate (guard reads it)
const syncPro = () => setMicroTicks(isLoggedIn() && tier() === "pro"); // labeled PRO preview tape
window.addEventListener("gf:auth", () => { syncPro(); navigate(); });
syncPro();
initAlerts(); // AFTER bootAuth() — offline restores never dispatch gf:auth, so it syncs itself
initWatchlist(); // same contract: syncs itself from current auth state, reloads on gf:auth
initSidebar(); // AFTER bootAuth() too — the nav + account foot read the restored auth state (repaints on gf:auth)

window.addEventListener("hashchange", navigate);
navigate();

/* ---------- Live data (real delayed feed; falls back to sim) ---------- */

bootLive();

/* ---------- Opening gate (once per browser session) ---------- */

if (shouldShowGate()) mountGate();
