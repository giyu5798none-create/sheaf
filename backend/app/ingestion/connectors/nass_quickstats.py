"""USDA NASS QuickStats connector — weekly crop CONDITION (% good + excellent)
for the 3 US regions that map to a NASS state+commodity. Optional: with no
NASS_API_KEY the connector logs 'skipped' and the UI simply omits the condition
line. Revision-prone → upsert by (region, week, commodity).
"""
from datetime import datetime, timezone

import httpx

from ... import config, db
from ...regions import REGIONS

_URL = "https://quickstats.nass.usda.gov/api/api_GET/"


def fetch(conn):
    if not config.NASS_API_KEY:
        return ("skipped", "no NASS_API_KEY (optional source)", 0)
    us_regions = [r for r in REGIONS if r.get("nass")]
    ok, errs, total, nodata = 0, [], 0, 0
    fetched = db.now_iso()
    year = datetime.now(timezone.utc).year
    with httpx.Client(timeout=20.0) as client:
        for reg in us_regions:
            n = reg["nass"]
            try:
                r = client.get(_URL, params={
                    "key": config.NASS_API_KEY, "source_desc": "SURVEY",
                    "commodity_desc": n["commodity"], "statisticcat_desc": "CONDITION",
                    "agg_level_desc": "STATE", "state_alpha": n["state"],
                    "year": year, "format": "JSON",
                })
                # NASS returns 400 for a zero-record query — e.g. winter wheat
                # after harvest, when its CONDITION survey pauses. That's a real
                # seasonal gap, not a failure: skip the region cleanly.
                if r.status_code == 400:
                    nodata += 1
                    continue
                r.raise_for_status()
                data = r.json().get("data", [])
                # Sum PCT GOOD + PCT EXCELLENT for the most recent week_ending.
                by_week = {}
                for row in data:
                    sd = row.get("short_desc", "")
                    if "PCT GOOD" in sd or "PCT EXCELLENT" in sd:
                        wk = row.get("week_ending")
                        try:
                            by_week.setdefault(wk, 0)
                            by_week[wk] += int(row.get("Value", "0").replace(",", ""))
                        except (ValueError, AttributeError):
                            continue
                if by_week:
                    wk = max(by_week)
                    db.upsert(conn, "crop_condition", {
                        "region_id": reg["id"], "week_ending": wk,
                        "commodity": n["commodity"], "state": n["state"],
                        "pct_ge": by_week[wk], "source": "nass", "fetched_at": fetched,
                    }, ["region_id", "week_ending", "commodity"])
                    total += 1
                ok += 1
            except Exception as e:  # noqa: BLE001
                errs.append(f"{reg['id']}:{type(e).__name__}")
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(us_regions)} US regions, {total} condition rows"
    if nodata:
        detail += f"; {nodata} out-of-season (no data)"
    if errs:
        detail += f"; failed {', '.join(errs)}"
    return (status, detail, total)
