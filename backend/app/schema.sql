-- Sheaf backend store (SQLite). Bitemporal-lite: every row carries both
-- its observation date (what it describes) and fetched_at (when we learned it),
-- so settlement corrections / forecast→obs transitions / NASS revisions upsert
-- in place while ingest_log keeps the audit trail. Timescale migration later is
-- mechanical: the (entity, date) PKs already match hypertable shape.
-- NOTE: table names here are mirrored in db.py KNOWN_TABLES (C7 identifier
-- allowlist) — adding/renaming a table means updating both together.

CREATE TABLE IF NOT EXISTS futures_bars (   -- canonical FuturesBar, EOD daily
  symbol     TEXT NOT NULL,                 -- internal: ZC, ZW, …
  d          TEXT NOT NULL,                 -- ISO bar date (YYYY-MM-DD)
  open       REAL, high REAL, low REAL, close REAL,
  volume     INTEGER,
  source     TEXT NOT NULL,                 -- 'yahoo' | 'sim'
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (symbol, d)
);

CREATE TABLE IF NOT EXISTS latest_quotes (
  symbol       TEXT PRIMARY KEY,
  last         REAL,
  prev_settle  REAL,
  day_high     REAL,
  day_low      REAL,
  volume       INTEGER,
  oi           INTEGER,                     -- Yahoo has no OI → NULL → UI shows "—"
  month_label  TEXT,                        -- from vendor meta, e.g. 'Dec 26'
  history_json TEXT,                        -- ≤30 intraday points for sparklines
  currency     TEXT,
  source       TEXT NOT NULL,               -- 'yahoo' | 'sim'
  market_time  TEXT,                        -- vendor's regularMarketTime (ISO)
  fetched_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weather_daily (
  region_id  TEXT NOT NULL,
  d          TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('obs','fcst')),
  tmax       REAL, tmin REAL, tmean REAL, precip_mm REAL,
  source     TEXT NOT NULL DEFAULT 'open-meteo',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (region_id, d, kind)          -- fcst rows superseded by obs as days pass
);

CREATE TABLE IF NOT EXISTS agro_climate (   -- NASA POWER daily
  region_id  TEXT NOT NULL,
  d          TEXT NOT NULL,
  t2m        REAL, precip_mm REAL, solar_mj REAL,
  source     TEXT NOT NULL DEFAULT 'nasa-power',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (region_id, d)
);

CREATE TABLE IF NOT EXISTS climatology (    -- POWER monthly normals = anomaly baseline
  region_id     TEXT NOT NULL,
  month         INTEGER NOT NULL,           -- 1..12
  t2m_norm      REAL,
  precip_mm_norm REAL,                      -- monthly-total precip normal
  source        TEXT NOT NULL DEFAULT 'nasa-power',
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (region_id, month)
);

CREATE TABLE IF NOT EXISTS crop_condition (  -- NASS weekly, revision-prone → upsert by week
  region_id   TEXT NOT NULL,
  week_ending TEXT NOT NULL,
  commodity   TEXT NOT NULL,
  state       TEXT NOT NULL,
  pct_ge      INTEGER,                       -- % good + excellent
  source      TEXT NOT NULL DEFAULT 'nass',
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (region_id, week_ending, commodity)
);

