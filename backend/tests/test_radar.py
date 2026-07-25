"""F2 — Grain Radar posture snapshots.

THE POINT OF THIS FILE: app/radar.py is a hand-written Python mirror of
frontend/src/radar.js. Nothing mechanical keeps them in step, so the cases
below encode the spec's arithmetic as HAND-COMPUTED constants — if someone
edits one implementation and not the other, or reaches for Python's round()
where JavaScript's Math.round is meant, these fail.

Every expectation here was worked out from the JS by hand, not by running the
Python and pasting its output (that would only assert the code equals itself).
"""
import json
from datetime import date, timedelta

import pytest

from app import db, radar
from app.ingestion.connectors.cftc_cot import MARKETS as COT_MARKETS
from app.regions import BY_ID
from tests.conftest import auth, make_user


@pytest.fixture(autouse=True)
def _schema(client):
    """Every test in this file needs the schema to exist — including the pure
    math ones, because conftest's autouse throttle-hygiene teardown writes to
    the DB. Depending on the session `client` fixture (which runs the real
    lifespan) keeps this file runnable on its own, not just mid-suite."""


# --------------------------------------------------------------------------
# Constants stay in step with their sources
# --------------------------------------------------------------------------

def test_roots_match_the_cftc_market_map():
    """radar.ROOTS mirrors RADAR_ROOTS in radar.js; every root must also have a
    CFTC market, or its positioning factor could never score."""
    assert set(radar.ROOTS) == set(COT_MARKETS)
    assert len(radar.ROOTS) == 8


def test_region_ids_are_real_and_match_the_client_crop_matching():
    """ROOT_REGIONS resolves radar.js's CROP_KEYWORDS-against-region.crop
    matching to region ids. Pinned so a regions.py edit can't silently drop a
    growing region out of a posture."""
    for root, ids in radar.ROOT_REGIONS.items():
        for rid in ids:
            assert rid in BY_ID, f"{root} references unknown region {rid}"
    assert radar.ROOT_REGIONS["ZC"] == ["us-cb-west", "us-cb-east", "ua-central", "br-mato-grosso"]
    assert radar.ROOT_REGIONS["ZW"] == radar.ROOT_REGIONS["KE"]
    assert radar.ROOT_REGIONS["ZS"] == radar.ROOT_REGIONS["ZM"] == radar.ROOT_REGIONS["ZL"]
    assert radar.ROOT_REGIONS["ZO"] == radar.ROOT_REGIONS["ZR"] == []


# --------------------------------------------------------------------------
# Rounding: JavaScript's, not Python's. These are the traps a naive port hits.
# --------------------------------------------------------------------------

def test_js_round_breaks_ties_toward_positive_infinity():
    # Math.round(12.5) === 13 and Math.round(-11.5) === -11.
    # Python's round() answers 12 and -12 (banker's rounding) — the bug this
    # helper exists to prevent, so assert the DIFFERENCE explicitly.
    assert radar.js_round(12.5) == 13
    assert round(12.5) == 12
    assert radar.js_round(-11.5) == -11
    assert round(-11.5) == -12
    assert radar.js_round(25.895161290322577) == 26
    assert radar.js_round(-0.4) == 0


def test_fixed2_matches_tofixed_including_the_half_cent_cases():
    """All values below were read off a real JS engine, not derived by eye —
    both of the traps here were originally hand-derived BACKWARDS."""
    # (0.125).toFixed(2) === "0.13"; Python's round(0.125, 2) === 0.12.
    assert radar.fixed2(0.125) == 0.13
    assert round(0.125, 2) == 0.12
    # (-0.125).toFixed(2) === "-0.13": toFixed takes the ABSOLUTE VALUE before
    # picking "the larger n", so it ties AWAY FROM ZERO — unlike Math.round,
    # which ties toward +Infinity (see the next assertion). Implementing one
    # rule for both is the easy mistake; these two lines pin the difference.
    assert radar.fixed2(-0.125) == -0.13
    assert radar.js_round(-11.5) == -11
    # 0.145 is stored a hair BELOW the tie (0.14499999999999999000…), so
    # toFixed answers "0.14" — exact-decimal handling, not a float multiply,
    # is what keeps Python on the same side of the boundary.
    assert radar.fixed2(0.145) == 0.14
    assert radar.fixed2(0.2554) == 0.26


# --------------------------------------------------------------------------
# Factor math — hand-computed from the spec
# --------------------------------------------------------------------------

