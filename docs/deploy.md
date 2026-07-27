# Deploying Sheaf

Sheaf has never been deployed. This document is what makes that a decision
rather than a project: the target shape, every environment variable, the
first-boot sequence, and a go-live checklist that says which of the review's
security items are actually in place.

Nothing here has run against a real host — the Caddy block in particular was
written against Caddy's documented behaviour and validated by reading, not by
serving traffic (this laptop has no Caddy and no package manager to get one).
Treat the first deploy as the test, run `caddy validate` before `caddy run`,
and finish with `tools/smoke.py`, which is written precisely so that "it
started" and "it works" are different answers.

---

## The shape

```
                      ┌──────────────────────────────────────┐
   browser  ─https─▶  │ Caddy                                │
                      │  · TLS (automatic, Let's Encrypt)    │
                      │  · serves frontend/ as static files  │
                      │  · C3 security headers               │
                      │  /api/* ──proxy──▶ 127.0.0.1:8000    │
                      └──────────────────┬───────────────────┘
                                         │ cleartext, loopback only
                      ┌──────────────────▼───────────────────┐
                      │ uvicorn · app.main:app               │
                      │  · one process = the scheduler (G1)  │
                      │  · SQLite (WAL) on local disk        │
                      └──────────────────────────────────────┘
```

**One origin.** Caddy serves the app and proxies `/api` on the same hostname,
so the browser makes same-origin requests and CORS never enters the picture.
That is why `frontend/src/config.js` defaults the API to the empty string: a
deployment that configures nothing gets the right answer. Split origins (an
`api.` subdomain) are supported — see the meta tag in `index.html` and
`SHEAF_CORS` below — but they buy nothing here and cost a preflight on every
request.

**One scheduler.** Every uvicorn process serves the whole API; whichever one
wins an `flock` beside the database also runs ingestion, and the rest log a
line and skip it (G1). So `--workers N` is safe with no extra configuration,
and a second process started for a migration cannot double-ingest. Start with
one worker: at this scale the bottleneck is the upstream feeds, not us.

**Uvicorn must run with `--no-proxy-headers`.** Its own proxy-header
middleware is on by default and rewrites `request.client` from
`X-Forwarded-For` for any loopback peer — which behind Caddy is every
request. The app owns client-IP resolution (C6); the flag keeps it the only
owner. This is not optional, and the failure is silent.

---

## Environment

All of it lives in `backend/.env` (see `backend/.env.example`). The frontend
takes no environment at all in production — its one knob is the meta tag in
`index.html`.

| Variable | Purpose | Required? |
|---|---|---|
| `SHEAF_CORS` | Comma-separated origins allowed to call the API. Also the **default source of `SHEAF_APP_ORIGIN`**, so set it to your public origin even on a same-origin deploy where CORS itself is unused. Validated at boot: no `*`, no paths or trailing slashes, no mixing http with https. | **Yes** |
| `ADMIN_TOKEN` | Shared secret for `POST /api/refresh/{source}`, sent as `X-Admin-Token`. Unset leaves that endpoint on its loopback check alone — and behind a proxy *every* request looks like loopback (C2). | **Yes, behind a proxy** |
| `TRUST_PROXY` | `1` to resolve client IPs (and HTTPS detection) from `X-Forwarded-For` / `X-Forwarded-Proto`. Set it only once the proxy **overwrites** those headers — see the Caddy block. Unset behind a proxy means every user shares one login-throttle bucket and HSTS is never emitted. | **Yes, behind a proxy** |
| `SHEAF_DB` | Absolute path to the SQLite file. Defaults next to the app, which on a deploy is wherever the checkout happens to be — pin it to a directory you back up. | **Yes** (in practice) |
| `SHEAF_APP_ORIGIN` | Where Stripe returns a customer after Checkout. Defaults to the first `SHEAF_CORS` origin. | Only if it differs |
| `SHEAF_PORT` | Port uvicorn is told to use by `scripts/`; the systemd unit below passes `--port` explicitly instead. | No |
| `SHEAF_DISABLE_SCHEDULER` | `1` to guarantee this process never ingests, whatever the lock says. For an API-only worker. `GF_DISABLE_SCHEDULER` is an equal spelling. | No |
| `NASS_API_KEY` | USDA NASS QuickStats (free). Absent ⇒ crop condition is skipped cleanly. | No |
| `FAS_API_KEY` | USDA FAS PSD (free). Absent ⇒ S&D balance sheets are skipped cleanly. | No |
| `STRIPE_SECRET_KEY` | Stripe API key. | All four or none |
| `STRIPE_WEBHOOK_SECRET` | Verifies webhook signatures. | All four or none |
| `STRIPE_PRICE_MONTHLY` | Price id, Pro monthly ($49). | All four or none |
| `STRIPE_PRICE_ANNUAL` | Price id, Pro annual ($470). | All four or none |

