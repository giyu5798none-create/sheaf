"""Server-side Grain Radar posture — the PYTHON MIRROR of frontend/src/radar.js.

===========================  PARITY CONTRACT  ===============================
This module reimplements, in Python, the exact factor + composite math that
frontend/src/radar.js runs in the browser. The two MUST agree: #/radar paints
the client computation while /api/radar/* serves this one, so any drift shows
up as the product contradicting itself ("Lean bullish +15" on the page, a flip
to "Neutral" in the feed). A shared implementation isn't possible across
JS/Python without a build step, so the mechanism is discipline + tests:

  * CHANGE BOTH FILES TOGETHER — radar.js carries the same warning pointing here.
  * backend/tests/test_radar.py encodes hand-computed cases, including the
    rounding traps where a naive Python port silently diverges (see js_round).

THE SPEC (each factor scores in [-1, +1], bullish-positive; None = genuinely
unavailable, which is NOT the same as 0 and stays OUT of the average):

  momentum      last vs SMA20 (+/-0.5) + SMA20 vs SMA50 (+/-0.5). Server reads
                the close of the snapshot date where the client reads the live
                quote — identical once EOD bars land, which is when the job runs.
  positioning   percentile of the newest managed-money net within its own
                visible history, mapped (p - 0.5) * 2. Needs >= MIN_COT reports.
  fundamentals  USDA PSD stocks-to-use vs the mean of prior years, tightening
                positive, scaled 2.5. World scope = ending stocks / domestic
                consumption (NOT + exports: world exports net against world
                imports — the double-count fixed in both files together).
  weather       worst crop-region status across the root's regions:
                Stressed 0.7 / Watch 0.35 / Near avg 0 (crop stress = supply
                risk = price-supportive).
  curve         front-vs-next spread relative to the front month, inverted and
                scaled 12: carry (ample) bearish, inversion (tight) bullish.

  composite     plain mean of the AVAILABLE scores, summed in the fixed dim
                order below, x100 and rounded -> "tilt"/score in -100..+100.
  bands         >= 40 Bullish | >= 12 Lean bullish | <= -40 Bearish |
                <= -12 Lean bearish | else Neutral.

DELIBERATE SERVER-ONLY DIVERGENCES (all of them make the server MORE honest
about history the client never has to reason about, and none can trigger for
"today", which is the date the VERIFY parity check compares):

  * COT visibility: a report is visible to date d only once published
    (report_date + COT_PUBLICATION_LAG_DAYS <= d). Backfilling without this
    would let Wednesday's snapshot read Friday's release. No-op for today.
  * PSD / curve are upsert-in-place CURRENT-STATE tables (one fetched_at, no
    history), so before their first fetch those factors are None rather than
    back-projected. The frontend never faces this: it only ever sees today.
  * weather with zero computable regions for the date -> None. The client
    would score 0 ("Near avg") because /api/regions always returns all eight
    regions, null anomalies included; scoring 0 from missing observations
    would be fabricating "the weather was normal".
  * a latest COT row with a NULL net -> None. The JS percentile would treat
    null as smaller than every number and print a confident -1; CFTC always
    reports the net, so this is unreachable rather than a real divergence.
=============================================================================
"""
import json
import logging
from datetime import date, timedelta
from decimal import Decimal, ROUND_FLOOR

from . import db
from .ingestion.connectors.curve_chain import expiry_key
from .regions import REGIONS

log = logging.getLogger("sheaf.radar")

# The grain complex — mirrors RADAR_ROOTS in radar.js (and the CFTC market map;
# test_radar asserts the three stay in step).
ROOTS = ["ZC", "ZW", "KE", "ZS", "ZM", "ZL", "ZO", "ZR"]

# Root -> USDA PSD commodity. Meal/oil are products of the soybean sheet;
# oats/rice have no PSD series -> fundamentals None. Mirrors PSD_FOR.
PSD_FOR = {"ZC": "corn", "ZW": "wheat", "KE": "wheat", "ZS": "soybeans"}