def test_momentum_scores_the_two_comparisons_independently():
    rising = [100.0 + i for i in range(60)]          # last > sma20, sma20 > sma50
    assert radar.momentum_dim(rising)["score"] == 1.0
    falling = [200.0 - i for i in range(60)]
    assert radar.momentum_dim(falling)["score"] == -1.0
    # Above a rising-then-stalled SMA20 that still sits below the SMA50:
    # +0.5 - 0.5 = 0.0, the real ZC 2026-07-20 shape.
    mixed = [500.0] * 40 + [400.0] * 19 + [460.0]
    d = radar.momentum_dim(mixed)
    assert d["score"] == 0.0 and d["sma20"] < d["sma50"] and d["last"] > d["sma20"]


def test_momentum_degrades_with_short_history_and_is_never_none():
    """<20 bars: neither comparison is computable, so the factor scores 0 and
    still counts toward coverage — matching radar.js, where `score` starts at
    0 and only the increments are conditional."""
    d = radar.momentum_dim([100.0] * 5)
    assert d["score"] == 0.0 and d["sma20"] is None and d["sma50"] is None
    # 20-49 bars: the last-vs-SMA20 half only.
    d = radar.momentum_dim([100.0 + i for i in range(25)])
    assert d["score"] == 0.5 and d["sma50"] is None
    assert radar.momentum_dim([])["score"] is None  # no bars at all is unavailable


def test_sma_last_matches_the_javascript_rolling_accumulator():
    closes = [float(i) for i in range(1, 61)]
    assert radar.sma_last(closes, 20) == pytest.approx(50.5)   # mean of 41..60
    assert radar.sma_last(closes, 50) == pytest.approx(35.5)   # mean of 11..60
    assert radar.sma_last(closes[:10], 20) is None


def test_percentile_splits_ties():
    assert radar.percentile([1, 2, 2, 3], 2) == 0.5     # 1 below + 2/2 ties = 2/4
    assert radar.percentile([1, 2, 3, 4], 4) == 0.875   # 3 below + 0.5 tie = 3.5/4
    assert radar.percentile([1, 2, 3, 4], 1) == 0.125
    assert radar.percentile([5], 5) is None
    assert radar.percentile([1, None, 3], 3) == 0.75    # nulls drop out


def test_positioning_needs_min_cot_reports():
    nets = list(range(25))
    assert radar.positioning_dim(nets)["score"] is None
    assert radar.positioning_dim(nets)["reason"] == "history too short"
    nets = list(range(26))                    # latest = 25 = the max
    d = radar.positioning_dim(nets)
    # p = (25 below + 0.5 tie)/26 = 0.9807…  →  (p - 0.5) * 2 = 0.9615…
    assert d["score"] == pytest.approx(0.9615384615384616)
    assert d["reports"] == 26
    # A null latest net would make the JS percentile print a confident -1;
    # the mirror refuses instead (unreachable with real CFTC data).
    assert radar.positioning_dim([1] * 25 + [None])["score"] is None


def test_fundamentals_tightening_is_bullish_and_rounds_like_tofixed():
    """s2u 20 → 19: prior mean 20, (20-19)/20 * 2.5 = 0.125 exactly.
    toFixed(2) gives 0.13; Python's round(0.125, 2) would give 0.12."""
    years = {"2024/25": {"Ending Stocks": 20.0, "Domestic Consumption": 100.0},
             "2025/26": {"Ending Stocks": 19.0, "Domestic Consumption": 100.0}}
    d = radar.fundamentals_dim("ZC", years)
    assert d["score"] == 0.13
    assert d["stocksToUse"] == 20.0 - 1.0 and d["priorMean"] == 20.0
    # Loosening flips the sign.
    years["2025/26"]["Ending Stocks"] = 21.0
    assert radar.fundamentals_dim("ZC", years)["score"] == -0.13
    # Roots with no PSD sheet, and roots with a sheet but no visible rows.
    assert radar.fundamentals_dim("ZO", years)["score"] is None
    assert radar.fundamentals_dim("ZC", {})["reason"] == "no PSD data as of this date"
    one = {"2025/26": {"Ending Stocks": 19.0, "Domestic Consumption": 100.0}}
    assert radar.fundamentals_dim("ZC", one)["reason"] == "one year on file"


