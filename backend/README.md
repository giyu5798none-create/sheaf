# Sheaf backend

FastAPI + SQLite service that ingests **real** market, weather, and agro-climate
data and serves it to the frontend, which hydrates its fixtures in place. Built
for this machine's constraints (system Python 3.9, no Node/Homebrew/Postgres).

## What's real vs simulated (this phase)

| Data | Source | Status |
|------|--------|--------|
| CBOT grain futures (ZC ZW KE ZS ZM ZL ZO ZR) | Yahoo chart API (keyless, explicit months) | **Real, ~10 min delayed, unofficial** |
| Energies, metals, softs, livestock, dairy, indices (22 syms) | Yahoo `=F` continuous (keyless) | **Real, delayed, unofficial** |
| Spot FX (7 pairs) + dollar index | Yahoo `=X` / `DX-Y.NYB` | **Real, delayed** |
| Canola (RS) | — (Yahoo stub has no data) | Simulated |
| Accounts (signup/login/tier) | FastAPI + SQLite, pbkdf2 sessions | **Real** (`/api/auth/*`) |
| Euronext MATIF (EBM ECO EMA) | — | Simulated (no free feed; Barchart later) |
| Region weather anomalies | Open-Meteo + NASA POWER normals | **Real** |
| Agro-climate (temp/precip/solar) | NASA POWER | **Real** |
| Crop condition (% good/excellent) | USDA NASS QuickStats | Real **if** `NASS_API_KEY` set, else skipped |
| NDVI | — | Simulated + labelled (GLAM/Sentinel-2 later) |
| Open interest | — | Not in the delayed feed → shown as "—" |
| News headlines | GDELT DOC 2.0 (keyless) | **Real** (30-min poll; commodity tags by title keyword, no bull/bear impact fabricated) |
| Spreads, cash | — | Still simulated (FX panel now derives from the real spot pairs) |

Everything is labelled in the UI (topbar badge + panel notes). Nothing fake is
presented as real.

Deploying this to a real URL — reverse proxy, environment, backups, go-live
checklist — is [../docs/deploy.md](../docs/deploy.md). What follows is the
local setup.

## Setup

Python 3.9+ only. Uses a venv (never the system site-packages).

```bash
cd backend
python3 -m venv .venv
.venv/bin/pip install --upgrade pip          # pip 21 is too old for modern wheels
.venv/bin/pip install -r requirements.txt
cp .env.example .env                          # optional: add NASS_API_KEY
.venv/bin/python -m scripts.init_db           # create + seed the SQLite DB
.venv/bin/python -m uvicorn app.main:app --port 8000 --no-proxy-headers
```

`--no-proxy-headers` matters: uvicorn's own proxy-header middleware is ON by
default and trusts X-Forwarded-For from loopback peers, silently rewriting
`request.client` before the app sees it — on a localhost deployment that
lets any local client pick its own credential-throttle scope, and it
double-resolves against the app's own `TRUST_PROXY` logic. The flag makes
the app the single owner of client-IP resolution.

