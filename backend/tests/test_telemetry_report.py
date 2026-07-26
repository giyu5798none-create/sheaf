"""scripts/metrics_report.py — the funnel arithmetic, on seeded rows.

`compute()` takes `now` explicitly so the D7 window is deterministic instead
of drifting with the clock (the suite's no-frozen-clock rule: pass the time
in, don't patch it).
"""
from datetime import datetime, timedelta, timezone

from app import db
from scripts.metrics_report import _day_bounds, compute

NOW = datetime(2026, 6, 30, 12, 0, 0, tzinfo=timezone.utc)


def _iso(dt):
    return dt.isoformat(timespec="seconds")


def _seed_user(conn, email, created_at, trial_at=None):
    cur = conn.execute(
        "INSERT INTO users (email, pw_hash, salt, tier, created_at, trial_started_at) "
        "VALUES (?, X'00', X'00', 'free', ?, ?)", (email, _iso(created_at), trial_at))
    return cur.lastrowid


def _seed_event(conn, uid, name, ts, props="{}"):
    conn.execute("INSERT INTO events (ts, user_id, session_hash, name, props) "
                 "VALUES (?, ?, 'tab-report-0001', ?, ?)", (_iso(ts), uid, name, props))


def test_funnel_math(client):
    """Three signups inside the range:
      A — stars at +1h and returns at +8h        → activated; returns on D7 too
      B — stars at +1h but never comes back      → not activated
      C — signs up too recently to be D7-eligible
    """
    born = NOW - timedelta(days=20)
    with db.connect() as conn:
        a = _seed_user(conn, "rep-a@sheaf-tests.local", born, _iso(born))
        b = _seed_user(conn, "rep-b@sheaf-tests.local", born)
        c = _seed_user(conn, "rep-c@sheaf-tests.local", NOW - timedelta(days=2))

        _seed_event(conn, a, "star_add", born + timedelta(hours=1))
        _seed_event(conn, a, "page_view", born + timedelta(hours=8))       # revisit
        _seed_event(conn, a, "page_view", born + timedelta(days=8))        # D7 window
        _seed_event(conn, a, "paywall_view", born + timedelta(days=1),
                    '{"feature":"charts","surface":"dialog"}')
        _seed_event(conn, a, "trial_start", born + timedelta(days=1))

        # B never leaves the signup session: both events sit inside the 6h gap,
        # so the star alone doesn't make them activated.
        _seed_event(conn, b, "star_add", born + timedelta(hours=1))
        _seed_event(conn, b, "paywall_view", born + timedelta(hours=2),
                    '{"feature":"charts","surface":"teaser"}')

        _seed_event(conn, c, "page_view", NOW - timedelta(days=2))

    start, end = _day_bounds("2026-06-01", "2026-06-30")
    rep = compute_scoped(start, end, _iso(NOW))

    assert rep["signups"] == 3
    assert rep["activated"] == 1                      # A only
    assert rep["paywall"][("charts", "dialog")] == 1
    assert rep["paywall"][("charts", "teaser")] == 1
    assert rep["trials"] == 1                         # users.trial_started_at
    assert rep["trial_events"] == 1                   # telemetry's own view
    assert rep["d7_eligible"] == 2                    # A and B; C is too new
    assert rep["d7_returned"] == 1                    # A came back in [+7d, +14d)


def compute_scoped(start, end, now):
    """compute() against the test DB. Other tests in the suite create accounts
    with real timestamps; the seeded range above is historical, so they don't
    collide — but paywall/trial counts are range-filtered for the same reason."""
    with db.connect() as conn:
        return compute(conn, start, end, now=now)


def test_empty_range_is_zeros_not_errors(client):
    start, end = _day_bounds("2020-01-01", "2020-01-02")
    rep = compute_scoped(start, end, _iso(NOW))
    assert rep["signups"] == 0
    assert rep["activated"] == 0
    assert rep["d7_eligible"] == 0
    assert rep["paywall"] == {}