def test_stocks_to_use_is_world_scope_stocks_over_domestic_consumption():
    """The council-review fix, mirrored: world use must NOT add exports (world
    exports net against world imports — adding them double-counts)."""
    attrs = {"Ending Stocks": 300.0, "Domestic Consumption": 1000.0, "Exports": 200.0}
    assert radar.stocks_to_use(attrs) == 30.0        # not 300/1200 = 25.0
    assert radar.stocks_to_use({"Ending Stocks": 1.0}) is None
    assert radar.stocks_to_use({"Ending Stocks": 1.0, "Domestic Consumption": 0}) is None


def test_weather_takes_the_worst_region_and_tolerates_missing_anomalies():
    assert radar.region_status(0.5, 5) == "Near avg"
    assert radar.region_status(2.0, 0) == "Watch"
    assert radar.region_status(0.0, -40) == "Watch"
    assert radar.region_status(4.0, 0) == "Stressed"
    assert radar.region_status(0.0, 130) == "Stressed"
    # JS coerces null to 0 rather than throwing — a region with no baseline
    # reads benign, it does not poison the factor.
    assert radar.region_status(None, None) == "Near avg"
    assert radar.weather_dim("ZC", ["Near avg", "Watch", "Near avg"])["score"] == 0.35
    assert radar.weather_dim("ZC", ["Watch", "Stressed"])["score"] == 0.7
    assert radar.weather_dim("ZC", ["Near avg"])["score"] == 0.0
    # No tracked region (oats/rice) vs. tracked regions with no observations:
    # both unavailable, but for different reasons the API surfaces separately.
    assert radar.weather_dim("ZO", [])["reason"] == "no tracked growing region"
    assert radar.weather_dim("ZC", [])["reason"] == "no weather observations as of this date"


def test_curve_carry_is_bearish_and_inversion_bullish():
    # front 500, next 470 → spread -30, rel -0.06, score = clamp1(0.72) = 0.72
    d = radar.curve_dim([{"last": 500.0}, {"last": 470.0}])
    assert d["score"] == 0.72 and d["spread"] == -30.0
    # Normal ~5% quarterly carry lands lean bearish, not saturated.
    assert radar.curve_dim([{"last": 400.0}, {"last": 420.0}])["score"] == -0.6
    # Extremes clamp rather than run away.
    assert radar.curve_dim([{"last": 100.0}, {"last": 200.0}])["score"] == -1.0
    assert radar.curve_dim([{"last": 500.0}, {"last": None}])["reason"] == "missing month"
    assert radar.curve_dim([{"last": 500.0}])["reason"] == "chain too short"
    assert radar.curve_dim([])["reason"] == "no curve data as of this date"


# --------------------------------------------------------------------------
# Composite + bands
# --------------------------------------------------------------------------

def _dims(**scores):
    return {k: {"score": scores.get(k)} for k in radar.DIM_ORDER}


def test_composite_averages_only_the_available_factors():
    c = radar.composite(_dims(momentum=1.0, weather=0.0))
    assert c == {"score": 50, "band": "Bullish", "coverage": 2, "of": 5}
    c = radar.composite(_dims(momentum=0.5, positioning=0.25, fundamentals=0.13,
                              weather=0.35, curve=-0.6))
    # (0.5 + 0.25 + 0.13 + 0.35 - 0.6) / 5 = 0.126 → 12.6 → 13
    assert c["score"] == 13 and c["coverage"] == 5 and c["band"] == "Lean bullish"
    empty = radar.composite(_dims())
    assert empty["score"] is None and empty["band"] == "No read" and empty["coverage"] == 0


def test_composite_rounding_decides_the_band_at_the_boundary():
    """mean 0.125 → 12.5 → Math.round = 13 ⇒ Lean bullish. Python's round()
    would say 12 — still Lean bullish here, so the real tell is the score."""
    c = radar.composite(_dims(momentum=0.25, weather=0.0))
    assert c["score"] == 13
    # mean -0.115 → -11.5 → Math.round = -11 ⇒ Neutral. Python's round() gives
    # -12, which would print Lean bearish: a WRONG BAND, not just a wrong digit.
    c = radar.composite(_dims(momentum=-0.23, weather=0.0))
    assert c["score"] == -11 and c["band"] == "Neutral"


def test_band_thresholds_are_inclusive_at_the_edges():
    assert radar.band_for(40) == "Bullish"
    assert radar.band_for(39) == "Lean bullish"
    assert radar.band_for(12) == "Lean bullish"
    assert radar.band_for(11) == "Neutral"
    assert radar.band_for(-11) == "Neutral"
    assert radar.band_for(-12) == "Lean bearish"
    assert radar.band_for(-40) == "Bearish"
    assert radar.band_for(None) == "No read"


