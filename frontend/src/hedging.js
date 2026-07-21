// Hedging & planning math — PURE functions + numeric reference tables. No DOM,
// no fetches, no imports: everything here is arithmetic over frozen constants,
// so it is trivially file://-safe and unit-testable. pages/tools.js is the only
// consumer; it wires these to inputs and the (sim/delayed) futures feed.
//
// Every function returns `null` on a degenerate input (missing/NaN value or a
// zero denominator) so the UI can render a plain "—" instead of "NaN"/"Infinity".

/* ---------- Contract reference table ----------
   size       = one contract's deliverable quantity, in `unit`.
   tick       = minimum price increment, in the contract's quote unit
                (¢/bu for CBOT grains, $/short-ton, ¢/lb, $/cwt, C$/t, €/t).
   tickValue  = money moved by ONE tick on ONE contract, in `currency`
                (= size × tick, in the quote's money units).
   commodity  = key into BU_PER_TONNE for the bushel⇄tonne toggle; null where
                no honest whole-grain bushel equivalence exists (meal, oil,
                rice, canola, rapeseed, oats) — those simply won't cross-convert.
   Values are hand-checked against data.js SPECS and CME/Euronext contract
   specs; NO margin figures by policy (they churn and a stale one misleads). */
export const HEDGE_CONTRACTS = {
  // CBOT grains & oilseeds — 5,000 bu, ¼¢ tick = $12.50/tick
  ZC:  { name: "Corn",          venue: "CBOT",       size: 5000,  unit: "bu",         tick: 0.25,  tickValue: 12.50, currency: "$",  commodity: "corn" },
  ZW:  { name: "Wheat (SRW)",   venue: "CBOT",       size: 5000,  unit: "bu",         tick: 0.25,  tickValue: 12.50, currency: "$",  commodity: "wheat" },
  KE:  { name: "Wheat (HRW)",   venue: "CBOT",       size: 5000,  unit: "bu",         tick: 0.25,  tickValue: 12.50, currency: "$",  commodity: "wheat" },
  ZS:  { name: "Soybeans",      venue: "CBOT",       size: 5000,  unit: "bu",         tick: 0.25,  tickValue: 12.50, currency: "$",  commodity: "soybeans" },
  ZO:  { name: "Oats",          venue: "CBOT",       size: 5000,  unit: "bu",         tick: 0.25,  tickValue: 12.50, currency: "$",  commodity: null },
  // CBOT products — bespoke sizes
  ZM:  { name: "Soybean meal",  venue: "CBOT",       size: 100,   unit: "short tons", tick: 0.10,  tickValue: 10.00, currency: "$",  commodity: null },
  ZL:  { name: "Soybean oil",   venue: "CBOT",       size: 60000, unit: "lb",         tick: 0.01,  tickValue: 6.00,  currency: "$",  commodity: null },
  ZR:  { name: "Rough rice",    venue: "CBOT",       size: 2000,  unit: "cwt",        tick: 0.005, tickValue: 10.00, currency: "$",  commodity: null },
  // ICE Canada — canola, priced C$/t
  RS:  { name: "Canola",        venue: "ICE Canada", size: 20,    unit: "t",          tick: 0.10,  tickValue: 2.00,  currency: "C$", commodity: null },
  // Euronext (MATIF) — 50 t, €0.25 tick = €12.50/tick
  EBM: { name: "Milling wheat", venue: "Euronext",   size: 50,    unit: "t",          tick: 0.25,  tickValue: 12.50, currency: "€",  commodity: "wheat" },
  ECO: { name: "Rapeseed",      venue: "Euronext",   size: 50,    unit: "t",          tick: 0.25,  tickValue: 12.50, currency: "€",  commodity: null },
  EMA: { name: "Corn",          venue: "Euronext",   size: 50,    unit: "t",          tick: 0.25,  tickValue: 12.50, currency: "€",  commodity: "corn" },
};