# Root -> region ids. The client matches CROP_KEYWORDS against each region's
# free-text `crop` string in the frontend fixtures; those matches are resolved
# here to the region ids in regions.py (test_radar pins the mapping).
_CORN = ["us-cb-west", "us-cb-east", "ua-central", "br-mato-grosso"]
_WHEAT = ["us-s-plains", "paris-basin", "ua-central", "ar-pampas", "au-wheatbelt-w"]
_SOY = ["us-cb-west", "us-cb-east"]
ROOT_REGIONS = {"ZC": _CORN, "ZW": _WHEAT, "KE": _WHEAT, "ZS": _SOY,
                "ZM": _SOY, "ZL": _SOY, "ZO": [], "ZR": []}

MIN_COT = 26                  # weekly reports before a percentile is honest
COT_PUBLICATION_LAG_DAYS = 3  # Tuesday as-of data publishes Friday ~15:30 ET

DIM_ORDER = ["momentum", "positioning", "fundamentals", "weather", "curve"]


# --- rounding: JavaScript's, not Python's -----------------------------------
# Python's round() is banker's rounding and matches NEITHER of the two JS rules
# below, so every rounded value in this module goes through these helpers.
# Decimal(float) is the EXACT binary value of the double, which is what lets
# them reproduce the JS results rather than approximate them (float arithmetic
# like x*100 introduces its own error right at the tie).
#
# The two rules are NOT the same, which is easy to get wrong:
#   Math.round ties toward +Infinity          → Math.round(-11.5) === -11
#   toFixed    ties AWAY FROM ZERO            → (-0.125).toFixed(2) === "-0.13"
# because toFixed takes the absolute value FIRST (ES2024 21.1.3.3 step 6) and
# only then picks "the larger n", re-attaching the sign afterwards. Verified
# against a real engine, not derived from the spec by eye.

def js_round(x):
    """Math.round(x) — ties toward +Infinity."""
    return int((Decimal(x) + Decimal("0.5")).to_integral_value(rounding=ROUND_FLOOR))


def fixed2(x):
    """+x.toFixed(2) — 2dp, ties away from zero (sign applied after rounding)."""
    neg = x < 0
    mag = (Decimal(-x if neg else x) * 100 + Decimal("0.5")).to_integral_value(rounding=ROUND_FLOOR)
    out = float(mag) / 100
    return -out if neg else out


def clamp1(x):
    return max(-1.0, min(1.0, x))


# --- pure math (the parity surface the tests exercise directly) -------------

def sma_last(closes, n):
    """Trailing mean of the last n closes, or None — computed with the SAME
    rolling accumulator as indicators.js sma() rather than a fresh sum of the
    tail. The accumulated float drift is identical that way, so a knife-edge
    `last > sma20` comparison can't resolve differently on the two sides."""
    if not (n > 0) or len(closes) < n:
        return None
    total = 0.0
    out = None
    for i, c in enumerate(closes):
        total += c
        if i >= n:
            total -= closes[i - n]
        if i >= n - 1:
            out = total / n
    return out


def percentile(values, v):
    """Rank of v within values, 0..1 — fraction strictly below plus half the
    ties, so an exact max ~ 1 and an exact min ~ 0. None when < 2 points."""
    xs = [x for x in values if x is not None]
    if len(xs) < 2:
        return None
    below = sum(1 for x in xs if x < v)
    equal = sum(1 for x in xs if x == v)
    return (below + equal / 2) / len(xs)


def stocks_to_use(attrs):
    """World stocks-to-use %, or None. attrs = {attribute: value} for one
    market year. World use = domestic consumption ONLY."""
    es = attrs.get("Ending Stocks")
    dc = attrs.get("Domestic Consumption")
    if es is None or dc is None or not dc > 0:
        return None
    return (es / dc) * 100


def region_status(temp_anom, precip_anom):
    """Port of store.js regionStatus(). The JS coerces null to 0 (Math.abs(null)
    is 0, and null <= -60 compares as 0 <= -60), so a missing anomaly reads as
    benign rather than throwing — mirrored here with the `or 0` defaults."""
    t = abs(temp_anom or 0)
    p = precip_anom or 0
    if t >= 4 or p <= -60 or p >= 120:
        return "Stressed"
    if t >= 2 or p <= -35 or p >= 60:
        return "Watch"
    return "Near avg"


_STATUS_RANK = {"Near avg": 0, "Watch": 1, "Stressed": 2}
_STATUS_SCORE = {"Near avg": 0.0, "Watch": 0.35, "Stressed": 0.7}