# --------------------------------------------------------------------------
# The writer, against a seeded DB
# --------------------------------------------------------------------------

def _seed(bars_from="2026-03-02", days=60, root="ZC"):
    """A deterministic rising market with COT history, PSD, weather and a
    curve. Returns the list of bar dates written."""
    start = date.fromisoformat(bars_from)
    dates = []
    with db.connect() as conn:
        conn.execute("DELETE FROM futures_bars WHERE symbol = ?", (root,))
        conn.execute("DELETE FROM cot_reports WHERE root = ?", (root,))
        conn.execute("DELETE FROM radar_snapshots WHERE root = ?", (root,))
        for i in range(days):
            d = (start + timedelta(days=i)).isoformat()
            dates.append(d)
            close = 400.0 + i
            db.upsert(conn, "futures_bars", {
                "symbol": root, "d": d, "open": close, "high": close, "low": close,
                "close": close, "volume": 0, "source": "test", "fetched_at": "2026-05-01T00:00:00+00:00",
            }, ("symbol", "d"))
        # 30 weekly reports counting BACK from a week before the last bar, so
        # all of them are published (past the 3-day lag) by the newest
        # snapshot date. mm_net grows over time, putting the latest at the top
        # of its own range.
        newest_report = start + timedelta(days=days - 8)
        for w in range(30):
            db.upsert(conn, "cot_reports", {
                "root": root, "report_date": (newest_report - timedelta(days=7 * w)).isoformat(),
                "mm_long": 0, "mm_short": 0, "mm_net": 1000 * (30 - w), "open_interest": 0,
                "fetched_at": "2026-05-01T00:00:00+00:00",
            }, ("root", "report_date"))
    return dates


def test_compute_backfills_then_refreshes_idempotently():
    dates = _seed()
    with db.connect() as conn:
        status, detail, rows = radar.compute(conn)
    assert status == "ok"
    assert "backfill" in detail
    with db.connect() as conn:
        n = conn.execute("SELECT COUNT(*) FROM radar_snapshots WHERE root='ZC'").fetchone()[0]
        first, last = conn.execute(
            "SELECT MIN(d), MAX(d) FROM radar_snapshots WHERE root='ZC'").fetchone()
    assert n == len(dates) and first == dates[0] and last == dates[-1]

    # Re-running writes no new rows (upsert on (root, d)) and no longer claims
    # a backfill — it just brings the newest date up to date.
    with db.connect() as conn:
        status2, detail2, rows2 = radar.compute(conn)
    with db.connect() as conn:
        n2 = conn.execute("SELECT COUNT(*) FROM radar_snapshots WHERE root='ZC'").fetchone()[0]
    assert n2 == n and "backfill" not in detail2 and rows2 < rows


def test_the_current_session_sees_current_state_tables_but_history_does_not():
    """curve_quotes/psd_data are upsert-in-place with a single fetched_at, and
    that fetch lands AFTER the session it describes. The newest snapshot must
    still score the curve (otherwise the API serves 4 factors while the page
    shows 5), while older dates must not back-project it."""
    dates = _seed()
    with db.connect() as conn:
        conn.execute("DELETE FROM curve_quotes WHERE root = 'ZC'")
        for sym, label, last in (("ZCU26", "Sep 26", 500.0), ("ZCZ26", "Dec 26", 470.0)):
            db.upsert(conn, "curve_quotes", {
                "root": "ZC", "month_symbol": sym, "month_label": label, "last": last,
                "prev_settle": last, "fetched_at": "2026-12-01T00:00:00+00:00",  # AFTER every bar
            }, ("root", "month_symbol"))
        ctx = radar._load(conn)

    current = radar.snapshot_root(ctx, "ZC", dates[-1], current=True)
    assert current["factors"]["curve"]["score"] == 0.72      # inverted → bullish
    historical = radar.snapshot_root(ctx, "ZC", dates[-1], current=False)
    assert historical["factors"]["curve"]["score"] is None
    assert current["coverage"] == historical["coverage"] + 1


