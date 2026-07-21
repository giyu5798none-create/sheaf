"""Open-Meteo connector — real daily weather per growing region, no API key.
Pulls 31 past days (obs) + 7 forecast days into weather_daily. Primary weather
source; NASA POWER supplies the longer agro-climate history + climatology base.
"""
from datetime import datetime, timezone

import httpx

from ... import db
from ...regions import REGIONS

_URL = "https://api.open-meteo.com/v1/forecast"


def fetch(conn):
    ok, errs, total = 0, [], 0
    fetched = db.now_iso()
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with httpx.Client(timeout=15.0) as client:
        for reg in REGIONS:
            try:
                r = client.get(_URL, params={
                    "latitude": reg["lat"], "longitude": reg["lon"],
                    "daily": "temperature_2m_max,temperature_2m_min,temperature_2m_mean,precipitation_sum",
                    "past_days": 31, "forecast_days": 7, "timezone": "auto",
                })
                r.raise_for_status()
                daily = r.json()["daily"]
                times = daily["time"]
                for i, d in enumerate(times):
                    db.upsert(conn, "weather_daily", {
                        "region_id": reg["id"], "d": d,
                        "kind": "obs" if d <= today else "fcst",
                        "tmax": daily["temperature_2m_max"][i],
                        "tmin": daily["temperature_2m_min"][i],
                        "tmean": daily["temperature_2m_mean"][i],
                        "precip_mm": daily["precipitation_sum"][i],
                        "source": "open-meteo", "fetched_at": fetched,
                    }, ["region_id", "d", "kind"])
                    total += 1
                ok += 1
            except Exception as e:  # noqa: BLE001 — isolate per region
                errs.append(f"{reg['id']}:{type(e).__name__}")
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(REGIONS)} regions, {total} day-rows" + (f"; failed {', '.join(errs)}" if errs else "")
    return (status, detail, total)
