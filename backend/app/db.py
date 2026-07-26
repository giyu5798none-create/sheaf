"""SQLite access layer. Thin helpers over stdlib sqlite3 — WAL mode for
concurrent scheduler-write / API-read, row_factory for dict rows, generic
upsert, and the ingest_log writer every connector uses. No ORM (scale is
trivial and the schema is stable)."""
import hashlib
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from . import config


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# C7: sqlite parameters can only bind VALUES — the few helpers that splice
# table/column NAMES into SQL validate them here first. KNOWN_TABLES mirrors
# schema.sql's CREATE TABLE names; update the two together.
KNOWN_TABLES = frozenset({
    "agro_climate", "alerts", "billing_events", "climatology", "cot_reports",
    "crop_condition", "curve_quotes", "events", "futures_bars", "ingest_log",
    "latest_quotes", "login_attempts", "news_items", "org_desks", "org_invites",
    "org_members", "org_watchlists", "orgs", "psd_data", "radar_snapshots",
    "report_calendar", "sessions", "user_prefs", "users", "watchlists",
    "weather_daily",
})
_IDENT_RE = re.compile(r"^[a-z_][a-z0-9_]*$")


def _check_ident(name, table=False):
    """ValueError unless `name` is a safe SQL identifier — and, for tables,
    one schema.sql actually creates. Returns the name so calls can inline."""
    if not isinstance(name, str) or not _IDENT_RE.fullmatch(name):
        raise ValueError(f"unsafe SQL identifier: {name!r}")
    if table and name not in KNOWN_TABLES:
        raise ValueError(f"unknown table: {name!r}")
    return name


@contextmanager
def connect():
    conn = sqlite3.connect(config.DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")  # off by default in sqlite3; ON DELETE CASCADE depends on it
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    """Apply schema.sql (idempotent — all CREATE ... IF NOT EXISTS)."""
    schema = (Path(__file__).resolve().parent / "schema.sql").read_text()
    with connect() as conn:
        conn.executescript(schema)
        _migrate(conn)


def _migrate(conn):
    """Column adds for DBs created before this schema version. PRAGMA check
    makes each ALTER run exactly once; the schema.sql CREATEs cover fresh DBs."""
    def cols(table):
        return {r["name"] for r in
                conn.execute(f"PRAGMA table_info({_check_ident(table, table=True)})")}
    u = cols("users")
    if "display_name" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN display_name TEXT")
    if "trial_started_at" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN trial_started_at TEXT")
    if "trial_ends_at" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN trial_ends_at TEXT")
    if "pw_iters" not in u:
        # C4: per-row PBKDF2 cost. Every pre-C4 hash was made at 100k, so the
        # backfill default records the truth; login re-hashes below-current
        # rows the next time it verifies their password.
        conn.execute("ALTER TABLE users ADD COLUMN pw_iters INTEGER NOT NULL DEFAULT 100000")
    # F4: Stripe billing state. Nullable with no default — NULL means "this
    # account has never been through checkout", which is the honest starting
    # value for every existing row and what _effective_tier reads as "no
    # subscription, fall through to the trial rules".
    if "stripe_customer_id" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN stripe_customer_id TEXT")
    if "subscription_status" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN subscription_status TEXT")
    if "subscription_current_period_end" not in u:
        conn.execute("ALTER TABLE users ADD COLUMN subscription_current_period_end TEXT")
    s = cols("sessions")
    if "user_agent" not in s:
        conn.execute("ALTER TABLE sessions ADD COLUMN user_agent TEXT")
    if "last_seen" not in s:
        conn.execute("ALTER TABLE sessions ADD COLUMN last_seen TEXT")
    # C1: sessions.token now stores sha256 hex (64 chars) instead of the raw
    # 43-char token_urlsafe bearer. Hash any pre-C1 rows in place so existing
    # logins survive — the review notes wiping the table is acceptable
    # pre-launch, but migrating is one loop and nobody gets logged out. The
    # length guard makes this a no-op once all rows are hashed.
    for r in conn.execute("SELECT token FROM sessions WHERE length(token) != 64").fetchall():
        conn.execute("UPDATE sessions SET token = ? WHERE token = ?",
                     (hashlib.sha256(r["token"].encode()).hexdigest(), r["token"]))


def upsert(conn, table, row, conflict_cols):
    """INSERT ... ON CONFLICT(<pk>) DO UPDATE for a dict row."""
    _check_ident(table, table=True)
    cols = [_check_ident(c) for c in row.keys()]
    placeholders = ", ".join("?" for _ in cols)
    updates = ", ".join(f"{c}=excluded.{c}" for c in cols if c not in conflict_cols)
    conflict = ", ".join(_check_ident(c) for c in conflict_cols)
    sql = (f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({placeholders}) "
           f"ON CONFLICT({conflict}) DO UPDATE SET {updates}")
    conn.execute(sql, [row[c] for c in cols])


def log_ingest(conn, source, target, status, detail=None, rows=None):
    conn.execute(
        "INSERT INTO ingest_log (source, target, status, detail, rows, fetched_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (source, target, status, detail, rows, now_iso()),
    )


def source_freshness(conn):
    """MAX(fetched_at) of the most recent successful run per source, plus its
    last status — drives /api/health."""
    rows = conn.execute(
        "SELECT source, "
        "  MAX(CASE WHEN status IN ('ok','partial','skipped') THEN fetched_at END) AS last_ok, "
        "  (SELECT status FROM ingest_log i2 WHERE i2.source = i1.source "
        "     ORDER BY i2.id DESC LIMIT 1) AS last_status "
        "FROM ingest_log i1 GROUP BY source"
    ).fetchall()
    return {r["source"]: {"last_ok": r["last_ok"], "last_status": r["last_status"]} for r in rows}