def test_a_stored_posture_is_not_rewritten_when_a_newer_date_arrives():
    """Regression guard: the current-session row scores the curve, so if
    compute() re-touched older rows, yesterday's posture would silently lose a
    factor the next day — rewriting history AND manufacturing a coverage change
    that the flips feed would read as a data event."""
    dates = _seed(days=40)
    with db.connect() as conn:
        conn.execute("DELETE FROM curve_quotes WHERE root = 'ZC'")
        for sym, last in (("ZCU26", 500.0), ("ZCZ26", 470.0)):
            db.upsert(conn, "curve_quotes", {
                "root": "ZC", "month_symbol": sym, "month_label": sym, "last": last,
                "prev_settle": last, "fetched_at": "2026-12-01T00:00:00+00:00",
            }, ("root", "month_symbol"))
        radar.compute(conn)
        before = conn.execute(
            "SELECT score, band, coverage FROM radar_snapshots WHERE root='ZC' AND d=?",
            (dates[-1],)).fetchone()
    assert before["coverage"] >= 3  # it was current, so the curve counted

    # A new session lands; the previously-current row must be untouched.
    with db.connect() as conn:
        newer = (date.fromisoformat(dates[-1]) + timedelta(days=1)).isoformat()
        db.upsert(conn, "futures_bars", {
            "symbol": "ZC", "d": newer, "open": 450.0, "high": 450.0, "low": 450.0,
            "close": 450.0, "volume": 0, "source": "test",
            "fetched_at": "2026-05-01T00:00:00+00:00"}, ("symbol", "d"))
        radar.compute(conn)
        after = conn.execute(
            "SELECT score, band, coverage FROM radar_snapshots WHERE root='ZC' AND d=?",
            (dates[-1],)).fetchone()
    assert dict(after) == dict(before)


def test_snapshot_records_coverage_and_a_factor_breakdown():
    _seed()
    with db.connect() as conn:
        radar.compute(conn)
        row = conn.execute(
            "SELECT * FROM radar_snapshots WHERE root='ZC' ORDER BY d DESC LIMIT 1").fetchone()
    factors = json.loads(row["factors"])
    assert set(factors) == set(radar.DIM_ORDER)
    # A steadily rising market with a steadily growing fund net: both factors
    # score, and the stored coverage counts exactly the scored ones.
    assert factors["momentum"]["score"] == 1.0
    assert factors["positioning"]["score"] > 0
    assert row["coverage"] == sum(1 for f in factors.values() if f["score"] is not None)
    assert row["band"] == radar.band_for(row["score"])
    # Every unavailable factor says WHY rather than scoring zero — the whole
    # point of keeping None and 0 apart.
    unavailable = [k for k, f in factors.items() if f["score"] is None]
    assert unavailable, "expected at least one factor with no data in the seeded DB"
    assert all(factors[k].get("reason") for k in unavailable)


def test_cot_reports_are_invisible_until_their_publication_date():
    """A Tuesday report publishes the following Friday. Backfilling without
    that lag would let Wednesday's snapshot read Friday's release."""
    tuesday = date(2026, 5, 5)          # a Tuesday
    with db.connect() as conn:
        conn.execute("DELETE FROM cot_reports WHERE root = 'ZW'")
        for w in range(30):
            db.upsert(conn, "cot_reports", {
                "root": "ZW", "report_date": (tuesday - timedelta(days=7 * w)).isoformat(),
                "mm_long": 0, "mm_short": 0, "mm_net": 5000 - 100 * w, "open_interest": 0,
                "fetched_at": "2026-05-01T00:00:00+00:00",
            }, ("root", "report_date"))
        ctx = radar._load(conn)
    wed = radar.snapshot_root(ctx, "ZW", "2026-05-06")
    fri = radar.snapshot_root(ctx, "ZW", "2026-05-08")
    # Same market, one day apart: Wednesday can only see 29 reports, Friday 30.
    assert wed["factors"]["positioning"]["reports"] == 29
    assert fri["factors"]["positioning"]["reports"] == 30


def test_a_date_with_no_scorable_factor_stores_no_row():
    """score is NOT NULL by design: a posture nobody can compute is not a
    Neutral posture, it is an absent one."""
    with db.connect() as conn:
        conn.execute("DELETE FROM radar_snapshots WHERE root = 'ZR'")
        ctx = radar._load(conn)
    # Long before any data exists, nothing scores.
    assert radar.snapshot_root(ctx, "ZR", "2001-01-01") is None


# --------------------------------------------------------------------------
# Endpoints
# --------------------------------------------------------------------------

