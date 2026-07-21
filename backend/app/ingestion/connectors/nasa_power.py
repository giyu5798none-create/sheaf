"""NASA POWER connector — agro-climate daily series + monthly climatology
normals (the anomaly baseline), no API key. community=AG. POWER lags a few
days and fills gaps with -999, which we drop.
"""
import calendar
from datetime import datetime, timedelta, timezone

import httpx

from ... import db
from ...regions import REGIONS

_DAILY = "https://power.larc.nasa.gov/api/temporal/daily/point"
_CLIMO = "https://power.larc.nasa.gov/api/temporal/climatology/point"
_PARAMS = "T2M,PRECTOTCORR,ALLSKY_SFC_SW_DWN"
_FILL = -999
_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]


def _valid(v):
    return v if v not in (None, _FILL) else None


def fetch_daily(conn):
    """Trailing ~14 days of daily agro-climate per region → agro_climate."""
    ok, errs, total = 0, [], 0
    fetched = db.now_iso()
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=14)
    with httpx.Client(timeout=20.0) as client:
        for reg in REGIONS:
            try:
                r = client.get(_DAILY, params={
                    "parameters": _PARAMS, "community": "AG",
                    "latitude": reg["lat"], "longitude": reg["lon"],
                    "start": start.strftime("%Y%m%d"), "end": end.strftime("%Y%m%d"),
                    "format": "JSON",
                })
                r.raise_for_status()
                p = r.json()["properties"]["parameter"]
                t2m, prec, sol = p.get("T2M", {}), p.get("PRECTOTCORR", {}), p.get("ALLSKY_SFC_SW_DWN", {})
                for daykey in t2m:
                    d = f"{daykey[:4]}-{daykey[4:6]}-{daykey[6:]}"
                    tv, pv = _valid(t2m.get(daykey)), _valid(prec.get(daykey))
                    if tv is None and pv is None:
                        continue
                    db.upsert(conn, "agro_climate", {
                        "region_id": reg["id"], "d": d,
                        "t2m": tv, "precip_mm": pv, "solar_mj": _valid(sol.get(daykey)),
                        "source": "nasa-power", "fetched_at": fetched,
                    }, ["region_id", "d"])
                    total += 1
                ok += 1
            except Exception as e:  # noqa: BLE001
                errs.append(f"{reg['id']}:{type(e).__name__}")
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(REGIONS)} regions, {total} day-rows" + (f"; failed {', '.join(errs)}" if errs else "")
    return (status, detail, total)


def fetch_climatology(conn):
    """Monthly normals per region → climatology (anomaly baseline). PRECTOTCORR
    climatology is mm/day averaged for the month; convert to a monthly total
    using a nominal 30.4-day month so precip anomalies compare like-for-like
    with a ~30-day observed window."""
    ok, errs, total = 0, [], 0
    fetched = db.now_iso()
    with httpx.Client(timeout=20.0) as client:
        for reg in REGIONS:
            try:
                r = client.get(_CLIMO, params={
                    "parameters": "T2M,PRECTOTCORR", "community": "AG",
                    "latitude": reg["lat"], "longitude": reg["lon"], "format": "JSON",
                })
                r.raise_for_status()
                p = r.json()["properties"]["parameter"]
                t2m, prec = p.get("T2M", {}), p.get("PRECTOTCORR", {})
                for mi, mon in enumerate(_MONTHS, start=1):
                    tnorm = _valid(t2m.get(mon))
                    pday = _valid(prec.get(mon))
                    # mm/day → monthly total using that month's day count
                    days = calendar.monthrange(2025, mi)[1]
                    pnorm = round(pday * days, 2) if pday is not None else None
                    db.upsert(conn, "climatology", {
                        "region_id": reg["id"], "month": mi,
                        "t2m_norm": tnorm, "precip_mm_norm": pnorm,
                        "source": "nasa-power", "fetched_at": fetched,
                    }, ["region_id", "month"])
                    total += 1
                ok += 1
            except Exception as e:  # noqa: BLE001
                errs.append(f"{reg['id']}:{type(e).__name__}")
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(REGIONS)} regions climatology" + (f"; failed {', '.join(errs)}" if errs else "")
    return (status, detail, total)