Missing Stripe keys are a **mode**, not a failure: billing routes 503, the UI
offers the no-card trial only, and `/api/meta` reports
`billingConfigured: false`. A *partly* configured Stripe is treated as unset
and warns at boot.

The pre-rebrand `GRAINFLOW_*` spellings still work and log a rename
suggestion. They retire **2026-10-23**.

### Where the frontend thinks the API is

`frontend/index.html` carries one line:

```html
<meta name="sheaf-api" content="" />
```

Empty means *same origin*, which is what this document deploys. Set it only
for a split-origin deployment:

```html
<meta name="sheaf-api" content="https://api.sheaf.example" />
```

and then also add that origin to `SHEAF_CORS` **and** to `connect-src` in the
Caddy header block. `frontend/serve.py` (dev only) fills this tag in
automatically with the local backend; Caddy serves the file as it is on disk.

---

## First boot

On a fresh host with Python 3.9+ and Caddy installed:

```bash
git clone <repo> /srv/sheaf && cd /srv/sheaf/backend
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

cp .env.example .env
$EDITOR .env                       # SHEAF_CORS, ADMIN_TOKEN, TRUST_PROXY=1, SHEAF_DB

mkdir -p /var/lib/sheaf            # whatever SHEAF_DB points into
.venv/bin/python -m scripts.init_db
```

`init_db` is idempotent — it creates the schema and seeds the report calendar,
and running it again on a populated database changes nothing.

Then start the service (below), point Caddy at it, and:

```bash
python3 tools/smoke.py https://sheaf.example
```

The first ingestion cycle runs at startup, so `/api/quotes` should carry real
prices within a minute or two of the first boot; `/api/health` shows each
source's age. Weekend or overnight, the market sources will legitimately be
hours old.

---

## Caddy

`/etc/caddy/Caddyfile`. Substitute your domain and paths.

```caddyfile
sheaf.example {
	root * /srv/sheaf/frontend
	encode gzip

	# ---- API ------------------------------------------------------------
	handle /api/* {
		reverse_proxy 127.0.0.1:8000 {
			# OVERWRITE, not append. The app takes the FIRST hop of
			# X-Forwarded-For as the client (auth._client_ip), and Caddy's
			# default is to append to whatever the client sent — which would
			# let anyone choose their own login-throttle bucket, or fill
			# someone else's. This line is what makes TRUST_PROXY=1 safe.
			header_up X-Forwarded-For {remote_host}
			header_up X-Forwarded-Proto {scheme}
		}
	}

	# ---- static app -----------------------------------------------------
	handle {
		try_files {path} /index.html
		file_server
	}

	# ---- C3's security headers, ported verbatim from frontend/serve.py --
	# These are part of the app's security model, not a quirk of the dev
	# server: bearer tokens live in localStorage behind ~137 innerHTML sites,
	# and `script-src 'self'` is what turns a future missed esc() into inert
	# markup instead of token exfiltration.
	header {
		Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "no-referrer"
		Strict-Transport-Security "max-age=31536000; includeSubDomains"

		# The app has no build step and no content-hashed filenames, so a
		# cached main.js outliving a deploy would serve half-old modules
		# against a new API. `no-cache` means revalidate every time, not
		# "don't cache" — Caddy answers with 304s off its ETags, so this
		# costs a conditional request, not a download.
		Cache-Control "no-cache"

		-Server
	}
}
```

Notes on that block:

- **`connect-src 'self'`** is correct only for the same-origin deployment. Split
  origins need `connect-src 'self' https://api.sheaf.example`, matching the
  meta tag. Forget it and the app still loads, looks fine, and quietly serves
  **simulated** data — the badge says `SIMULATED` and the browser console
  carries one `connect-src` violation per blocked call. (Verified: serving the
  app with this exact block while the meta tag named a different origin blocked
  every API request.) Note that CSP violation reports do not always reach the
  console reliably in embedded browsers — a `ReportingObserver` with
  `buffered: true` surfaces them.
- **`style-src 'unsafe-inline'`** stays: the no-build UI writes `style=`
  attributes in template strings, and nonces cannot cover style attributes
  anyway. C3 documented this trade-off; it has not changed.
