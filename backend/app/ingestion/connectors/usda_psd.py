"""USDA FAS PSD connector — official supply & demand balance sheets (the data
behind WASDE's world numbers). Optional like NASS: with no FAS_API_KEY the
connector logs 'skipped' and the UI omits the S&D explorer data. Free key
signup: https://apps.fas.usda.gov/opendataweb/home (served via the api.data.gov
umbrella at api.fas.usda.gov — keyless probe 2026-07-19 returned 403
API_KEY_MISSING, confirming the endpoint + auth model).

Per monthly cycle: 3 lookup requests (attributes / units / countries) + 3
commodities x 3 market years x 2 scopes (world + US) = 21 small requests.
World rows store attribute names verbatim ("Production"); US rows are prefixed
("US Production") because psd_data's PK has no country column — one
/api/snd/{commodity} payload then carries both scopes. Old market years are
deliberately NOT pruned: the table accretes final-year history for the
stocks-to-use trend.

Field names arrive camelCase (attributeId, unitDescription, ...) but are read
case-insensitively — a payload-casing drift should degrade to a clean error,
not silently zero rows.
"""
import time
from datetime import datetime, timezone

import httpx

from ... import config, db

_BASE = "https://api.fas.usda.gov/api/psd"
_UA = {"User-Agent": "Grainflow/0.1 (demo grain dashboard)", "Accept": "application/json"}

# Our simple names -> PSD commodity codes (standard FAS codes; hardcoded — the
# lookup endpoints require the same key, so nothing keyless to discover them from).
COMMODITIES = {
    "wheat": "0410000",
    "corn": "0440000",
    "soybeans": "2222000",  # "Oilseed, Soybean"
}
# Balance-sheet attributes we keep, matched by name against /commodityAttributes.
_ATTRIBUTES = ["Production", "Imports", "Exports", "Domestic Consumption", "Ending Stocks"]


def _g(d, name):
    """Case-insensitive field access on one FAS record."""
    for k, v in d.items():
        if k.lower() == name.lower():
            return v
    return None


def _get(client, path):
    r = client.get(_BASE + path)
    r.raise_for_status()
    return r.json()


def _market_years(today):
    """Last 3 published market years, labeled '2026/27' style. The new MY
    appears with the May WASDE, so before May the newest is last year's."""
    base = today.year if today.month >= 5 else today.year - 1
    return [base - 2, base - 1, base]


def _my_label(y):
    return f"{y}/{(y + 1) % 100:02d}"


def fetch(conn):
    """Pull world + US balance-sheet cells for wheat/corn/soybeans over the
    last 3 market years. Returns (status, detail, rows) for ingestion.base.run()."""
    if not config.FAS_API_KEY:
        return ("skipped", "FAS_API_KEY not set (optional source)", 0)
    # api.data.gov umbrella standard is X-Api-Key; the FAS portal docs say
    # API_KEY. Send both (same value) so either proxy generation accepts it.
    headers = dict(_UA, **{"X-Api-Key": config.FAS_API_KEY, "API_KEY": config.FAS_API_KEY})
    years = _market_years(datetime.now(timezone.utc))
    fetched = db.now_iso()
    ok, errs, total = 0, [], 0
    with httpx.Client(timeout=25.0, headers=headers) as client:
        # Lookups first — a bad/revoked key fails here (403) with one clean error
        # instead of 18 identical data-call failures.
        try:
            attrs = {}
            for a in _get(client, "/commodityAttributes"):
                name = (_g(a, "attributeName") or "").strip()
                attrs[name.lower()] = _g(a, "attributeId")
            units = {}
            for u in _get(client, "/unitsOfMeasure"):
                units[_g(u, "unitId")] = (_g(u, "unitDescription") or "").strip().strip("()").strip()
            us_code = "US"  # PSD's United States code; lookup below confirms it
            for c in _get(client, "/countries"):
                cname = (_g(c, "countryName") or "").strip().lower()
                if cname == "united states":
                    us_code = _g(c, "countryCode") or us_code
                    break
        except Exception as e:  # noqa: BLE001 — incl. httpx 403 on a bad key
            return ("error", f"FAS lookup failed: {type(e).__name__}: {e}", 0)

        wanted = {}  # attributeId -> canonical attribute name
        for name in _ATTRIBUTES:
            aid = attrs.get(name.lower())
            if aid is not None:
                wanted[aid] = name
        unmatched = [n for n in _ATTRIBUTES if n.lower() not in attrs]

        for cname, code in COMMODITIES.items():
            for y in years:
                for prefix, path in (
                    ("", f"/commodity/{code}/world/year/{y}"),
                    ("US ", f"/commodity/{code}/country/{us_code}/year/{y}"),
                ):
                    try:
                        for row in _get(client, path) or []:
                            attr = wanted.get(_g(row, "attributeId"))
                            if attr is None:
                                continue
                            try:
                                value = float(_g(row, "value"))
                            except (TypeError, ValueError):
                                value = None
                            db.upsert(conn, "psd_data", {
                                "commodity": cname,
                                "market_year": _my_label(y),
                                "attribute": prefix + attr,
                                "value": value,
                                "unit": units.get(_g(row, "unitId")),
                                "fetched_at": fetched,
                            }, ["commodity", "market_year", "attribute"])
                            total += 1
                        ok += 1
                    except Exception as e:  # noqa: BLE001 — isolate per commodity-year
                        errs.append(f"{cname}-{y}{'-us' if prefix else ''}:{type(e).__name__}")
                    time.sleep(0.15)  # be gentle: 18 small calls, once a month

    expected = len(COMMODITIES) * len(years) * 2
    if not total:
        detail = f"0 rows from {ok}/{expected} calls"
        if unmatched:
            detail += f"; unmatched attributes: {', '.join(unmatched)}"
        if errs:
            detail += f"; failed {', '.join(errs)}"
        return ("error", detail, 0)
    status = "ok" if not errs else "partial"
    detail = f"{ok}/{expected} commodity-year calls, {total} cells"
    if unmatched:
        detail += f"; unmatched attributes: {', '.join(unmatched)}"
    if errs:
        detail += f"; failed {', '.join(errs)}"
    return (status, detail, total)
