"""Per-region temp/precip anomalies from real data:
  tempAnom   = mean(observed tmean, last 7 obs days) − POWER monthly t2m normal
  precipAnom = (sum(observed precip, last 30 obs days) / monthly precip normal − 1) × 100

Baselines come from NASA POWER climatology (~20-yr base), so UI copy says
"vs normals", not "vs 30-yr". Returns {} entries gracefully when a region lacks
observations or a climatology baseline.
"""
from ..regions import REGIONS


def region_anomalies(conn):
    out = {}
    for reg in REGIONS:
        rid = reg["id"]
        obs = conn.execute(
            "SELECT d, tmean, precip_mm, fetched_at FROM weather_daily "
            "WHERE region_id=? AND kind='obs' ORDER BY d DESC LIMIT 30",
            (rid,),
        ).fetchall()
        if not obs:
            continue
        latest_month = int(obs[0]["d"][5:7])
        norm = conn.execute(
            "SELECT t2m_norm, precip_mm_norm FROM climatology WHERE region_id=? AND month=?",
            (rid, latest_month),
        ).fetchone()

        temp_anom = None
        temps = [r["tmean"] for r in obs[:7] if r["tmean"] is not None]
        if temps and norm and norm["t2m_norm"] is not None:
            temp_anom = round(sum(temps) / len(temps) - norm["t2m_norm"], 1)

        precip_anom = None
        precs = [r["precip_mm"] for r in obs if r["precip_mm"] is not None]
        if precs and norm and norm["precip_mm_norm"]:
            precip_anom = round((sum(precs) / norm["precip_mm_norm"] - 1) * 100)

        out[rid] = {
            "tempAnom": temp_anom,
            "precipAnom": precip_anom,
            "fetchedAt": obs[0]["fetched_at"],
            "sources": {"weather": "open-meteo", "baseline": "nasa-power"},
        }
    return out
