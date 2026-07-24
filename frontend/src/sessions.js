/* ---------- Exchange sessions (single source of truth) ----------
   components.js renders the session countdown chips from these SAME functions,
   and the sim/micro tick loops (sim.js) gate on sessionOpen() — so a market the
   chips call "Closed" can never keep visibly ticking (session-closed honesty).
   Regular weekly sessions + weekend closure only; the backend's
   market_hours.py carries the US holiday calendar server-side. */

function nowIn(tz, date = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", hour: "numeric", minute: "numeric", hour12: false,
  }).formatToParts(date);
  const get = (k) => p.find((x) => x.type === k).value;
  return { day: get("weekday"), mins: (parseInt(get("hour"), 10) % 24) * 60 + parseInt(get("minute"), 10) };
}

export function cbotOpenAt(date = new Date()) {
  const { day, mins } = nowIn("America/Chicago", date);
  const wk = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day);
  if (day === "Sun" && mins >= 19 * 60) return true;
  if (wk && (mins < 7 * 60 + 45 || mins >= 19 * 60)) return day !== "Fri" || mins < 7 * 60 + 45;
  if (wk && mins >= 8 * 60 + 30 && mins < 13 * 60 + 20) return true;
  return false;
}

export function euronextOpenAt(date = new Date()) {
  const { day, mins } = nowIn("Europe/Paris", date);
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day) && mins >= 10 * 60 + 45 && mins < 18 * 60 + 30;
}

// Simplified umbrella session for the nearly-24h Globex-family venues
// (CME/COMEX/NYMEX/ICE energies+metals+softs, FX): Sun 17:00 CT open,
// daily 16:00–17:00 CT maintenance break, Fri 16:00 CT close.
export function globexOpenAt(date = new Date()) {
  const { day, mins } = nowIn("America/Chicago", date);
  if (day === "Sat") return false;
  if (day === "Sun") return mins >= 17 * 60;
  if (day === "Fri") return mins < 16 * 60;
  return mins < 16 * 60 || mins >= 17 * 60;
}

// Category → session gate for the tick loops. Grains ride CBOT hours (RS on
// ICE Canada is approximated by the same window — it is a sim symbol),
// Euronext its own; every other category (energy, metals, softs, livestock,
// indices, FX — the "24H" tape) rides the Globex umbrella, so it keeps
// ticking round the clock EXCEPT Saturdays and the 16:00–17:00 CT break.
// Cached ~30s: the 300ms micro beat must not build an Intl formatter per tick.
const SESSION_CACHE_MS = 30_000;
let sessAt = 0, sessCbot = false, sessEuro = false, sessGlobex = false;
export function sessionOpen(category) {
  const t = Date.now();
  if (t - sessAt > SESSION_CACHE_MS) {
    const d = new Date(t);
    sessAt = t;
    sessCbot = cbotOpenAt(d);
    sessEuro = euronextOpenAt(d);
    sessGlobex = globexOpenAt(d);
  }
  if (category === "Grains & Oilseeds") return sessCbot;
  if (category === "Euronext") return sessEuro;
  return sessGlobex;
}