// Bushels per metric tonne, by crop (US standard test weights). Used for the
// hedge-ratio unit toggle and the $/tonne basis conversion. Only crops with a
// standard, unambiguous factor are listed.
export const BU_PER_TONNE = { corn: 39.3680, wheat: 36.7437, soybeans: 36.7437 };

const num = (v) => (typeof v === "number" && isFinite(v));

/* ---------- 1. Basis ---------- */

// basis = cash − futures. Caller MUST pass both in the SAME unit (convert
// futures first where the cash quote lives in a different unit).
export function basis(cash, futures) {
  if (!num(cash) || !num(futures)) return null;
  return cash - futures;
}

// A ¢/bu futures price expressed as $/tonne: ($/bu) × (bu/tonne).
// = (cents / 100) × buPerTonne. Powers the "ZW $/t via ×36.7437" basis row.
export function centsPerBuToUsdPerTonne(cents, buPerTonne) {
  if (!num(cents) || !buPerTonne) return null;
  return (cents / 100) * buPerTonne;
}

/* ---------- 2. Break-even ---------- */

// Break-even futures price in ¢/bu:
//   BE ¢/bu = (cost $/ac ÷ yield bu/ac) × 100 − basis¢
// Zero yield → null (the UI prints "—").
export function breakEvenCents(costPerAcre, yieldPerAcre, basisCents) {
  if (!num(costPerAcre) || !yieldPerAcre || !num(yieldPerAcre)) return null;
  return (costPerAcre / yieldPerAcre) * 100 - (num(basisCents) ? basisCents : 0);
}

// Gross revenue $/ac at a given futures price: cash = futures + basis, then
//   revenue $/ac = (cash ¢/bu ÷ 100) × yield bu/ac.
export function revenuePerAcre(futuresCents, basisCents, yieldPerAcre) {
  if (!num(futuresCents) || !num(yieldPerAcre)) return null;
  const cashCents = futuresCents + (num(basisCents) ? basisCents : 0);
  return (cashCents / 100) * yieldPerAcre;
}

/* ---------- 3. Hedge ratio ---------- */

// Convert a production quantity into a contract's NATIVE size unit. Only the
// bushel⇄tonne pair is supported (via BU_PER_TONNE for the contract's crop);
// any other mismatch (e.g. tonnes vs short tons / lb / cwt) returns null so the
// UI shows "—" rather than a fabricated conversion.
export function toContractUnit(qty, inputUnit, contract) {
  if (!num(qty) || !contract) return null;
  const native = contract.unit;
  if (inputUnit === native) return qty;
  const f = contract.commodity ? BU_PER_TONNE[contract.commodity] : null;
  if (!f) return null;
  if (native === "bu" && inputUnit === "t") return qty * f; // tonnes → bushels
  if (native === "t" && inputUnit === "bu") return qty / f; // bushels → tonnes
  return null;
}

// Exact contracts to hedge:
//   contracts = production(native) × coverage% ÷ contract size.
export function hedgeRatio(productionNative, coveragePct, size) {
  if (!num(productionNative) || !num(coveragePct) || !size) return null;
  return productionNative * (coveragePct / 100) / size;
}

// Coverage actually achieved once you round DOWN to whole contracts:
//   actual% = (contracts × size) ÷ production(native) × 100.
export function actualCoveragePct(contracts, size, productionNative) {
  if (!num(contracts) || !size || !productionNative) return null;
  return (contracts * size) / productionNative * 100;
}

/* ---------- 4. Price-move impact ---------- */

// Mark-to-market P&L for a price move on a futures hedge:
//   P&L = (move ÷ tick) × tickValue × contracts
// A LONG position gains on a positive move; a SHORT hedge is the mirror image,
// so the sign flips. NOT margin — this is pure mark-to-market swing.
export function priceMovePnl(move, tick, tickValue, contracts, side) {
  if (!num(move) || !tick || !num(tickValue) || !num(contracts)) return null;
  const magnitude = (move / tick) * tickValue * contracts;
  return side === "short" ? -magnitude : magnitude;
}
