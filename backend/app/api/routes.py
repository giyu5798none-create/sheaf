"""HTTP API surface. Small and honest: every payload carries source + mode so
the frontend can label data (LIVE/DELAYED/SIM) truthfully. Reads only from
SQLite — ingestion happens in the scheduler / refresh endpoint.

Tiers: quotes/bars/news/regions/meta/health are the free surface; COT, S&D and
curve are Pro, enforced HERE (the frontend gate is UX, not authorization) —
with ONE carve-out: a free account reads those three for its PINNED grain root
(F3), so the Radar's factor detail is genuinely free for one grain. Radar
history/flips are free too, but history hands the per-factor breakdown only to
Pro — a soft split via optional_pro."""
import hmac
import json
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request

from .. import config, db, radar
from ..auth import _effective_tier, optional_pro, require_account
from ..symbols import YAHOO, LIVE_SYMBOLS
from ..regions import REGIONS
from ..ingestion.connectors.cftc_cot import MARKETS as COT_MARKETS
from ..ingestion.connectors.curve_chain import CYCLES as CURVE_CYCLES, expiry_key
from ..ingestion.connectors.usda_psd import COMMODITIES as PSD_COMMODITIES

router = APIRouter(prefix="/api")

# Sources surfaced in /api/health. nass/psd are optional (configured flag).
_HEALTH_SOURCES = ["yahoo", "open-meteo", "nasa-power", "nass", "gdelt", "cot", "psd", "curve"]

# --- the pinned-grain carve-out (F3) ----------------------------------------
# Free tier = the Radar for ONE grain in full depth. The three Pro data routes
# therefore answer per-ROOT, not per-tier, which is why they authenticate with
# require_account and decide here. The 403 names the way out (pin it) as well
# as the upsell — a free account is one click from reading this root.
_PIN_DETAIL = "pro required — or pin this grain"
_PIN_KEY = "radar.pin"


def _pinned_root(conn, user_id):
    """The account's pinned grain root, defaulting to ZC.

    Written by the client through the generic prefs KV (PUT /api/prefs/radar.pin,
    {"root": "ZW"}), so the value is validated HERE on every read rather than on
    write: a malformed or hostile blob can only ever degrade its own owner to
    the default, never widen access beyond one root, and prefs.py stays a
    generic key-value store with no per-key special cases."""
    row = conn.execute("SELECT value FROM user_prefs WHERE user_id = ? AND key = ?",
                       (user_id, _PIN_KEY)).fetchone()
    if row:
        try:
            root = json.loads(row["value"])["root"]
        except (ValueError, TypeError, KeyError, IndexError):
            return "ZC"
        if root in radar.ROOTS:
            return root
    return "ZC"


@router.get("/health")
def health():
    """Per-source freshness + overall mode. 'age_s' = seconds since the last
    successful ingest for that source; null if never run."""
    now = datetime.now(timezone.utc)
    with db.connect() as conn:
        fresh = db.source_freshness(conn)
    sources = {}
    for name in _HEALTH_SOURCES:
        f = fresh.get(name, {})
        last_ok = f.get("last_ok")
        age = None
        if last_ok:
            age = int((now - datetime.fromisoformat(last_ok)).total_seconds())
        entry = {"last_ok": last_ok, "age_s": age, "last_status": f.get("last_status")}
        if name == "nass":
            entry["configured"] = bool(config.NASS_API_KEY)
        if name == "psd":
            entry["configured"] = bool(config.FAS_API_KEY)
        sources[name] = entry
    return {"ok": True, "db_path": config.DB_PATH, "mode": config.FEED_MODE, "sources": sources}


REFRESH_COOLDOWN_S = 60


@router.post("/refresh/{source}")
def refresh(source: str, request: Request):
    """Manually trigger ingestion for one source (yahoo|weather|power|nass|
    news|cot|psd|curve) or 'all' — the demo/admin lever: fetch on demand and
    watch the board repaint.

    Gate (C2): with ADMIN_TOKEN configured, callers must present it in the
    X-Admin-Token header — the loopback check alone is spoofable behind any
    reverse proxy (every proxied request arrives from loopback). Without
    ADMIN_TOKEN the old loopback-only dev behavior stands (main.py logs a
    dev-open warning at startup). A per-source cooldown applies regardless of
    auth: hammering the upstreams (Yahoo/USDA/NASA/GDELT) from this server's
    IP is a rate-ban, whoever pushes the button."""
    if config.ADMIN_TOKEN:
        supplied = request.headers.get("X-Admin-Token") or ""
        if not hmac.compare_digest(supplied.encode(), config.ADMIN_TOKEN.encode()):
            raise HTTPException(403, "bad or missing X-Admin-Token")
    else:
        host = request.client.host if request.client else ""
        if host not in ("127.0.0.1", "::1"):
            raise HTTPException(403, "refresh is a local dev lever — localhost only")
    from ..scheduler import SOURCES, last_ingest_age, refresh as run_refresh
    # Cooldown AFTER auth (unauthenticated callers learn nothing about ingest
    # cadence) but regardless of it. 'all' refuses when ANY member source is
    # hot: a partial run that silently skipped sources would read as a full
    # refresh — refusing with the hot source named is the honest shape.
    names = list(SOURCES) if source == "all" else [source]
    for name in names:
        age = last_ingest_age(name)
        if age is not None and age < REFRESH_COOLDOWN_S:
            raise HTTPException(
                429,
                f"{name} was refreshed {int(age)}s ago — {REFRESH_COOLDOWN_S}s "
                f"per-source cooldown (retry in {REFRESH_COOLDOWN_S - int(age)}s)")
    results = run_refresh(source)
    return {"triggered": source, "results": results}