def test_history_is_free_but_the_factor_breakdown_is_pro(client, pro_user):
    _seed()
    with db.connect() as conn:
        radar.compute(conn)

    anon = client.get("/api/radar/history?root=ZC&days=365")
    assert anon.status_code == 200
    body = anon.json()
    assert body["detail"] == "bands" and body["series"]
    assert all("factors" not in row for row in body["series"])
    assert set(body["series"][0]) == {"d", "score", "band", "coverage"}

    pro = client.get("/api/radar/history?root=ZC&days=365", headers=auth(pro_user["token"]))
    assert pro.status_code == 200
    pro_body = pro.json()
    assert pro_body["detail"] == "full"
    assert all("factors" in row for row in pro_body["series"])
    assert set(pro_body["series"][0]["factors"]) == set(radar.DIM_ORDER)


def test_history_free_shape_for_a_free_user_and_a_junk_token(client, free_user):
    _seed()
    with db.connect() as conn:
        radar.compute(conn)
    for headers in (auth(free_user["token"]), auth("not-a-real-token"), {}):
        r = client.get("/api/radar/history?root=ZC", headers=headers)
        # A stale bearer must not turn a FREE endpoint into an error page.
        assert r.status_code == 200
        assert r.json()["detail"] == "bands"


def test_history_validates_root_and_clamps_days(client):
    assert client.get("/api/radar/history?root=NOPE").status_code == 404
    assert client.get("/api/radar/history?root=zc").status_code == 200   # case-insensitive
    r = client.get("/api/radar/history?root=ZC&days=99999")
    assert r.status_code == 200
    r = client.get("/api/radar/history?root=ZC&days=-5")
    assert r.status_code == 200


def test_flips_are_free_and_report_band_changes(client):
    with db.connect() as conn:
        conn.execute("DELETE FROM radar_snapshots WHERE root = 'ZM'")
        today = date.today()
        for i, (score, band, cov) in enumerate([
                (5, "Neutral", 3), (5, "Neutral", 3), (20, "Lean bullish", 3)]):
            db.upsert(conn, "radar_snapshots", {
                "root": "ZM", "d": (today - timedelta(days=5 - i)).isoformat(),
                "score": score, "band": band, "coverage": cov, "factors": "{}",
                "computed_at": "2026-05-01T00:00:00+00:00",
            }, ("root", "d"))
    r = client.get("/api/radar/flips?days=30")
    assert r.status_code == 200
    zm = [f for f in r.json()["flips"] if f["root"] == "ZM"]
    assert len(zm) == 1
    assert zm[0]["from_band"] == "Neutral" and zm[0]["to_band"] == "Lean bullish"
    assert zm[0]["score"] == 20 and zm[0]["date"] == (date.today() - timedelta(days=3)).isoformat()


def test_a_band_change_across_different_coverage_is_not_a_flip(client):
    """The honesty rule: a factor arriving or dropping out moves the average,
    but that is a DATA event. Reporting it as a market signal would be a
    fabricated claim — and the first backfill is full of these boundaries."""
    with db.connect() as conn:
        conn.execute("DELETE FROM radar_snapshots WHERE root = 'ZL'")
        today = date.today()
        for i, (score, band, cov) in enumerate([
                (5, "Neutral", 2), (35, "Lean bullish", 3)]):   # coverage 2 → 3
            db.upsert(conn, "radar_snapshots", {
                "root": "ZL", "d": (today - timedelta(days=3 - i)).isoformat(),
                "score": score, "band": band, "coverage": cov, "factors": "{}",
                "computed_at": "2026-05-01T00:00:00+00:00",
            }, ("root", "d"))
    flips = client.get("/api/radar/flips?days=30").json()["flips"]
    assert [f for f in flips if f["root"] == "ZL"] == []


def test_flips_empty_window_is_an_empty_list_not_an_error(client):
    """'No posture changes' is meaningful market information; the API must
    express it as data so the UI can render it as such."""
    r = client.get("/api/radar/flips?days=1")
    assert r.status_code == 200
    body = r.json()
    assert isinstance(body["flips"], list)
    assert body["days"] == 1


def test_flips_clamps_the_window(client):
    assert client.get("/api/radar/flips?days=9999").json()["days"] == 90
    assert client.get("/api/radar/flips?days=0").json()["days"] == 1


def test_radar_is_a_registered_refresh_source():
    """The C2-gated /api/refresh/radar lever, and the ingest_log audit trail
    that comes with SOURCES membership. Ordering matters: radar is derived, so
    refresh('all') must run it after the sources it reads."""
    from app import scheduler
    assert "radar" in scheduler.SOURCES
    assert list(scheduler.SOURCES)[-1] == "radar"
    assert scheduler._SOURCE_KEY["radar"] == "radar"