- **`img-src blob:`** is load-bearing — the chart PNG export serializes SVG to
  a Blob and rasterizes it through an `<img>`.
- **`includeSubDomains`** commits *every* subdomain of this host to HTTPS for a
  year, in any browser that sees it. If `staging.sheaf.example` is still plain
  http, drop that directive here **and** in `backend/app/transport.py`.
- The backend emits its own HSTS on secure requests too (see `transport.py`),
  so a split-origin API host is covered without a second Caddy header block.

Validate before serving:

```bash
caddy validate --config /etc/caddy/Caddyfile
```

---

## Running the API under systemd

`/etc/systemd/system/sheaf.service`:

```ini
[Unit]
Description=Sheaf API
After=network.target

[Service]
Type=exec
User=sheaf
WorkingDirectory=/srv/sheaf/backend
ExecStart=/srv/sheaf/backend/.venv/bin/python -m uvicorn app.main:app \
          --host 127.0.0.1 --port 8000 --no-proxy-headers
Restart=always
RestartSec=3

# The DB and its WAL/lock files are the only things this service writes.
ReadWritePaths=/var/lib/sheaf
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
systemctl enable --now sheaf
journalctl -u sheaf -f
```

`--host 127.0.0.1` keeps uvicorn off the public interface: the only path in is
through Caddy, which is what makes the `X-Forwarded-For` overwrite trustworthy.

`Restart=always` is the other half of G1's design. A scheduler process that
dies releases its `flock` to the kernel, and the replacement systemd starts
picks it up — nothing has to detect the death or clear a stale claim. That is
why there is no promotion-polling loop in `scheduler_lock.py`.

---

## Backups

SQLite in WAL mode must not be backed up with `cp` — the file on disk is not a
consistent database until the WAL is checkpointed, and copying mid-write gives
you a file that opens fine and is missing rows. Use the online backup API,
which takes a consistent snapshot of a live database without blocking writers:

```bash
sqlite3 /var/lib/sheaf/sheaf.db ".backup '/var/backups/sheaf/sheaf-$(date +\%F).db'"
```

As a crontab entry (note the escaped `%` — cron treats a bare `%` as a
newline):

```cron
17 3 * * * sqlite3 /var/lib/sheaf/sheaf.db ".backup '/var/backups/sheaf/sheaf-$(date +\%F).db'" && find /var/backups/sheaf -name 'sheaf-*.db' -mtime +14 -delete
```

What is actually irreplaceable in there: **accounts, sessions, org membership,
watchlists, alerts, My Space layouts, prefs, billing linkage, and the radar
snapshot history**. Everything else — quotes, bars, weather, COT, PSD, news —
re-ingests from upstream. Restoring is `systemctl stop sheaf`, copy the backup
into place, start.

Verify a backup occasionally by opening it: `sqlite3 <file> "PRAGMA
integrity_check; SELECT COUNT(*) FROM users;"`.

---

## Updating

```bash
cd /srv/sheaf
git pull
cd backend
.venv/bin/pip install -r requirements.txt          # only if it changed
.venv/bin/python -m pytest -q                      # offline, ~20s; must be green
sqlite3 /var/lib/sheaf/sheaf.db ".backup '/var/backups/sheaf/pre-update.db'"
systemctl restart sheaf
cd .. && python3 tools/smoke.py https://sheaf.example
```

Schema changes apply themselves: `db._migrate()` runs guarded `ALTER`s at
startup and every table is `CREATE IF NOT EXISTS`. The pre-update backup is
the rollback, because migrations are one-way.

Frontend changes need no restart — Caddy serves the files off disk, and
`Cache-Control: no-cache` means the next request revalidates. Run
`python3 tools/check_frontend.py` before committing frontend changes; a syntax
error in one module leaves a silently blank app.

---

## Smoke test

```bash
python3 tools/smoke.py https://sheaf.example                  # same-origin
python3 tools/smoke.py http://127.0.0.1:4173 --api http://127.0.0.1:8000
```

It checks that the app shell is served, that C3's headers survived the trip
through the proxy, that `/api/health` is ok, that `/api/quotes` carries real
prices, that `/api/cot` **refuses an anonymous caller**, and that CORS is
pinned rather than wildcarded. Exit status is 0 only if everything passed, so
it belongs at the end of any deploy script. `WARN` lines (a stale upstream)
do not fail the run.