def _date_to_epoch_ms(d):
    return int(datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() * 1000)


@router.get("/quotes")
def quotes():
    """Latest quote per symbol. Live (Yahoo) symbols carry mode 'delayed';
    Euronext (no free feed) returns mode 'sim' so the frontend keeps simulating
    them. Symbols not yet ingested also fall back to 'sim'."""
    with db.connect() as conn:
        rows = {r["symbol"]: r for r in conn.execute("SELECT * FROM latest_quotes").fetchall()}
    out = []
    for sym in YAHOO:
        r = rows.get(sym)
        if r and r["source"] == "yahoo":
            out.append({
                "symbol": sym,
                "last": r["last"], "prevSettle": r["prev_settle"],
                "dayHigh": r["day_high"], "dayLow": r["day_low"],
                "volume": r["volume"], "oi": r["oi"], "month": r["month_label"],
                "history": json.loads(r["history_json"]) if r["history_json"] else [],
                "source": "yahoo", "mode": "delayed", "fetchedAt": r["fetched_at"],
            })
        else:
            out.append({"symbol": sym, "source": "sim", "mode": "sim"})
    return out


@router.get("/bars/{symbol}")
def bars(symbol: str, days: int = 260):
    symbol = symbol.upper()
    if symbol not in YAHOO:
        raise HTTPException(404, f"unknown symbol {symbol}")
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT d, open, high, low, close FROM futures_bars "
            "WHERE symbol = ? ORDER BY d DESC LIMIT ?", (symbol, days),
        ).fetchall()
    bars = [{"t": _date_to_epoch_ms(r["d"]), "o": r["open"], "h": r["high"],
             "l": r["low"], "c": r["close"]} for r in reversed(rows)]
    source = "yahoo" if bars else "sim"
    return {"symbol": symbol, "source": source, "bars": bars}


@router.get("/regions")
def regions():
    """Per-region weather anomalies + optional crop condition. Anomaly math
    lives in ingestion.weather (P3); this reads the computed values it stores.
    Returns a stable shape immediately so the frontend can bind early."""
    from ..ingestion import weather  # local import: available once P3 lands
    with db.connect() as conn:
        cond = {}
        for r in conn.execute(
            "SELECT region_id, week_ending, commodity, state, pct_ge FROM crop_condition "
            "WHERE (region_id, week_ending) IN "
            "(SELECT region_id, MAX(week_ending) FROM crop_condition GROUP BY region_id)"
        ).fetchall():
            cond[r["region_id"]] = r
        anomalies = weather.region_anomalies(conn)  # {region_id: {tempAnom, precipAnom, fetchedAt, sources}}
    out = []
    for reg in REGIONS:
        c = cond.get(reg["id"])
        a = anomalies.get(reg["id"], {})
        out.append({
            "name": reg["name"],
            "tempAnom": a.get("tempAnom"), "precipAnom": a.get("precipAnom"),
            "condition": ({"pctGE": c["pct_ge"], "week": c["week_ending"],
                           "state": c["state"], "commodity": c["commodity"]} if c else None),
            "sources": a.get("sources", {}), "fetchedAt": a.get("fetchedAt"),
        })
    return out


# NOTE: GDELT's `sourcecountry` is the PUBLISHER's country, not the story's
# geography — an EU-wheat story from a Chinese outlet would mislabel as "China".
# On a commodity terminal a region chip reads as the growing/market region, so
# we no longer surface sourcecountry as `region` (it's dropped → None below).
# The honest upgrade is GDELT DOC 2.0 GKG V2Locations (geo entities from the
# article body); until then the source domain already conveys the outlet.


