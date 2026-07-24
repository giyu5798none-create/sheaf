// Hedging & planning tools (#/tools). Four self-contained calculators that do
// arithmetic over the in-memory (sim or delayed-live) futures feed — ZERO
// fetches, so the whole page works over file:// and while logged out. Each
// panel PRINTS its formula, takes labeled number inputs (with aria-describedby
// hints), and writes results into aria-live slots; degenerate inputs render a
// plain "—". Nothing here is advice — it is transparent multiplication.

import { pageSignal } from "../router.js";
import { cash, bySymbol } from "../data.js";
import { marketMode } from "../store.js";
import { tpanelHead } from "../components.js";
import { esc } from "../format.js";
import { HEDGE_CONTRACTS, BU_PER_TONNE, breakEvenCents, revenuePerAcre, toContractUnit, hedgeRatio, actualCoveragePct, priceMovePnl, centsPerBuToUsdPerTonne } from "../hedging.js";

// The cash side is always fixtures; only the FUTURES side's provenance moves,
// so the word tracks marketMode() and repaints on gf:data {scope:"mode"}.
const basisNote = () => `Simulated cash fixtures — CBOT futures from the ${
  marketMode().state === "sim" ? "simulated" : "delayed"} feed; basis illustrative.`;

/* ---------- small local formatters ---------- */

const DASH = "—";
const isNum = (v) => (typeof v === "number" && isFinite(v));
// Read a number input; blank / non-numeric → null (drives the "—" fallbacks).
const val = (input) => {
  if (!input || input.value.trim() === "") return null;
  const n = Number(input.value);
  return isFinite(n) ? n : null;
};
const signed = (n, dp = 2) => (n > 0 ? "+" : "") + n.toFixed(dp);
const fmt = (n, dp = 2) => (isNum(n) ? n.toFixed(dp) : DASH);

// Grain contracts quoted in ¢/bu — the ones break-even makes sense against.
const GRAIN_BU = ["ZC", "ZW", "KE", "ZS", "ZO"];
// Every hedgeable contract, for the ratio + price-move pickers.
const ALL_SYMS = Object.keys(HEDGE_CONTRACTS);

// Cash fixture → reference futures pairing for the basis view. `kind` says how
// the fixture value relates to the futures print:
//   basis          — value IS a quoted basis (¢/bu); cash is implied = fut + basis
//   eurt           — value is an outright €/t cash; basis = cash − fut (both €/t)
//   usdt_from_cents— value is an outright $/t cash; fut ¢/bu is converted to $/t
//                    via ×BU_PER_TONNE.wheat before subtracting (labeled).
const BASIS_MAP = {
  "Corn CIF NOLA":           { sym: "ZC",  kind: "basis" },
  "SRW FOB US Gulf":         { sym: "ZW",  kind: "basis" },
  "Soybeans CIF NOLA":       { sym: "ZS",  kind: "basis" },
  "Milling wheat FOB Rouen": { sym: "EBM", kind: "eurt" },
  "Corn FOB Bordeaux":       { sym: "EMA", kind: "eurt" },
  "Wheat 11.5% FOB Odesa":   { sym: "ZW",  kind: "usdt_from_cents" },
};

function optionList(syms, sel) {
  return syms.map((s) => {
    const c = HEDGE_CONTRACTS[s];
    return `<option value="${esc(s)}"${s === sel ? " selected" : ""}>${esc(s)} · ${esc(c.name)}</option>`;
  }).join("");
}

// One labeled number field with an aria-describedby hint.
function numField(id, label, hint, attrs = "") {
  return `
    <div class="tf-field">
      <label for="${esc(id)}">${esc(label)}</label>
      <input class="tf-num" id="${esc(id)}" type="number" inputmode="decimal" autocomplete="off"
        aria-describedby="${esc(id)}-hint" ${/* safe: fixed attr fragment from in-file callers */ attrs}>
      <p class="tf-hint" id="${esc(id)}-hint">${esc(hint)}</p>
    </div>`;
}