def band_for(tilt):
    """bandFor() in radar.js."""
    if tilt is None:
        return "No read"
    if tilt >= 40:
        return "Bullish"
    if tilt >= 12:
        return "Lean bullish"
    if tilt <= -40:
        return "Bearish"
    if tilt <= -12:
        return "Lean bearish"
    return "Neutral"


def composite(dims):
    """Plain mean of the available scores -> {score, band, coverage, of}.
    Summed as a left fold in DIM_ORDER, matching the JS reduce: float addition
    isn't associative, so the order is part of the contract."""
    scores = [dims[k]["score"] for k in DIM_ORDER if dims.get(k, {}).get("score") is not None]
    if not scores:
        return {"score": None, "band": band_for(None), "coverage": 0, "of": len(DIM_ORDER)}
    total = 0.0
    for s in scores:
        total += s
    tilt = js_round((total / len(scores)) * 100)
    return {"score": tilt, "band": band_for(tilt), "coverage": len(scores), "of": len(DIM_ORDER)}


# --- the five factors -------------------------------------------------------
# Each returns {"score": float|None, ...raw inputs} and, when the score is
# None, a "reason". Raw numbers only: the display strings ("71st pctile · 3y")
# stay in radar.js, so the two implementations share no formatting to drift on.

def momentum_dim(closes):
    """closes: every close up to and including the snapshot date, ascending."""
    if not closes:
        return {"score": None, "reason": "no bars"}  # unreachable: dates come FROM bars
    last = closes[-1]
    m20 = sma_last(closes, 20)
    m50 = sma_last(closes, 50)
    score = 0.0
    if m20 is not None:
        score += 0.5 if last > m20 else -0.5 if last < m20 else 0.0
    if m20 is not None and m50 is not None:
        score += 0.5 if m20 > m50 else -0.5 if m20 < m50 else 0.0
    return {"score": score, "last": last, "sma20": m20, "sma50": m50, "bars": len(closes)}


def positioning_dim(nets):
    """nets: managed-money net per visible weekly report, oldest first."""
    if not nets:
        return {"score": None, "reason": "no reports"}
    if len(nets) < MIN_COT:
        return {"score": None, "reason": "history too short", "reports": len(nets)}
    latest = nets[-1]
    if latest is None:
        return {"score": None, "reason": "latest report has no net", "reports": len(nets)}
    p = percentile(nets, latest)
    if p is None:
        return {"score": None, "reason": "history too short", "reports": len(nets)}
    return {"score": clamp1((p - 0.5) * 2), "mmNet": latest,
            "percentile": p, "reports": len(nets)}


def fundamentals_dim(root, years):
    """years: {market_year: {attribute: value}} visible at the snapshot date."""
    if root not in PSD_FOR:
        return {"score": None, "reason": "no PSD sheet for this root"}
    if not years:
        return {"score": None, "reason": "no PSD data as of this date"}
    s2u = [v for v in (stocks_to_use(years[y]) for y in sorted(years)) if v is not None]
    if len(s2u) < 2:
        return {"score": None, "reason": "one year on file",
                "stocksToUse": s2u[0] if s2u else None}
    latest = s2u[-1]
    prior = s2u[:-1]
    prior_mean = sum(prior) / len(prior)
    score = fixed2(clamp1(((prior_mean - latest) / prior_mean) * 2.5)) if prior_mean else 0.0
    return {"score": score, "stocksToUse": latest, "priorMean": prior_mean, "years": len(s2u)}


def weather_dim(root, statuses):
    """statuses: region_status per COMPUTABLE region for the date (regions with
    no observations yet are absent, not assumed normal)."""
    if not ROOT_REGIONS.get(root):
        return {"score": None, "reason": "no tracked growing region"}
    if not statuses:
        return {"score": None, "reason": "no weather observations as of this date"}
    worst = max(statuses, key=lambda s: _STATUS_RANK[s])
    return {"score": _STATUS_SCORE[worst], "worst": worst, "regions": len(statuses)}