@router.get("/news")
def news(limit: int = 30):
    """Real GDELT headlines, newest first. impact is ALWAYS null for real
    items — we do not fabricate directional tags. 'ago' is deliberately
    client-computed from seendate so a long-open tab never shows a frozen age."""
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT * FROM news_items ORDER BY COALESCE(seendate,'') DESC LIMIT ?",
            (max(1, min(limit, 100)),)).fetchall()
    return [{"h": r["title"], "src": r["domain"], "url": r["url"],
             "seendate": r["seendate"],
             "commodity": r["commodity"],
             "region": None,  # sourcecountry ≠ story geography — see note above
             "impact": None, "source": "gdelt", "mode": "live",
             "fetchedAt": r["fetched_at"]} for r in rows]


@router.get("/cot")
def cot_latest(user=Depends(require_account)):
    """Pro, or a free account's pinned root. Latest CFTC weekly positioning row
    per grain root. Roots that have not printed a recent report (small markets
    drop below the CFTC reporting threshold — oats does) surface their newest
    available week honestly.

    Free callers get the same ARRAY shape holding only their pinned root, so the
    client needs no tier branch to read it (and an empty array stays a legal
    answer — it already was, for a root with no report)."""
    pro = _effective_tier(user) == "pro"
    with db.connect() as conn:
        rows = {r["root"]: r for r in conn.execute(
            "SELECT root, report_date, mm_long, mm_short, mm_net, open_interest, fetched_at "
            "FROM cot_reports WHERE (root, report_date) IN "
            "(SELECT root, MAX(report_date) FROM cot_reports GROUP BY root)"
        ).fetchall()}
        roots = COT_MARKETS if pro else [_pinned_root(conn, user["id"])]
    return [{"root": root, "date": r["report_date"],
             "mmNet": r["mm_net"], "mmLong": r["mm_long"], "mmShort": r["mm_short"],
             "oi": r["open_interest"], "source": "cftc", "fetchedAt": r["fetched_at"]}
            for root in roots for r in [rows.get(root)] if r]


@router.get("/cot/{root}")
def cot_series(root: str, user=Depends(require_account)):
    """Pro, or a free account's pinned root. ~3y of weekly managed-money
    positioning for one grain root, oldest first — feeds the net-position-vs-
    price chart.

    The pin check runs BEFORE the unknown-root 404 so a free account cannot map
    the covered universe from below the paywall."""
    root = root.upper()
    if _effective_tier(user) != "pro":
        with db.connect() as conn:
            if root != _pinned_root(conn, user["id"]):
                raise HTTPException(403, _PIN_DETAIL)
    if root not in COT_MARKETS:
        raise HTTPException(404, f"unknown root {root}")
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT report_date, mm_long, mm_short, mm_net, open_interest, fetched_at "
            "FROM cot_reports WHERE root = ? ORDER BY report_date", (root,),
        ).fetchall()
    return {
        "root": root,
        "market": COT_MARKETS[root],
        "source": "cftc",
        "series": [{"date": r["report_date"], "mmNet": r["mm_net"], "mmLong": r["mm_long"],
                    "mmShort": r["mm_short"], "oi": r["open_interest"]} for r in rows],
        "fetchedAt": rows[-1]["fetched_at"] if rows else None,
    }


@router.get("/snd/{commodity}")
def snd(commodity: str, user=Depends(require_account)):
    """Pro, or the balance sheet BEHIND a free account's pinned root. USDA FAS
    PSD data for one commodity, keyed by market year. World attributes are plain
    ('Production'); US ones are prefixed ('US Production') — psd_data has no
    country dimension. Empty 'years' just means the psd source has not run (no
    FAS_API_KEY or first fetch pending).

    The carve-out is per-root, not per-commodity: it opens the ONE sheet the
    pinned grain's fundamentals factor reads (radar.PSD_FOR), so "your pinned
    grain in full depth" is true rather than four-fifths true. A pin with no PSD
    sheet (meal/oil/oats/rice) opens nothing — its factor is null for everyone.
    The S&D PAGE stays Pro: that is the multi-commodity analysis surface."""
    commodity = commodity.lower()
    if _effective_tier(user) != "pro":
        with db.connect() as conn:
            if commodity != radar.PSD_FOR.get(_pinned_root(conn, user["id"])):
                raise HTTPException(403, _PIN_DETAIL)
    if commodity not in PSD_COMMODITIES:
        raise HTTPException(404, f"unknown commodity {commodity}")
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT market_year, attribute, value, unit, fetched_at FROM psd_data "
            "WHERE commodity = ? ORDER BY market_year, attribute", (commodity,),
        ).fetchall()
    years = {}
    for r in rows:
        years.setdefault(r["market_year"], {})[r["attribute"]] = {
            "value": r["value"], "unit": r["unit"]}
    return {
        "commodity": commodity,
        "source": "usda-fas",
        "years": years,
        "fetchedAt": max((r["fetched_at"] for r in rows), default=None),
    }