export function render(el) {
  const sig = pageSignal();

  el.innerHTML = `
    <header class="page-head">
      <span class="microlabel">Planning tools — arithmetic on the delayed/simulated feed. Not investment advice.</span>
      <h1>Hedging &amp; planning tools</h1>
      <p>Four back-of-the-envelope calculators — cash basis, planting break-even, hedge ratio, and price-move impact — computed live against the board upstairs. Every formula is shown; nothing here is a recommendation.</p>
    </header>

    <div class="tools-grid">

      <section class="tpanel tool-card" aria-labelledby="tf-basis-h">
        ${tpanelHead(`<span id="tf-basis-h">Cash basis</span>`, "basis = cash − futures")}
        <div class="tool-body">
          <p class="tool-formula" aria-hidden="true">basis = cash − futures &nbsp;(same unit)</p>
          <p class="tf-note" id="tf-basis-note">${basisNote()}</p>
          <div class="tf-basis-wrap" id="tf-basis-wrap" aria-live="polite"></div>
        </div>
      </section>

      <section class="tpanel tool-card" aria-labelledby="tf-be-h">
        ${tpanelHead(`<span id="tf-be-h">Planting break-even</span>`, "¢/bu the board must reach")}
        <div class="tool-body">
          <p class="tool-formula" aria-hidden="true">BE ¢/bu = (cost $/ac ÷ yield bu/ac) × 100 − basis ¢</p>
          ${numField("be-cost", "Cost", "Total cost of production, $ per acre", 'min="0" step="1" placeholder="600"')}
          ${numField("be-yield", "Yield", "Expected yield, bushels per acre", 'min="0" step="1" placeholder="180"')}
          ${numField("be-basis", "Local basis", "Cash minus futures at your elevator, ¢/bu (negative = under)", 'step="1" placeholder="-30"')}
          <div class="tf-field">
            <label for="be-sym">Revenue vs futures</label>
            <select class="tf-num" id="be-sym" aria-describedby="be-sym-hint">${optionList(GRAIN_BU, "ZC")}</select>
            <p class="tf-hint" id="be-sym-hint">Board used for the revenue-at-current-futures line</p>
          </div>
          <div class="tf-result" role="status" aria-live="polite" id="be-out">
            <div class="tf-big"><span class="tf-big-val">${DASH}</span> <span class="tf-big-unit">¢/bu break-even</span></div>
            <p class="tf-sub" id="be-rev">Enter cost and yield to see revenue at the current board.</p>
          </div>
        </div>
      </section>

      <section class="tpanel tool-card" aria-labelledby="tf-hr-h">
        ${tpanelHead(`<span id="tf-hr-h">Hedge ratio</span>`, "how many contracts to sell")}
        <div class="tool-body">
          <p class="tool-formula" aria-hidden="true">contracts = production × coverage% ÷ contract size</p>
          <div class="tf-field">
            <label for="hr-sym">Contract</label>
            <select class="tf-num" id="hr-sym" aria-describedby="hr-sym-hint">${optionList(ALL_SYMS, "ZC")}</select>
            <p class="tf-hint" id="hr-sym-hint">Contract size is filled in from the reference table</p>
          </div>
          <div class="tf-field">
            <label for="hr-prod">Production</label>
            <div class="tf-inline">
              <input class="tf-num" id="hr-prod" type="number" inputmode="decimal" autocomplete="off"
                min="0" step="any" placeholder="50000" aria-describedby="hr-prod-hint">
              <div class="tf-seg" role="group" aria-label="Production unit">
                <button type="button" class="tf-pill" data-unit="bu" aria-pressed="true">bu</button>
                <button type="button" class="tf-pill" data-unit="t" aria-pressed="false">t</button>
              </div>
            </div>
            <p class="tf-hint" id="hr-prod-hint">Total quantity to hedge; toggle bushels or tonnes</p>
          </div>
          ${numField("hr-cov", "Coverage", "Share of production to hedge, % (0–200)", 'min="0" max="200" step="1" placeholder="100"')}
          <div class="tf-result" role="status" aria-live="polite" id="hr-out">
            <div class="tf-big"><span class="tf-big-val">${DASH}</span> <span class="tf-big-unit">contracts (exact)</span></div>
            <p class="tf-sub" id="hr-sub">Sell whole contracts — the floor covers you without over-hedging.</p>
            <p class="tf-warn" id="hr-warn" hidden></p>
          </div>
        </div>
      </section>

      <section class="tpanel tool-card" aria-labelledby="tf-pm-h">
        ${tpanelHead(`<span id="tf-pm-h">Price-move impact</span>`, "mark-to-market on a move")}
        <div class="tool-body">
          <p class="tool-formula" aria-hidden="true">P&amp;L = (move ÷ tick) × tick value × contracts</p>
          <div class="tf-field">
            <label for="pm-sym">Contract</label>
            <select class="tf-num" id="pm-sym" aria-describedby="pm-sym-hint">${optionList(ALL_SYMS, "ZC")}</select>
            <p class="tf-hint" id="pm-sym-hint">Tick size and tick value come from the reference table</p>
          </div>
          ${numField("pm-move", "Price move", "Change in the futures price, in quote units (e.g. ¢/bu)", 'step="any" placeholder="5"')}
          ${numField("pm-ct", "Contracts", "Number of contracts held", 'min="0" step="1" placeholder="2"')}
          <div class="tf-field">
            <label for="pm-side">Position</label>
            <select class="tf-num" id="pm-side" aria-describedby="pm-side-hint">
              <option value="long" selected>Long (bought futures)</option>
              <option value="short">Short hedge (sold futures)</option>
            </select>
            <p class="tf-hint" id="pm-side-hint">A short hedge is the mirror image — it gains when the board falls</p>
          </div>
          <div class="tf-result" role="status" aria-live="polite" id="pm-out">
            <div class="tf-big"><span class="tf-big-val">${DASH}</span> <span class="tf-big-unit" id="pm-unit">P&amp;L</span></div>
            <p class="tf-sub" id="pm-sub">Mark-to-market swing — NOT exchange margin.</p>
          </div>
        </div>
      </section>

    </div>`;

  const $ = (id) => el.querySelector(`#${id}`);

  /* ---------- 1. Cash basis ---------- */

  function basisRow(c) {
    const map = BASIS_MAP[c.name];
    const cashVal = parseFloat(c.val);
    if (!map || !isNum(cashVal)) {
      return `<tr><td class="tf-b-name"><b>${esc(c.name)}</b><span>${esc(c.sub || "")}</span></td>
        <td class="tf-b-ref">${DASH}</td><td class="tf-b-basis">${DASH}</td></tr>`;
    }
    const fut = bySymbol(map.sym);
    const futLast = fut ? fut.last : null;
    let cashOut = DASH, refOut = DASH, basisVal = null, unit = "", note = "";

    if (map.kind === "basis") {
      // Fixture value is the quoted basis; cash is implied = futures + basis.
      unit = "¢/bu";
      basisVal = cashVal;
      if (isNum(futLast)) {
        cashOut = `${fmt(futLast + cashVal, 1)} ${unit}`;
        refOut = `${esc(map.sym)} ${fmt(futLast, 1)}`;
        note = "cash implied from quoted basis";
      }
    } else if (map.kind === "eurt") {
      unit = "€/t";
      cashOut = `${fmt(cashVal, 2)} ${unit}`;
      if (isNum(futLast)) {
        basisVal = cashVal - futLast;
        refOut = `${esc(map.sym)} ${fmt(futLast, 2)}`;
      }
    } else if (map.kind === "usdt_from_cents") {
      unit = "$/t";
      cashOut = `${fmt(cashVal, 2)} ${unit}`;
      const futUsdT = centsPerBuToUsdPerTonne(futLast, BU_PER_TONNE.wheat);
      if (isNum(futUsdT)) {
        basisVal = cashVal - futUsdT;
        refOut = `${esc(map.sym)} ${fmt(futUsdT, 2)} $/t`;
        note = `${esc(map.sym)} ¢/bu × ${BU_PER_TONNE.wheat} → $/t`;
      }
    }

    const basisTxt = isNum(basisVal) ? `${signed(basisVal, unit === "¢/bu" ? 1 : 2)} ${unit}` : DASH;
    const cls = isNum(basisVal) ? (basisVal >= 0 ? "up" : "down") : "";
    return `<tr>
      <td class="tf-b-name"><b>${esc(c.name)}</b><span>${esc(c.sub || "")} · cash ${cashOut}</span></td>
      <td class="tf-b-ref">${refOut}${note ? `<span class="tf-b-note">${esc(note)}</span>` : ""}</td>
      <td class="tf-b-basis ${cls}">${basisTxt}</td>
    </tr>`;
  }

  function paintBasis() {
    const wrap = $("tf-basis-wrap");
    if (!wrap) return;
    wrap.innerHTML = `
      <table class="tf-basis">
        <thead><tr><th scope="col">Cash market</th><th scope="col">Ref futures</th><th scope="col">Basis</th></tr></thead>
        <tbody>${cash.map(basisRow).join("")}</tbody>
      </table>`;
  }

  /* ---------- 2. Break-even ---------- */

  const beCost = $("be-cost"), beYield = $("be-yield"), beBasis = $("be-basis"), beSym = $("be-sym");
  const beVal = $("be-out").querySelector(".tf-big-val"), beRev = $("be-rev");

  function paintBE() {
    const cost = val(beCost), y = val(beYield), b = val(beBasis) ?? 0;
    const be = breakEvenCents(cost, y, b);
    beVal.textContent = isNum(be) ? fmt(be, 2) : DASH;

    const fut = bySymbol(beSym.value);
    const rev = revenuePerAcre(fut ? fut.last : null, b, y);
    if (isNum(rev) && isNum(cost)) {
      const net = rev - cost;
      beRev.innerHTML = `At ${esc(beSym.value)} ${fmt(fut.last, 2)}¢ + basis: revenue <b>$${fmt(rev, 0)}/ac</b> vs cost $${fmt(cost, 0)}/ac → `
        + `<span class="${net >= 0 ? "up" : "down"}">${net >= 0 ? "+" : "−"}$${fmt(Math.abs(net), 0)}/ac</span>`;
    } else if (isNum(rev)) {
      beRev.innerHTML = `At ${esc(beSym.value)} ${fmt(fut.last, 2)}¢ + basis: revenue <b>$${fmt(rev, 0)}/ac</b>.`;
    } else {
      beRev.textContent = "Enter cost and yield to see revenue at the current board.";
    }
  }

  /* ---------- 3. Hedge ratio ---------- */

  const hrSym = $("hr-sym"), hrProd = $("hr-prod"), hrCov = $("hr-cov");
  const hrVal = $("hr-out").querySelector(".tf-big-val"), hrSub = $("hr-sub"), hrWarn = $("hr-warn");
  let hrUnit = "bu";

  function paintHR() {
    const c = HEDGE_CONTRACTS[hrSym.value];
    let cov = val(hrCov);
    // Clamp coverage to 0–200; reflect the clamp back into the field.
    if (isNum(cov)) {
      const clamped = Math.max(0, Math.min(200, cov));
      if (clamped !== cov) { hrCov.value = String(clamped); cov = clamped; }
    }
    const prodNative = toContractUnit(val(hrProd), hrUnit, c);
    const exact = hedgeRatio(prodNative, cov, c.size);

    if (!isNum(exact)) {
      hrVal.textContent = DASH;
      hrWarn.hidden = true;
      if (val(hrProd) != null && prodNative == null) {
        hrSub.textContent = `No bushel/tonne factor for ${c.name} — enter production in ${c.unit}.`;
      } else {
        hrSub.textContent = `Sell whole contracts — the floor covers you without over-hedging.`;
      }
      return;
    }

    const floor = Math.floor(exact);
    const actual = actualCoveragePct(floor, c.size, prodNative);
    hrVal.textContent = fmt(exact, 2);
    hrSub.innerHTML = `Floor <b>${floor}</b> contract${floor === 1 ? "" : "s"} `
      + `= ${floor * c.size} ${esc(c.unit)} · covers <b>${isNum(actual) ? fmt(actual, 1) : DASH}%</b> of production.`;

    if (isNum(cov) && cov >= 100) {
      hrWarn.hidden = false;
      hrWarn.textContent = `Over-hedged: ${fmt(cov, 0)}% coverage sells more than your expected production.`;
    } else {
      hrWarn.hidden = true;
    }
  }

  // Unit toggle (bushels / tonnes).
  el.querySelectorAll(".tf-seg .tf-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.getAttribute("aria-pressed") === "true") return;
      el.querySelectorAll(".tf-seg .tf-pill").forEach((b) => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      hrUnit = btn.dataset.unit;
      paintHR();
    }, { signal: sig });
  });

  /* ---------- 4. Price-move impact ---------- */

  const pmSym = $("pm-sym"), pmMove = $("pm-move"), pmCt = $("pm-ct"), pmSide = $("pm-side");
  const pmVal = $("pm-out").querySelector(".tf-big-val"), pmUnit = $("pm-unit"), pmSub = $("pm-sub");

  function paintPM() {
    const c = HEDGE_CONTRACTS[pmSym.value];
    const pnl = priceMovePnl(val(pmMove), c.tick, c.tickValue, val(pmCt), pmSide.value);
    pmUnit.textContent = `${c.currency} P&L`;
    if (!isNum(pnl)) {
      pmVal.textContent = DASH;
      pmVal.className = "tf-big-val";
      pmSub.textContent = "Mark-to-market swing — NOT exchange margin.";
      return;
    }
    pmVal.textContent = `${pnl < 0 ? "−" : "+"}${c.currency}${fmt(Math.abs(pnl), 2)}`;
    pmVal.className = "tf-big-val " + (pnl > 0 ? "up" : pnl < 0 ? "down" : "");
    pmSub.innerHTML = `${c.tick} tick = ${c.currency}${fmt(c.tickValue, 2)} · ${val(pmCt) ?? 0} contract(s). `
      + `Mark-to-market swing — NOT exchange margin.`;
  }

  /* ---------- wiring ---------- */

  [beCost, beYield, beBasis].forEach((n) => n.addEventListener("input", paintBE, { signal: sig }));
  beSym.addEventListener("change", paintBE, { signal: sig });
  [hrProd, hrCov].forEach((n) => n.addEventListener("input", paintHR, { signal: sig }));
  hrSym.addEventListener("change", paintHR, { signal: sig });
  [pmMove, pmCt].forEach((n) => n.addEventListener("input", paintPM, { signal: sig }));
  [pmSym, pmSide].forEach((n) => n.addEventListener("change", paintPM, { signal: sig }));

  // Live board moves ripple into the two futures-dependent panels only.
  window.addEventListener("gf:tick", () => { paintBasis(); paintBE(); }, { signal: sig });

  // Feed provenance can change with no tick at all (backend death, closed
  // session) — relabel on the broadcast rather than trusting the tape.
  window.addEventListener("gf:data", (ev) => {
    if (ev.detail.scope !== "mode") return;
    const n = $("tf-basis-note");
    if (n) n.textContent = basisNote();
  }, { signal: sig });

  paintBasis();
  paintBE();
  paintHR();
  paintPM();
}