def curve_dim(chain):
    """chain: [{last, label}, ...] in expiry order, visible at the date."""
    if len(chain) < 2:
        return {"score": None, "reason": "chain too short" if chain else "no curve data as of this date"}
    front, nxt = chain[0], chain[1]
    if front["last"] is None or nxt["last"] is None:
        return {"score": None, "reason": "missing month"}
    spread = nxt["last"] - front["last"]
    rel = spread / abs(front["last"]) if front["last"] else 0.0
    return {"score": fixed2(clamp1(-rel * 12)), "spread": spread,
            "front": front["last"], "next": nxt["last"]}


# --- data loading -----------------------------------------------------------
# Everything the factors need is read ONCE per run and sliced per date in
# memory: a backfill touches ~250 dates x 8 roots, and re-querying per date
# would turn that into tens of thousands of round trips.

def _load(conn):
    ctx = {"bars": {}, "cot": {}, "psd": {}, "curve": {}, "weather": {}, "clim": {}}
    for root in ROOTS:
        rows = conn.execute(
            "SELECT d, close FROM futures_bars WHERE symbol = ? AND close IS NOT NULL "
            "ORDER BY d", (root,)).fetchall()
        ctx["bars"][root] = [(r["d"], r["close"]) for r in rows]
        cot = conn.execute(
            "SELECT report_date, mm_net FROM cot_reports WHERE root = ? ORDER BY report_date",
            (root,)).fetchall()
        ctx["cot"][root] = [(r["report_date"], r["mm_net"]) for r in cot]
        curve = conn.execute(
            "SELECT month_symbol, month_label, last, fetched_at FROM curve_quotes WHERE root = ?",
            (root,)).fetchall()
        ctx["curve"][root] = sorted(
            [{"symbol": r["month_symbol"], "label": r["month_label"], "last": r["last"],
              "seen": r["fetched_at"][:10]} for r in curve],
            key=lambda m: expiry_key(m["symbol"]))
    for commodity in set(PSD_FOR.values()):
        rows = conn.execute(
            "SELECT market_year, attribute, value, fetched_at FROM psd_data WHERE commodity = ?",
            (commodity,)).fetchall()
        ctx["psd"][commodity] = [(r["market_year"], r["attribute"], r["value"],
                                  r["fetched_at"][:10]) for r in rows]
    for reg in REGIONS:
        rows = conn.execute(
            "SELECT d, tmean, precip_mm FROM weather_daily WHERE region_id = ? AND kind = 'obs' "
            "ORDER BY d", (reg["id"],)).fetchall()
        ctx["weather"][reg["id"]] = [(r["d"], r["tmean"], r["precip_mm"]) for r in rows]
        for c in conn.execute(
                "SELECT month, t2m_norm, precip_mm_norm FROM climatology WHERE region_id = ?",
                (reg["id"],)).fetchall():
            ctx["clim"][(reg["id"], c["month"])] = (c["t2m_norm"], c["precip_mm_norm"])
    return ctx


def _anomalies_at(ctx, region_id, d):
    """As-of-date port of ingestion/weather.py region_anomalies() — same
    windows (7 observed days for temperature, 30 for precipitation), same
    baselines, same Python rounding, plus a `<= d` bound (d=None → no bound,
    i.e. exactly what /api/regions serves). The rounding matters for parity:
    the client scores the values THIS arithmetic already rounded, because they
    reach it through that endpoint."""
    obs = [r for r in ctx["weather"].get(region_id, []) if d is None or r[0] <= d][-30:]
    if not obs:
        return None
    obs_desc = list(reversed(obs))  # newest first, matching the ORDER BY d DESC
    norm = ctx["clim"].get((region_id, int(obs_desc[0][0][5:7])))
    temp_anom = None
    temps = [r[1] for r in obs_desc[:7] if r[1] is not None]
    if temps and norm and norm[0] is not None:
        temp_anom = round(sum(temps) / len(temps) - norm[0], 1)
    precip_anom = None
    precs = [r[2] for r in obs_desc if r[2] is not None]
    if precs and norm and norm[1]:
        precip_anom = round((sum(precs) / norm[1] - 1) * 100)
    return (temp_anom, precip_anom)


