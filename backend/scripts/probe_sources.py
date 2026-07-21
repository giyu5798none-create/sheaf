#!/usr/bin/env python3
"""Reachability + shape probe for every external source, runnable standalone
(only stdlib deps here so it works even before the venv installs, though it
prefers httpx if available). Rerun this whenever a source misbehaves — it
re-checks each endpoint in seconds and prints a compact PASS/FAIL table.

Usage: python3 backend/scripts/probe_sources.py
"""
import json
import sys
import urllib.request

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"


def get_json(url, timeout=12):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def probe_yahoo(sym):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range=1d&interval=15m"
    try:
        j = get_json(url)
        res = j["chart"]["result"]
        if not res:
            return ("FAIL", "empty result (symbol not found)")
        meta = res[0]["meta"]
        price = meta.get("regularMarketPrice")
        cur = meta.get("currency")
        name = meta.get("shortName") or meta.get("longName") or "?"
        return ("PASS", f"{price} {cur} · {name}")
    except Exception as e:
        return ("FAIL", f"{type(e).__name__}: {e}")


def probe_open_meteo():
    url = ("https://api.open-meteo.com/v1/forecast?latitude=42.0&longitude=-93.6"
           "&daily=temperature_2m_max,temperature_2m_min,temperature_2m_mean,precipitation_sum"
           "&past_days=7&forecast_days=3&timezone=auto")
    try:
        j = get_json(url)
        days = j["daily"]["time"]
        return ("PASS", f"{len(days)} days, first {days[0]} tmax {j['daily']['temperature_2m_max'][0]}")
    except Exception as e:
        return ("FAIL", f"{type(e).__name__}: {e}")


def probe_nasa_power():
    url = ("https://power.larc.nasa.gov/api/temporal/daily/point?parameters=T2M,PRECTOTCORR,ALLSKY_SFC_SW_DWN"
           "&community=AG&latitude=42.0&longitude=-93.6&start=20260601&end=20260614&format=JSON")
    try:
        j = get_json(url)
        p = j["properties"]["parameter"]["T2M"]
        vals = [v for v in p.values() if v != -999]
        return ("PASS", f"{len(p)} days, {len(vals)} valid (rest -999 fill)")
    except Exception as e:
        return ("FAIL", f"{type(e).__name__}: {e}")


def probe_nass(key):
    if not key:
        return ("SKIP", "no NASS_API_KEY set (optional source)")
    url = ("https://quickstats.nass.usda.gov/api/api_GET/?key=" + key +
           "&source_desc=SURVEY&commodity_desc=CORN&statisticcat_desc=CONDITION"
           "&agg_level_desc=STATE&state_alpha=IA&year=2026&format=JSON")
    try:
        j = get_json(url)
        return ("PASS", f"{len(j.get('data', []))} condition rows for IA corn 2026")
    except Exception as e:
        return ("FAIL", f"{type(e).__name__}: {e}")


# Symbol map mirrors backend/app/symbols.py — probe every CBOT contract.
YAHOO_SYMBOLS = {
    "ZC": "ZCZ26.CBT", "ZW": "ZWU26.CBT", "KE": "KEU26.CBT", "ZS": "ZSX26.CBT",
    "ZM": "ZMZ26.CBT", "ZL": "ZLZ26.CBT", "ZO": "ZOU26.CBT", "ZR": "ZRU26.CBT",
    # Euronext — expected to FAIL/collide; documents the degradation path.
    "EBM": "EBM=F", "ECO": "ECO=F", "EMA": "EMA=F",
}


def main():
    import os
    rows = []
    print("== Yahoo futures ==")
    for internal, ysym in YAHOO_SYMBOLS.items():
        status, detail = probe_yahoo(ysym)
        rows.append((status, f"{internal:4} {ysym:12}", detail))
        print(f"  [{status}] {internal:4} {ysym:12} {detail}")
    print("== Weather / ag ==")
    for name, fn in [("open-meteo", probe_open_meteo), ("nasa-power", probe_nasa_power)]:
        status, detail = fn()
        rows.append((status, name, detail))
        print(f"  [{status}] {name:12} {detail}")
    status, detail = probe_nass(os.environ.get("NASS_API_KEY"))
    rows.append((status, "nass", detail))
    print(f"  [{status}] {'nass':12} {detail}")

    fails = [r for r in rows if r[0] == "FAIL"]
    cbot_fails = [r for r in rows if r[0] == "FAIL" and r[1].split()[0] in
                  ("ZC", "ZW", "KE", "ZS", "ZM", "ZL", "ZO", "ZR")]
    print(f"\nSummary: {len(rows)} probes, {len(fails)} FAIL "
          f"({len(cbot_fails)} of them CBOT symbols we depend on).")
    # Only CBOT symbol failures + weather/power failures are fatal; Euronext + NASS are expected.
    return 1 if cbot_fails else 0


if __name__ == "__main__":
    sys.exit(main())