It sends no credentials and writes nothing, so it is safe against production.

---

## Go-live checklist

Compiled from the review's findings register. The prompt ID is the commit that
addressed it — `FIXLOG.md` has the detail on each.

**Shipped in code** (verify the deployment did not undo them):

- [ ] **A1** — `/api/cot`, `/api/snd/*`, `/api/curve/*` refuse anonymous callers. `tools/smoke.py` asserts this.
- [ ] **A2** — the Pro trial is time-limited (14 days, one per account) and expiry resolves at read time.
- [ ] **A3** — watchlist/alert caps enforced server-side; failures surface to the user.
- [ ] **B1** — no per-tick TypeErrors, no `gf:tick` listener accumulation. Load the app, watch DevTools for a few minutes.
- [ ] **B2** — navigating away from an open paywall modal does not leave the app `inert`.
- [ ] **B3** — router/paywall teardown is symmetric.
- [ ] **C1** — session tokens are sha256 at rest with sliding expiry. `sqlite3 $SHEAF_DB "SELECT token FROM sessions LIMIT 1"` must show a hash, never a usable token.
- [ ] **C2** — `ADMIN_TOKEN` is set. Behind a proxy the loopback check alone is not a gate. `curl -X POST https://sheaf.example/api/refresh/yahoo` must fail.
- [ ] **C3** — CSP, `nosniff`, `Referrer-Policy` present on the deployed frontend, not just in `serve.py`. `tools/smoke.py` asserts this.
- [ ] **C4** — PBKDF2 at 600k iterations; below-cost rows rehash on login.
- [ ] **C5** — no demo sign-in on a real origin: a network failure during login shows an error, never a fake session.
- [ ] **C6** — `TRUST_PROXY=1` **and** Caddy overwrites `X-Forwarded-For`. Both, or neither works as intended.
- [ ] **C7** — SQL identifiers pass the allowlist in `db.py`.
- [ ] **D1** / **D2** — `pytest -q` green and `tools/check_frontend.py` clean, on the commit being deployed. (Not "green when I last looked" — run both against the deploying commit; the count grows every prompt, so the number is not the assertion.)

**Deployment-specific** (this document):

- [ ] `SHEAF_CORS` set to the public origin — it also decides where Stripe returns customers.
- [ ] `SHEAF_DB` points into a directory that is backed up, not into the checkout.
- [ ] Backup cron installed, and one backup restored somewhere as a rehearsal.
- [ ] uvicorn bound to `127.0.0.1` with `--no-proxy-headers`, under systemd with `Restart=always`.
- [ ] `caddy validate` passes; HTTPS resolves; http redirects to https.
- [ ] `includeSubDomains` in HSTS is a promise you can keep for every subdomain.
- [ ] `tools/smoke.py` exits 0 against the real URL.
- [ ] Decide whether `?demo=1` should remain reachable in production (it is the C5 sandbox — harmless, but it is a fake sign-in on your real domain).

**Known and accepted at go-live:**

- [ ] **G2 / the feed.** Prices come from Yahoo's unofficial endpoint: no redistribution rights, dev-only. Fine for a private beta; **not** fine for the first charged dollar. This is a licensing decision, not a code task — see `docs/data-sources.md` and prompt G2.
- [ ] **DEBT-3 / SQLite.** One writer, a new connection per request. Fine into the hundreds of users. Exit ramp below.

---

## Capacity, and when to leave SQLite

The database is the only shared mutable resource, and it takes one writer at a
time. Reads are unaffected (WAL lets readers run during a write); writes are
the scheduler's ingestion batches plus whatever users do — sign in, star a
symbol, save a desk layout. Ingestion already batches its upserts *after* the
network calls precisely so the write lock is held for milliseconds rather than
the length of forty HTTP requests.

Watch for `database is locked` in the journal. One at 3am during a big
ingestion batch is noise; a handful a day under user traffic is the signal.

When it becomes real, the ramp in order of cost:

1. **Raise `busy_timeout`** in `db.connect()`. Buys headroom, costs nothing.
2. **Move ingestion to its own process** with `SHEAF_DISABLE_SCHEDULER=1` on
   the API workers. Already supported; changes contention, not the ceiling.
3. **Postgres.** The schema is ordinary SQL and `db.py` is the only module
   that talks to the driver, but the bitemporal upserts and the `flock`
   scheduler guard both assume single-file semantics. Budget it as a project,
   not an afternoon — and do it because concurrent writes hurt, not because
   SQLite feels small.