def snapshot_root(ctx, root, d, current=False):
    """The posture of one root on one date, or None when nothing scores.
    Returns {"score", "band", "coverage", "factors"}.

    `current` marks the most recent session — the row that means "the posture
    NOW", which is what #/radar computes live in the browser. For that row the
    current-state inputs apply as they stand: curve_quotes and psd_data have no
    history at all (upsert-in-place, one fetched_at), and their fetch almost
    always lands AFTER the session's bar, so a plain `seen <= d` test would
    make the curve factor permanently invisible — the API would serve a 4-factor
    posture while the page shows 5. Weather joins them for the same reason: the
    client reads /api/regions, which is unbounded.

    Earlier dates stay strictly as-of, and compute() never rewrites a row once
    it has stopped being `current`, so history doesn't churn."""
    closes = [c for bd, c in ctx["bars"].get(root, []) if bd <= d]

    # Positioning is date-bound even when current: the publication lag is a
    # real-world fact ("today" also cannot see an unpublished report), so this
    # gives the same answer the client gets from /api/cot.
    cutoff = (date.fromisoformat(d) - timedelta(days=COT_PUBLICATION_LAG_DAYS)).isoformat()
    nets = [net for rd, net in ctx["cot"].get(root, []) if rd <= cutoff]

    commodity = PSD_FOR.get(root)
    years = {}
    for market_year, attribute, value, seen in ctx["psd"].get(commodity, []):
        if current or seen <= d:
            years.setdefault(market_year, {})[attribute] = value

    statuses = []
    for region_id in ROOT_REGIONS.get(root, []):
        anom = _anomalies_at(ctx, region_id, None if current else d)
        if anom is not None:
            statuses.append(region_status(anom[0], anom[1]))

    chain = [m for m in ctx["curve"].get(root, []) if current or m["seen"] <= d]

    dims = {
        "momentum": momentum_dim(closes),
        "positioning": positioning_dim(nets),
        "fundamentals": fundamentals_dim(root, years),
        "weather": weather_dim(root, statuses),
        "curve": curve_dim(chain),
    }
    comp = composite(dims)
    if comp["score"] is None:
        return None  # nothing scored — there is no posture to record
    return {"score": comp["score"], "band": comp["band"],
            "coverage": comp["coverage"], "factors": dims}


def compute(conn):
    """Recompute posture snapshots; returns (status, detail, rows) for
    ingestion.base.run(). On an empty table this backfills every date the
    underlying tables can honestly reconstruct (bars are the calendar — about a
    year) and logs the range; afterwards it refreshes from the newest stored
    snapshot forward, so a missed day self-heals on the next run and a same-day
    re-run simply upserts the same row."""
    ctx = _load(conn)
    computed_at = db.now_iso()
    written, skipped = 0, 0
    backfilled, first_date, last_date = 0, None, None

    for root in ROOTS:
        dates = [bd for bd, _ in ctx["bars"].get(root, [])]
        if not dates:
            continue
        latest = dates[-1]
        newest = conn.execute(
            "SELECT MAX(d) AS d FROM radar_snapshots WHERE root = ?", (root,)).fetchone()["d"]
        # Only dates NEWER than what's stored, plus the current session's row —
        # which is always refreshed, so a feed that lands after the job ran
        # (a late COT release, a curve fetch) still reaches today's posture.
        # Deliberately never re-touching older rows is what keeps history
        # stable: a stored posture is what we knew on that date, and rewriting
        # it later would also manufacture coverage changes that the flips feed
        # reads as data events.
        todo = [d for d in dates if newest is None or d > newest]
        if latest not in todo:
            todo.append(latest)
        if newest is None:
            backfilled += len(todo)
        for d in todo:
            snap = snapshot_root(ctx, root, d, current=(d == latest))
            if snap is None:
                skipped += 1
                continue
            db.upsert(conn, "radar_snapshots", {
                "root": root, "d": d, "score": snap["score"], "band": snap["band"],
                "coverage": snap["coverage"], "factors": json.dumps(snap["factors"]),
                "computed_at": computed_at,
            }, ("root", "d"))
            written += 1
            first_date = d if first_date is None or d < first_date else first_date
            last_date = d if last_date is None or d > last_date else last_date

    if not written:
        return ("skipped", "no bars to compute postures from", 0)
    span = f"{first_date}→{last_date}"
    if backfilled:
        log.info("radar backfill: %d snapshot(s) over %s", backfilled, span)
    detail = f"{'backfill ' if backfilled else ''}{span}"
    if skipped:
        detail += f" ({skipped} date(s) with no scorable factor)"
    return ("ok", detail, written)