On this machine the venv + a serving mirror live in the session scratchpad
(the Browser-pane launcher can't read `~/Desktop`); see `.claude/launch.json`
config `grainflow-backend`. `SHEAF_DB` defaults next to the app (`sheaf.db`,
or an existing pre-rebrand `grainflow.db` — adopted with a rename suggestion
logged at startup, never moved) so the DB lands in whichever dir the app runs
from. The `GRAINFLOW_DB` / `GRAINFLOW_PORT` / `GRAINFLOW_CORS` spellings still
work as deprecated fallbacks and warn once at startup; they retire 2026-10-23.

## Running it: one scheduler, as many API workers as you like

Every process running `app.main:app` serves the complete API. **At most one of
them also runs the ingestion scheduler**, and you don't have to arrange that —
at startup each process tries for an exclusive `flock` on a lock file beside
the SQLite DB (`<db path>.scheduler.lock`). First one in wins and schedules;
the others log

```
INFO:     sheaf.scheduler — scheduler already running in another process (pid 4072) — this worker serves API only
```

and skip it. Scale workers freely:

```bash
# single process — dev, and honestly fine for production at this size
.venv/bin/python -m uvicorn app.main:app --port 8000 --no-proxy-headers

# N API workers; exactly one of them picks up the scheduler
.venv/bin/python -m uvicorn app.main:app --port 8000 --no-proxy-headers --workers 4

# a worker that must NEVER ingest, whatever the start order
SHEAF_DISABLE_SCHEDULER=1 .venv/bin/python -m uvicorn app.main:app --port 8001 --no-proxy-headers
```

Why it matters: without the lock, `--workers 4` ran every ingestion job four
times over — four times the load on upstreams that rate-limit (GDELT has
429'd us for an afternoon over far less), and four writers contending for one
SQLite file. Details and the design trade-offs are in `app/scheduler_lock.py`.

Things worth knowing:

- **An API-only worker is not a degraded one.** It reads the same DB the
  scheduler is filling, so every route answers normally; `/api/health` source
  ages just reflect whoever is ingesting. `POST /api/refresh/{source}` still
  works from any worker (it ingests inline, and the 60s per-source cooldown is
  read from `ingest_log`, so it's shared across processes too).
- **The lock is per-database, not per-machine.** A dev backend pointed at its
  own `SHEAF_DB` runs its own scheduler; a second backend on the *same* DB —
  a verify rig, a forgotten shell — quietly becomes API-only instead of
  double-ingesting.
- **It survives crashes.** The kernel drops the lock when the holder dies,
  `kill -9` included, so the next process to start takes over. There is no
  stale lock to clear by hand; the pid inside the file is diagnostic only.
- **It does not coordinate two hosts** sharing a DB over a network mount —
  `flock` is local. That isn't a supported deployment (SQLite over NFS has
  its own reasons not to).
- `SHEAF_DISABLE_SCHEDULER=1` skips the scheduler outright. The test suite
  uses the equally valid original spelling, `GF_DISABLE_SCHEDULER=1`.

## Verify

```bash
python3 scripts/probe_sources.py             # reachability of every source
curl localhost:8000/api/health               # per-source freshness + mode
curl localhost:8000/api/quotes               # ZC last ≈ real cents
curl "localhost:8000/api/bars/ZC?days=10"
curl -X POST localhost:8000/api/refresh/weather   # manual ingest of one source (or /refresh/all)
# with ADMIN_TOKEN set in .env the header is required (no header / wrong token → 403):
curl -X POST -H "X-Admin-Token: $ADMIN_TOKEN" localhost:8000/api/refresh/weather
sqlite3 sheaf.db "SELECT source,status,fetched_at FROM ingest_log ORDER BY id DESC LIMIT 10;"
```

`/api/refresh/{source}` is dev-open until `ADMIN_TOKEN` is set in `.env`:
loopback-only, and startup logs a one-line warning. With the token set, the
`X-Admin-Token` header is required from any host — the loopback check alone
is spoofable behind a reverse proxy. Either way, repeat triggers of the same
source inside 60s get a 429 (per-source cooldown, read from `ingest_log`, so
scheduler runs count too — it protects the upstream feeds, not the server).

Credential endpoints throttle through the `login_attempts` table, so limits
survive restarts: login counts *failures* — 10 per 15 min per identity, 30
per 15 min per client IP (a successful login clears its identity's tally) —
while signup and org-join count every attempt per client. Behind a reverse
proxy, set `TRUST_PROXY=1` in `.env` so throttle scopes key on the first
`X-Forwarded-For` hop instead of the proxy's own address — but only when the
proxy in front overwrites that header (trade-off documented in
`.env.example`; without the flag, all users behind the proxy share one
throttle scope).

The frontend server (`frontend/serve.py`) sends the app's security headers:
Content-Security-Policy (`script-src 'self'` is the XSS→token-theft
backstop), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
Any deploy that serves the frontend another way (nginx, Caddy, a PaaS) must
replicate those headers — the exact policy and the reasoning live at the top
of serve.py — and set `SHEAF_API` in the frontend server's environment so
the CSP `connect-src` matches the real backend origin.

## Billing (Stripe)

Off by default. Without keys the whole billing surface 503s, `/api/meta` reports
`billingConfigured: false`, and the app runs exactly as it did before — one
no-card 14-day trial per account. Nothing else degrades.

To switch it on, set all four in `.env` (any subset = off, with a startup
warning), plus `SHEAF_APP_ORIGIN` if the browser app isn't served from the first
`SHEAF_CORS` origin:

```
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_MONTHLY=price_...   # Pro monthly ($49)
STRIPE_PRICE_ANNUAL=price_...    # Pro annual ($470)
```

The endpoint must be subscribed to `checkout.session.completed` and
`customer.subscription.created|updated|deleted`. Locally:

```
stripe listen --forward-to localhost:8000/api/billing/webhook
```

**Launch-lock / promo codes** are dashboard configuration, not code: Checkout is
created with `allow_promotion_codes=True`, so any coupon + promotion code you
create in Stripe works immediately with no deploy. Nothing here is hardcoded to
a specific offer.

Two properties worth knowing before changing this code:

- **The webhook never writes `users.tier`.** Billing state lives in
  `users.subscription_status` / `subscription_current_period_end`, and
  `auth._effective_tier` resolves it at read time (org seat → subscription →
  trial). A lost or replayed webhook therefore cannot strand an account in the
  wrong plan, and access lapses on its own at the period end.
- **The webhook is authenticated solely by its Stripe signature** (it has no
  session). Unsigned or mis-signed requests are rejected with 400 before
  anything is applied, and every delivery is recorded in `billing_events` by
  event id so a retry is acknowledged rather than re-applied.

## Telemetry (F5)

`POST /api/telemetry` takes batched usage events from the frontend and stores
the ones on its allowlist in the `events` table. No configuration and no keys —
it is on wherever the backend is. The user-facing description of what this
collects lives in the root [README](../README.md#telemetry-what-we-collect);
`ALLOWED` in `app/api/telemetry.py` is what enforces it, and a test asserts the
two agree.

```bash
# one event, anonymously — always 200, stores only what's allowlisted
curl -s -X POST localhost:8000/api/telemetry -H 'Content-Type: application/json' \
  -d '{"session":"tab-abcdefgh","events":[{"name":"page_view","props":{"route":"radar"}}]}'
# {"ok":true,"stored":1}

# the funnel (defaults to the last 28 days)
.venv/bin/python -m scripts.metrics_report --from 2026-07-01 --to 2026-07-26
```

Two properties worth knowing before changing this code:

- **It never returns 4xx.** Unknown event names, unknown prop keys, malformed
  JSON, a bad session id and oversize bodies are all dropped silently with a
  200. The client fires these from a page it is about to leave and does not
  retry, so an error status buys nothing and risks a console error or a blocked
  unload. That rules out a pydantic body model (auto-422) and `_throttle_take`
  (raises 429) — the body is read raw and parsed by hand, like the Stripe
  webhook.
- **It reads no IP and no user agent**, which is also why it has no per-client
  rate limit: the throttle scopes are keyed by IP, and storing one to protect
  the other would break the promise the endpoint exists to keep. The bound is
  structural instead — ≤25 events per batch, a 32 KB body cap, per-value size
  caps, and a 90-day retention sweep that rides the daily `sessions_cleanup`
  job. Rate limiting belongs at the proxy when this deploys (G1/G3).

## Tests

```bash
cd backend
.venv/bin/pip install -r requirements-dev.txt   # pytest (+ httpx, same pin as runtime)
.venv/bin/python -m pytest -q                   # ~76 tests, ~12s, all offline
```

Run from `backend/` (`python -m pytest` puts the cwd on `sys.path`, which the
`app`/`scripts` imports need; `tests/conftest.py` also inserts it for safety).

The harness (`tests/conftest.py`) gives every pytest session a fresh temp
SQLite DB — it sets `SHEAF_DB` *before* the first `app` import, which
wins over `.env` — and boots the app through its real lifespan (schema +
migrations) with the ingestion scheduler disabled via `GF_DISABLE_SCHEDULER=1`
(resolved in `app/config.py`, applied in the `app/main.py` lifespan — so no
test ever reaches the scheduler lock either). No test touches the network: ingestion never
runs, `/api/refresh` dispatch is monkeypatched where exercised, and a
`socket.getaddrinfo` tripwire fails any accidental external lookup loudly.

Coverage is the money-adjacent surface: auth + session lifecycle (C1 hashing/
expiry/sliding refresh, C4 PBKDF2 cost + transparent rehash), tier resolution
and server-side pro gating (A1) incl. trial mechanics (A2) and org-derived
pro, server caps (A3), the durable credential throttle (C6), the refresh
admin gate + cooldown (C2), SQL identifier guards (C7), the public free
surface as a regression fence, `frontend/serve.py`'s security headers (C3),
and telemetry (F5 — the never-4xx contract on malformed/oversize/unknown
input, the event and prop allowlists, anonymous vs attributed writes, the
unlink-on-account-delete, retention, and the funnel arithmetic). Time-dependent
rules are tested by rewriting the DB's ISO stamps, not by freezing the clock —
every expiry in the app resolves at read time.

## Layout

- `app/main.py` — FastAPI app, CORS, lifespan (DB init + calendar seed + scheduler)
- `app/api/routes.py` — `/api/health|quotes|bars|regions|news|meta|refresh`
- `app/api/billing.py` — `/api/billing/checkout|webhook|portal` (Stripe; off without keys)
- `app/api/telemetry.py` — `POST /api/telemetry` (allowlisted first-party events; never 4xxs) + the 90-day retention purge
- `scripts/metrics_report.py` — stdlib funnel report over those events
- `app/scheduler.py` — APScheduler jobs + `SOURCES` registry (also backs refresh)
- `app/scheduler_lock.py` — the one-scheduler-per-DB `flock` (see "Running it")
- `app/calendar_seed.py` — report-calendar seed rows, shared by the runtime and `scripts/init_db.py`
- `app/ingestion/connectors/` — one module per source; `yahoo_futures` is primary,
  `barchart`/`databento_cme` are typed stubs for licensed keys, `stooq` is disabled
- `app/db.py`, `app/schema.sql` — SQLite (bitemporal-lite: `fetched_at` + observation date)
- `app/symbols.py`, `app/regions.py`, `app/market_hours.py` — mapping/metadata

## Later (not in this phase)

Auth/accounts · Postgres/TimescaleDB migration · licensed keys (Barchart →
real Euronext; Databento CME) · real NDVI · S&D explorer · freight page ·
news NLP impact tagging (Claude API — headlines themselves are live via GDELT) ·
websocket push.
