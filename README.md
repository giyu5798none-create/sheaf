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

## Deploy it

Not deployed anywhere yet. [docs/deploy.md](docs/deploy.md) is the runbook:
target architecture (one reverse proxy serving the static app and proxying
`/api`), a Caddy config carrying the security headers verbatim, the full
environment table, backups, updates, and a go-live checklist keyed to the
review's findings. `python3 tools/smoke.py <base-url>` is the post-deploy
check — it verifies the app is served, the headers survived the proxy, and
the paywall refuses an anonymous caller.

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
│   ├── deploy.md            # localhost → URL: Caddy, env, backups, go-live checklist
│   └── design.md            # Theme tokens, palette validation, conventions
├── frontend/                # No-build vanilla JS app (ES modules)
│   ├── index.html
│   ├── serve.py             # python3 serve.py [port] → http://127.0.0.1:4173
│   ├── styles/              # tokens.css, app.css (single chrome theme)
│   └── src/                 # data.js fixtures + live adapter, pages/, radar.js, components
├── backend/                 # FastAPI + SQLite ingest/serve — see backend/README.md
└── tools/
    ├── build_share.py       # single-file share build (offline sim, or --snapshot for real data)
    ├── check_frontend.py    # frontend guardrails (pre-commit gate)
    └── smoke.py             # post-deploy sanity check against a live URL
```

## Data honesty (house rule)

The topbar badge computes provenance (`DELAYED ~10 MIN` / `MIXED` / `SIMULATED` /
`STALE · Xm`) from actual fetch ages; boards carry an "as of" line; simulated
rows and panels are tagged `SIM`; bid/ask columns are labeled indicative (delayed
feeds carry no order book); the Grain Radar tilt is a transparent mechanical
average that is explicitly **not investment advice**. Prices are delayed and
unofficial — this is a pre-launch preview, not investment advice. Feed licensing
notes: [docs/data-sources.md](docs/data-sources.md).

## Telemetry (what we collect)

Sheaf logs its own product usage, to its own backend. There are no third-party
analytics SDKs — the [Content-Security-Policy](frontend/serve.py) would block
them anyway — no advertising pixels, and no cookies used for tracking. The
complete list of events, enforced by an allowlist in
[backend/app/api/telemetry.py](backend/app/api/telemetry.py) (a test asserts
this list and that allowlist stay identical):

- `page_view` — which route was opened (and, on the home route, whether it rendered the landing page or the dashboard)
- `star_add` — a symbol was added to a watchlist, personal or shared
- `alert_create` — a price alert was created
- `paywall_view` — a Pro upsell was shown, which feature, and whether it was the dialog or the page teaser
- `paywall_cta` — that upsell's button was clicked
- `trial_start` — a free trial began
- `radar_view` — the Grain Radar was opened
- `radar_pin` — the pinned free grain was changed
- `flip_feed_view` — the posture-flip feed rendered, and how many flips it held
- `checkout_start` — a subscription checkout was opened
- `client_error` — a JavaScript error fired in the browser (message and source, truncated), so a broken build is visible without asking anyone to report it

What is deliberately absent: **no IP addresses** and **no user agents** — the
endpoint never reads either, which is why it also has no per-IP rate limiting.
Timestamps are the server's, not the browser's. The session id in each event is
a random per-tab value that is *not* derived from your login token. Event
properties are limited to the keys listed above and capped in size, so a stray
value cannot ride along.

Events are kept **90 days**, then deleted by a daily job. Signed-out visits are
recorded with no account attached; deleting your account unlinks its events
(the row survives with no user) rather than leaving them attributed. The
`?demo=1` sandbox and the offline share build send nothing at all.

Reading the numbers: `backend/scripts/metrics_report.py --from 2026-07-01 --to 2026-07-26`.

*Secrets (`backend/.env`) and the SQLite database are gitignored and never committed.*
