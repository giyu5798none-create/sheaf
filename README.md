# Sheaf

A terminal for physical grain traders — futures prices, CFTC positioning, USDA
balance sheets, weather anomalies, crop conditions, and news, synthesized into
one desk. Delayed feeds, with everything that isn't real clearly labeled.

> **Naming note (history):** the product is **Sheaf**, and so are its storage
> keys, env vars, and database file. The codebase started life as *grainflow*,
> which survives in the Python package (`backend/app`), this checkout's
> directory name, and the deprecated `GRAINFLOW_*` env fallbacks — renaming the
> package is import churn for no user-visible gain, so it stays. Pre-rebrand
> browser storage and databases migrate themselves; the shims retire 2026-10-23.

**The thesis.** Real-time exchange data isn't freely licensable, so the moat
isn't speed — it's *analytical value that makes a ~10-minute delay irrelevant*:
synthesis, context, and workflow, not tick-chasing. Everything is provenance-
labeled and nothing fabricates a directional call.

**Stack.** A hash-routed **vanilla-JS frontend** (no build step, no Node) plus a
**FastAPI + SQLite backend** that ingests **real delayed data**: CBOT and other
futures via an unofficial delayed feed (~10 min, dev-only), CFTC managed-money
positioning (COT), USDA FAS PSD balance sheets, weather anomalies (Open-Meteo +
NASA POWER), USDA NASS crop conditions, and GDELT news. ~48 instruments are real
/ 4 are labeled simulated (Euronext MATIF + canola have no free feed); cash
basis is illustrative/simulated. Accounts, sessions, tiers, watchlists, and price
alerts are backed by the API.

**Pages.** Dashboard (dense ops overview) · Markets (52-instrument board +
spreads + FX + live cash & basis + heatmap + movers + wire) · **Grain Radar**
(per-grain market-state synthesis — a transparent, mechanical posture from
momentum, positioning percentile, stocks-to-use, weather stress, and curve
structure) · Screener · **Positioning** (CFTC) · **S&D** (USDA balance sheets +
stocks-to-use trend) · News & Calendar · Weather & Crops · Tools (hedging
calculators) · My Space (free-form Pro desk) · Contract detail (candles with
SMA/RSI/MACD/Bollinger, forward curve, managed-money, alerts).

## Run it (local)

No Node.js anywhere — the frontend is deliberately no-build.

```bash
# Backend (Python 3.9+). The SQLite DB auto-creates on startup.
cd backend                       # from the repo root
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
# --no-proxy-headers: the app resolves client IPs itself (TRUST_PROXY in
# backend/.env) — uvicorn's default proxy-header handling trusts loopback
# peers' X-Forwarded-For, which would let local clients spoof throttle scopes.
.venv/bin/python -m uvicorn app.main:app --port 8000 --no-proxy-headers

# Frontend (separate terminal)
cd frontend                      # from the repo root
python3 serve.py                 # → http://127.0.0.1:4173
```

Open <http://localhost:4173>. Optional real fundamentals need free keys in
`backend/.env` (`NASS_API_KEY`, `FAS_API_KEY`); without them the keyless futures
+ weather still load and the USDA crop/S&D panels show an honest "add a key"
state. With no backend at all, the frontend degrades to labeled simulated data.

Setup detail, the real-vs-simulated matrix, and verification commands live in
[backend/README.md](backend/README.md).

## Checks (the pre-commit gate)

Two commands are the gate before any commit — both run offline, no Node needed:

```bash
# Frontend guardrails (stdlib Python, <1s): XSS discipline on every markup
# template, the share-bundler module contract, gf: listener lifecycle.
python3 tools/check_frontend.py

# Backend tests (~12s, offline; temp DB per session)
cd backend && .venv/bin/python -m pytest -q
```

`tools/check_frontend.py` exits non-zero on findings; `--verbose` lists the
reviewed `// safe:` suppressions, and the header comment documents the safety
grammar + suppression conventions. Optional git wiring:

```bash
python3 tools/check_frontend.py --install-hook
```

installs `.git/hooks/pre-commit` that runs the frontend check on every commit
and pytest only when `backend/` files are staged (it refuses to overwrite a
pre-existing foreign hook).

## Repo layout

```
sheaf/
├── docs/
│   ├── data-sources.md      # Every feed: access, cost, latency, licensing
│   └── design.md            # Theme tokens, palette validation, conventions
├── frontend/                # No-build vanilla JS app (ES modules)
│   ├── index.html
│   ├── serve.py             # python3 serve.py [port] → http://127.0.0.1:4173
│   ├── styles/              # tokens.css, app.css (single chrome theme)
│   └── src/                 # data.js fixtures + live adapter, pages/, radar.js, components
├── backend/                 # FastAPI + SQLite ingest/serve — see backend/README.md
└── tools/build_share.py     # single-file share build (offline sim, or --snapshot for real data)
```

## Data honesty (house rule)

The topbar badge computes provenance (`DELAYED ~10 MIN` / `MIXED` / `SIMULATED` /
`STALE · Xm`) from actual fetch ages; boards carry an "as of" line; simulated
rows and panels are tagged `SIM`; bid/ask columns are labeled indicative (delayed
feeds carry no order book); the Grain Radar tilt is a transparent mechanical
average that is explicitly **not investment advice**. Prices are delayed and
unofficial — this is a pre-launch preview, not investment advice. Feed licensing
notes: [docs/data-sources.md](docs/data-sources.md).

*Secrets (`backend/.env`) and the SQLite database are gitignored and never committed.*
