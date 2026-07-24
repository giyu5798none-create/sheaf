"""CFTC Commitments of Traders connector — official weekly positioning data,
no API key. Socrata dataset 72hh-3qpy on publicreporting.cftc.gov is the
*Disaggregated Futures Only* report (verified 2026-07-19: corn open_interest_all
~1.7M = futures-only magnitude; the futures+options combined set is kh3c-gbw2).

One request per cycle: a single SoQL query with an in(...) filter over the 8
grain market names pulls ~156 weeks x 8 markets (~1.2k rows). Report cadence:
Tuesday as-of data, published Friday ~15:30 ET — scheduled Friday evening.

Data quirks coded for:
- Socrata returns every value as a string ("294328") → defensive int parse.
- Small markets fall out of weeks where they miss the CFTC reporting threshold
  (oats has no report since 2026-06-02, observed live). A root with zero rows
  in the window marks the run 'partial', not 'error' — honest, not fatal.
- No app token: fine at one modest request/week; real User-Agent sent.
"""
from datetime import datetime, timedelta, timezone

import httpx

from ... import db

_URL = "https://publicreporting.cftc.gov/resource/72hh-3qpy.json"
_HEADERS = {"User-Agent": "Grainflow/0.1 (demo grain dashboard)", "Accept": "application/json"}
_WEEKS = 156  # ~3y of weekly reports for the positioning charts

# Internal grain roots -> exact market_and_exchange_names values in the dataset
# (all 8 verified verbatim against the 2026-07-14 report, probe 2026-07-19).
MARKETS = {
    "ZC": "CORN - CHICAGO BOARD OF TRADE",           # code 002602
    "ZW": "WHEAT-SRW - CHICAGO BOARD OF TRADE",      # code 001602
    "KE": "WHEAT-HRW - CHICAGO BOARD OF TRADE",      # code 001612
    "ZS": "SOYBEANS - CHICAGO BOARD OF TRADE",       # code 005602
    "ZM": "SOYBEAN MEAL - CHICAGO BOARD OF TRADE",   # code 026603
    "ZL": "SOYBEAN OIL - CHICAGO BOARD OF TRADE",    # code 007601
    "ZO": "OATS - CHICAGO BOARD OF TRADE",           # code 004603
    "ZR": "ROUGH RICE - CHICAGO BOARD OF TRADE",     # code 039601
}
_ROOT_BY_NAME = {name: root for root, name in MARKETS.items()}


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return None


def fetch(conn):
    """Pull ~3y of weekly managed-money positioning for the 8 grain markets in
    ONE request; upsert into cot_reports, prune beyond the window.
    Returns (status, detail, rows) for ingestion.base.run()."""
    since = datetime.now(timezone.utc) - timedelta(weeks=_WEEKS)
    since_ts = since.strftime("%Y-%m-%dT00:00:00.000")
    # SoQL string literals escape ' by doubling; today's MARKETS names carry
    # none, but quoting-by-construction beats trusting the constant (C7).
    names = ",".join("'" + n.replace("'", "''") + "'" for n in MARKETS.values())
    with httpx.Client(timeout=30.0) as client:
        r = client.get(_URL, params={
            "$select": ("market_and_exchange_names,report_date_as_yyyy_mm_dd,"
                        "m_money_positions_long_all,m_money_positions_short_all,"
                        "open_interest_all"),
            "$where": (f"report_date_as_yyyy_mm_dd > '{since_ts}' "
                       f"AND market_and_exchange_names in({names})"),
            "$order": "report_date_as_yyyy_mm_dd",
            "$limit": 2000,  # 156 weeks x 8 markets ~ 1.25k rows + margin
        }, headers=_HEADERS)
        if r.status_code != 200:  # Socrata 400s carry a JSON message — surface it
            return ("error", f"HTTP {r.status_code} from CFTC: {r.text[:120]!r}", 0)
        try:
            rows = r.json()
        except ValueError:
            return ("error", f"non-JSON response: {r.text[:120]!r}", 0)

    fetched = db.now_iso()
    total, roots_seen = 0, set()
    for row in rows:
        root = _ROOT_BY_NAME.get(row.get("market_and_exchange_names"))
        report_date = (row.get("report_date_as_yyyy_mm_dd") or "")[:10]
        if not root or len(report_date) != 10:
            continue
        mm_long = _int(row.get("m_money_positions_long_all"))
        mm_short = _int(row.get("m_money_positions_short_all"))
        db.upsert(conn, "cot_reports", {
            "root": root,
            "report_date": report_date,
            "mm_long": mm_long,
            "mm_short": mm_short,
            "mm_net": (mm_long - mm_short) if mm_long is not None and mm_short is not None else None,
            "open_interest": _int(row.get("open_interest_all")),
            "fetched_at": fetched,
        }, ["root", "report_date"])
        roots_seen.add(root)
        total += 1

    # Retention: keep the table at the same ~3y window the charts use.
    conn.execute("DELETE FROM cot_reports WHERE report_date < ?",
                 (since.strftime("%Y-%m-%d"),))

    missing = [r for r in MARKETS if r not in roots_seen]
    if not total:
        return ("error", "0 rows from CFTC (all markets empty)", 0)
    status = "ok" if not missing else "partial"
    detail = f"{len(roots_seen)}/{len(MARKETS)} markets, {total} weekly rows"
    if missing:
        detail += f"; no rows for {', '.join(missing)}"
    return (status, detail, total)