CREATE TABLE IF NOT EXISTS report_calendar (  -- first-class per docs/data-sources.md
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL,
  src     TEXT NOT NULL,
  rule    TEXT NOT NULL,                      -- human-readable cadence, mirrors data.js
  next_at TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw_hash    BLOB NOT NULL,               -- pbkdf2_hmac('sha256', pw, salt, pw_iters)
  salt       BLOB NOT NULL,               -- secrets.token_bytes(16), per-user
  tier       TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free','pro')),
  created_at TEXT NOT NULL,
  display_name TEXT,                      -- optional, ≤60 chars, NULL = show email
  trial_started_at TEXT,                  -- ISO UTC; non-NULL = the one free trial is spent
  trial_ends_at    TEXT,                  -- ISO UTC; past + tier='pro' ⇒ effective tier free
  pw_iters   INTEGER NOT NULL DEFAULT 100000, -- PBKDF2 cost THIS row's hash was made at (C4).
                                          -- Writers always stamp it explicitly; the default
                                          -- only backfills pre-C4 rows (all hashed at 100k).
                                          -- Login re-hashes below-current rows transparently.
  -- F4 billing. These three are written ONLY by the Stripe webhook
  -- (api/billing.py) and read by auth._effective_tier, which resolves an active
  -- subscription to Pro at READ time — deliberately WITHOUT touching users.tier,
  -- the same no-stored-state discipline as the A2 trial columns above.
  stripe_customer_id TEXT,                -- cus_…; set on first checkout, then reused
  subscription_status TEXT,               -- Stripe's own word: active|trialing|past_due|canceled|…
  subscription_current_period_end TEXT    -- ISO UTC; access survives to here even once canceled
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,            -- sha256 hex of the raw bearer (C1: hashed at
                                          -- rest, so a leaked DB file holds nothing
                                          -- replayable; raw lives only in the client)
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,               -- +30 days, slides on use (≤1 write/day);
                                          -- lazy-purged on validate + daily sweep
  user_agent TEXT,                        -- truncated at login, drives the devices list
  last_seen  TEXT                         -- touched (throttled) on authed calls
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS alerts (           -- price alerts (Pro) — client evaluates, server persists
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol       TEXT NOT NULL,                 -- internal symbol, validated against symbols.YAHOO keys
  op           TEXT NOT NULL CHECK (op IN ('above','below')),
  threshold    REAL NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,    -- 1 = armed, 0 = triggered (awaiting ack)
  created_at   TEXT NOT NULL,
  triggered_at TEXT                           -- NULL while armed
);
CREATE INDEX IF NOT EXISTS ix_alerts_user ON alerts(user_id);

CREATE TABLE IF NOT EXISTS news_items (      -- GDELT DOC 2.0 headlines
  url_hash      TEXT PRIMARY KEY,            -- sha256(url)[:16]
  url           TEXT NOT NULL,
  title         TEXT NOT NULL,
  domain        TEXT,
  seendate      TEXT,                        -- ISO UTC (from GDELT YYYYMMDDTHHMMSSZ)
  sourcecountry TEXT,                        -- publisher country, as GDELT gives it
  commodity     TEXT,                        -- title keyword match; NULL = untagged
  source        TEXT NOT NULL DEFAULT 'gdelt',
  fetched_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_news_seendate ON news_items(seendate);

CREATE TABLE IF NOT EXISTS watchlists (      -- starred symbols (any tier)
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol     TEXT NOT NULL,                  -- validated against symbols.YAHOO keys
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, symbol)
);

CREATE TABLE IF NOT EXISTS user_prefs (      -- generic per-user KV (myspace desk JSON, settings)
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,                  -- JSON blob
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS cot_reports (     -- CFTC disaggregated futures-only, weekly
  root        TEXT NOT NULL,                 -- internal symbol root (ZC, ZW, ...)
  report_date TEXT NOT NULL,                 -- Tuesday as-of date, ISO
  mm_long     INTEGER,                       -- managed money longs (contracts)
  mm_short    INTEGER,
  mm_net      INTEGER,
  open_interest INTEGER,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (root, report_date)
);

CREATE TABLE IF NOT EXISTS psd_data (        -- USDA FAS PSD balance-sheet cells
  commodity   TEXT NOT NULL,                 -- wheat|corn|soybeans|...
  market_year TEXT NOT NULL,                 -- e.g. 2026/27
  attribute   TEXT NOT NULL,                 -- Production|Exports|Ending Stocks|Domestic Consumption...
  value       REAL,
  unit        TEXT,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (commodity, market_year, attribute)
);

CREATE TABLE IF NOT EXISTS curve_quotes (    -- listed-month chain for grain roots (carry/inversion)
  root         TEXT NOT NULL,
  month_symbol TEXT NOT NULL,                -- e.g. ZCZ26.CBT
  month_label  TEXT,                         -- e.g. Dec 26
  last         REAL,
  prev_settle  REAL,
  fetched_at   TEXT NOT NULL,
  PRIMARY KEY (root, month_symbol)
);

CREATE TABLE IF NOT EXISTS radar_snapshots (  -- daily Grain Radar posture per root (F2)
  -- DERIVED, not ingested: app/radar.py recomputes these from futures_bars,
  -- cot_reports, psd_data, weather_daily and curve_quotes. Its math mirrors
  -- frontend/src/radar.js — change both together (see the parity contract at
  -- the top of radar.py). Idempotent: (root, d) upsert, so a re-run refreshes
  -- rather than duplicates.
  root        TEXT NOT NULL,
  d           TEXT NOT NULL,                 -- snapshot date (a trading date, ISO)
  score       INTEGER NOT NULL,              -- -100..+100 "tilt"; no row when nothing scored
  band        TEXT NOT NULL,                 -- Bullish|Lean bullish|Neutral|Lean bearish|Bearish
  coverage    INTEGER NOT NULL,              -- factors that scored, of 5 — a band change
                                             -- across DIFFERENT coverage is a data event,
                                             -- not a market event (see /api/radar/flips)
  factors     TEXT NOT NULL,                 -- JSON per-factor {score, raw inputs | reason}
  computed_at TEXT NOT NULL,
  PRIMARY KEY (root, d)
);

CREATE TABLE IF NOT EXISTS ingest_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source     TEXT NOT NULL,                   -- yahoo|open-meteo|nasa-power|nass
  target     TEXT,                            -- symbol / region_id / 'all'
  status     TEXT NOT NULL,                   -- ok|error|partial|skipped
  detail     TEXT,
  rows       INTEGER,
  fetched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_ingest_log_src ON ingest_log(source, fetched_at);
CREATE INDEX IF NOT EXISTS ix_futures_bars_sym ON futures_bars(symbol, d);

CREATE TABLE IF NOT EXISTS orgs (            -- Desk/Enterprise organizations (Phase 5A)
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,                -- 1..60 chars, validated in API
  plan         TEXT NOT NULL DEFAULT 'desk' CHECK (plan IN ('free','desk','enterprise')),
  seat_limit   INTEGER NOT NULL DEFAULT 5,
  sso_provider TEXT,                         -- SSO-ready (Enterprise, later) — NULL until OIDC lands
  sso_domain   TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (     -- ONE org per user: user_id is the PK
  user_id   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  org_id    INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  joined_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_org_members_org ON org_members(org_id);

CREATE TABLE IF NOT EXISTS org_invites (     -- link/code invites, surfaced in-UI (no email service)
  code       TEXT PRIMARY KEY,               -- secrets.token_urlsafe(24)
  org_id     INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,                  -- default +14 days
  max_uses   INTEGER NOT NULL DEFAULT 10,
  use_count  INTEGER NOT NULL DEFAULT 0,
  revoked    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS org_watchlists (  -- shared desk watchlist (cap mirrors api/watchlists.py MAX_WATCHLIST)
  org_id     INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  symbol     TEXT NOT NULL,                  -- validated against symbols.YAHOO keys
  added_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, symbol)
);

CREATE TABLE IF NOT EXISTS org_desks (       -- published My Space desk templates
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id     INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,                  -- 1..60; UNIQUE per org
  desk_json  TEXT NOT NULL,                  -- myspace blob; ≤64KB in API; sanitized client-side on apply
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS ix_org_desks_org ON org_desks(org_id);

CREATE TABLE IF NOT EXISTS login_attempts (  -- C6 durable credential throttle (auth.py)
  -- One row per COUNTED attempt rather than a (scope, window_start, count)
  -- counter: rows make the 15-min window truly rolling (a fixed-bucket counter
  -- lets 2x the limit through at every boundary), clearing and purging are
  -- plain DELETEs, and storage self-bounds because throttled (429) attempts
  -- are never recorded. Scope key shapes:
  --   id:<sha256 of lowercased email>   login failures per identity
  --   ip:<client>                       login failures per client
  --   signup:<client> | join:<client>   ALL attempts per client (success is
  --                                     the abuse vector on those endpoints)
  scope TEXT NOT NULL,
  at    TEXT NOT NULL                        -- ISO UTC; compared lexicographically
);
CREATE INDEX IF NOT EXISTS ix_login_attempts_scope ON login_attempts(scope, at);

CREATE TABLE IF NOT EXISTS billing_events (  -- F4 webhook idempotency (api/billing.py)
  -- Stripe retries a webhook until it 2xxs, and can deliver the same event more
  -- than once regardless — so every delivery is recorded here by Stripe's own
  -- event id, and a second arrival is acknowledged without re-applying. The
  -- INSERT rides the SAME transaction as the account write it guards: db.connect()
  -- commits only on a clean exit, so a failure mid-apply leaves NO row and the
  -- retry genuinely re-runs. This table is the log of what was applied, not of
  -- what arrived; it holds no payload (Stripe's dashboard is that record).
  id          TEXT PRIMARY KEY,              -- evt_…
  type        TEXT NOT NULL,                 -- checkout.session.completed, …
  received_at TEXT NOT NULL                  -- ISO UTC
);

CREATE TABLE IF NOT EXISTS events (          -- F5 first-party telemetry (api/telemetry.py)
  -- Deliberately thin. `ts` is the SERVER's receive time: the client sends its
  -- own `t` in the batch and the API drops it, so no browser can write history.
  -- No IP and no user agent reach this table, because the endpoint never reads
  -- either. session_hash is a random per-TAB id minted client-side — it is not
  -- derived from the auth token, so it cannot be reversed into an identity.
  -- user_id is the only link to a person and it is nullable: logged-out events
  -- are anonymous, and deleting an account SETs it NULL rather than erasing the
  -- row (the funnel keeps its shape; the person leaves). Retention is 90 days,
  -- swept by the sessions_cleanup job.
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           TEXT NOT NULL,                -- ISO UTC (db.now_iso), lexicographic
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,  -- NULL = anonymous
  session_hash TEXT NOT NULL,                -- ^[A-Za-z0-9_-]{8,64}$, validated in the API
  name         TEXT NOT NULL,                -- must be in api/telemetry.py ALLOWED
  props        TEXT NOT NULL DEFAULT '{}'    -- JSON object; keys allowlisted per event
);
CREATE INDEX IF NOT EXISTS ix_events_name_ts ON events(name, ts);
CREATE INDEX IF NOT EXISTS ix_events_user_ts ON events(user_id, ts);