@router.get("/curve/{root}")
def curve(root: str, user=Depends(require_account)):
    """Pro, or a free account's pinned root. Listed-month chain for one grain
    root, expiry order — the carry/inversion panel. Same delayed unofficial
    Yahoo feed as the quotes board. Pin check before the 404, as for COT."""
    root = root.upper()
    if _effective_tier(user) != "pro":
        with db.connect() as conn:
            if root != _pinned_root(conn, user["id"]):
                raise HTTPException(403, _PIN_DETAIL)
    if root not in CURVE_CYCLES:
        raise HTTPException(404, f"unknown root {root}")
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT month_symbol, month_label, last, prev_settle, fetched_at "
            "FROM curve_quotes WHERE root = ?", (root,),
        ).fetchall()
    rows = sorted(rows, key=lambda r: expiry_key(r["month_symbol"]))
    return {
        "root": root,
        "source": "yahoo",
        "mode": "delayed",
        "chain": [{"symbol": r["month_symbol"], "label": r["month_label"],
                   "last": r["last"], "prevSettle": r["prev_settle"]} for r in rows],
        "fetchedAt": rows[-1]["fetched_at"] if rows else None,
    }


@router.get("/radar/history")
def radar_history(root: str = "ZC", days: int = 90, pro=Depends(optional_pro)):
    """Daily Grain Radar posture history for one root, oldest first.

    GATING (deliberate, and consistent with the tier strategy): the BAND and
    score history are FREE — knowing that corn has been leaning bullish for
    three weeks is the hook that makes the Radar worth returning to, and it is
    the shareable artifact. The per-factor BREAKDOWN is Pro: that is the
    analytical layer Sheaf sells, so `factors` is attached only for callers
    with an effective pro tier (optional_pro → free shape for everyone else,
    including expired sessions, rather than a 401 on a free endpoint).

    Postures are computed by app/radar.py, which mirrors frontend/src/radar.js
    — see the parity contract there before changing either."""
    root = root.upper()
    if root not in radar.ROOTS:
        raise HTTPException(404, f"unknown root {root}")
    days = max(1, min(days, 365))
    since = (datetime.now(timezone.utc).date() - timedelta(days=days)).isoformat()
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT d, score, band, coverage, factors FROM radar_snapshots "
            "WHERE root = ? AND d >= ? ORDER BY d", (root, since)).fetchall()
    series = []
    for r in rows:
        item = {"d": r["d"], "score": r["score"], "band": r["band"], "coverage": r["coverage"]}
        if pro:
            item["factors"] = json.loads(r["factors"])
        series.append(item)
    return {"root": root, "source": "radar", "of": len(radar.DIM_ORDER),
            "detail": "full" if pro else "bands", "series": series}


@router.get("/radar/flips")
def radar_flips(days: int = 30):
    """Posture CHANGES across the grain complex, newest first — the retention
    hook, and FREE by design: it is the piece a trader forwards to a colleague,
    so putting it behind the paywall would gate the thing that markets the
    product. (Pro sells the factor detail behind each flip, via radar/history.)

    A flip is only emitted when the two adjacent snapshots scored the SAME
    NUMBER of factors. A band change that coincides with a coverage change is
    a data event — a feed arriving or dropping out moved the average, not the
    market — and reporting it as a market signal would be exactly the kind of
    fabricated claim the rest of the product refuses to make. Notably this
    also keeps the backfill's coverage eras (2 factors → 3 → 4 → 5 as sources
    came online) from printing a wave of false flips on day one."""
    days = max(1, min(days, 90))
    since = (datetime.now(timezone.utc).date() - timedelta(days=days)).isoformat()
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT root, d, score, band, coverage FROM radar_snapshots "
            "WHERE d >= ? ORDER BY root, d", (since,)).fetchall()
    flips = []
    prev = {}
    for r in rows:
        p = prev.get(r["root"])
        if p and p["band"] != r["band"] and p["coverage"] == r["coverage"]:
            flips.append({"date": r["d"], "root": r["root"], "from_band": p["band"],
                          "to_band": r["band"], "score": r["score"],
                          "from_score": p["score"], "coverage": r["coverage"]})
        prev[r["root"]] = r
    flips.sort(key=lambda f: (f["date"], f["root"]), reverse=True)
    return {"source": "radar", "days": days, "flips": flips}


@router.get("/meta")
def meta():
    return {
        "version": "0.1.0",
        "mode": config.FEED_MODE,
        "liveSymbols": LIVE_SYMBOLS,
        "simSymbols": [s for s in YAHOO if not YAHOO[s]],
        "regions": [r["name"] for r in REGIONS],
        "nassConfigured": bool(config.NASS_API_KEY),
        # Whether this deployment can take a payment (F4). The upgrade page
        # offers checkout only when true; false ⇒ trial-only, which is the
        # honest state of any build without Stripe keys. Deliberately a plain
        # boolean — no key material, no price ids.
        "billingConfigured": config.STRIPE_CONFIGURED,
    }
