// Compatibility barrel (E1). data.js was decomposed with ZERO behavior change:
//   fixtures.js — static contract definitions, spec tables, side-panel fixtures
//   sessions.js — exchange session-hours logic (pure functions)
//   store.js    — the mutable market store (contracts/news/regions/dataMode/…),
//                 bySymbol, repairQuote — see its header for the mutation contract
//   sim.js      — the sim tick loops + PRO micro-ticks
// Every pre-split public name is re-exported here so existing importers keep
// working unchanged. New code should import from the specific module instead.
// (Single-line NAMED re-exports only — the share bundler contract, check 2.)

export { categories, tickerSymbols, exchanges, benchmarks, specsFor, spreads, cash, reportCalendar } from "./fixtures.js";
export { cbotOpenAt, euronextOpenAt, globexOpenAt, sessionOpen } from "./sessions.js";
export { repairQuote, contracts, dailyBars, bySymbol, liveSymbols, replaceDaily, dataMode, fxPairs, news, regionStatus, regions } from "./store.js";
export { microTicksOn, setMicroTicks, startTicks } from "./sim.js";
