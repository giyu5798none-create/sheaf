#!/usr/bin/env python3
"""Print the pre-launch funnel from first-party telemetry (F5).

Signups -> activation -> paywall views -> trials -> D7 return, for a date
range. This is deliberately a CLI and not a dashboard: at pre-launch volumes
the numbers fit on a screen, and a report you read on purpose beats a chart
you stop seeing. Stdlib only.

Run: <venv>/bin/python -m scripts.metrics_report [--from YYYY-MM-DD] [--to YYYY-MM-DD]
     (from backend/; defaults to the last 28 days, end date inclusive)
"""
import argparse
import json
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import db  # noqa: E402

ACTIVATION_HOURS = 72     # window for "did they come back and use it"
REVISIT_GAP_HOURS = 6     # a later event this far past signup counts as a return visit
D7_WINDOW_DAYS = 7        # return window opens at +7d and runs a week


def _iso(dt):
    return dt.isoformat(timespec="seconds")


def _shift(iso, **kw):
    """ISO timestamp + timedelta, same format. Timestamps in this DB are ISO
    UTC seconds and are compared lexicographically everywhere."""
    return _iso(datetime.fromisoformat(iso) + timedelta(**kw))


def _day_bounds(dfrom, dto):
    start = datetime.strptime(dfrom, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    end = datetime.strptime(dto, "%Y-%m-%d").replace(tzinfo=timezone.utc) + timedelta(days=1)
    return _iso(start), _iso(end)   # half-open [start, end): the end DAY is included


def compute(conn, start, end, now=None):
    """The whole funnel as a plain dict. Split out from printing so tests can
    assert the arithmetic (see tests/test_telemetry_report.py)."""
    now = now or _iso(datetime.now(timezone.utc))

    signups = conn.execute(
        "SELECT id, created_at FROM users WHERE created_at >= ? AND created_at < ? "
        "ORDER BY created_at", (start, end)).fetchall()
    ids = [r["id"] for r in signups]
    born = {r["id"]: r["created_at"] for r in signups}

    # One pass over those users' events; bucket in Python rather than writing
    # per-user SQL (and no JSON1 dependency for props).
    by_user = {}
    for chunk in [ids[i:i + 500] for i in range(0, len(ids), 500)]:
        marks = ",".join("?" * len(chunk))
        for row in conn.execute(
                f"SELECT user_id, name, ts FROM events WHERE user_id IN ({marks})",
                chunk):
            by_user.setdefault(row["user_id"], []).append((row["name"], row["ts"]))

    activated = 0
    for uid in ids:
        evs = by_user.get(uid, [])
        deadline = _shift(born[uid], hours=ACTIVATION_HOURS)
        revisit_at = _shift(born[uid], hours=REVISIT_GAP_HOURS)
        starred = any(n == "star_add" and born[uid] <= t < deadline for n, t in evs)
        returned = any(revisit_at <= t < deadline for _, t in evs)
        if starred and returned:
            activated += 1

    paywall = Counter()
    for row in conn.execute(
            "SELECT props FROM events WHERE name = 'paywall_view' AND ts >= ? AND ts < ?",
            (start, end)):
        try:
            props = json.loads(row["props"])
        except ValueError:
            props = {}
        paywall[(props.get("feature") or "generic", props.get("surface") or "?")] += 1

    trials = conn.execute(
        "SELECT COUNT(*) FROM users WHERE trial_started_at >= ? AND trial_started_at < ?",
        (start, end)).fetchone()[0]
    trial_events = conn.execute(
        "SELECT COUNT(*) FROM events WHERE name = 'trial_start' AND ts >= ? AND ts < ?",
        (start, end)).fetchone()[0]

    # D7: only accounts whose return window has actually opened are eligible.
    eligible = [u for u in ids if born[u] <= _shift(now, days=-D7_WINDOW_DAYS)]
    returned7 = 0
    for uid in eligible:
        lo = _shift(born[uid], days=D7_WINDOW_DAYS)
        hi = _shift(born[uid], days=D7_WINDOW_DAYS * 2)
        if any(lo <= t < hi for _, t in by_user.get(uid, [])):
            returned7 += 1
    partial = sum(1 for u in eligible if born[u] > _shift(now, days=-D7_WINDOW_DAYS * 2))

    return {
        "start": start, "end": end,
        "signups": len(signups), "activated": activated,
        "paywall": paywall, "trials": trials, "trial_events": trial_events,
        "d7_eligible": len(eligible), "d7_returned": returned7, "d7_partial": partial,
        "events_total": conn.execute(
            "SELECT COUNT(*) FROM events WHERE ts >= ? AND ts < ?", (start, end)
        ).fetchone()[0],
    }


def _pct(n, d):
    return f"{(100.0 * n / d):.0f}%" if d else "—"


W_LABEL = 44
W_VALUE = 18


def _row(label, value):
    return "{:<{w}}{:>{v}}".format(label, str(value), w=W_LABEL, v=W_VALUE)


def _fmt(rep):
    w, v = W_LABEL, W_VALUE
    out = [
        f"Sheaf funnel  {rep['start'][:10]} → {rep['end'][:10]} (end exclusive)",
        "=" * (w + v),
        _row("Events recorded", rep["events_total"]),
        _row("Signups", rep["signups"]),
        _row("Activated (star + revisit ≤72h)",
             "{}  {}".format(rep["activated"], _pct(rep["activated"], rep["signups"]))),
        "",
        "Paywall views by feature",
    ]
    if rep["paywall"]:
        for (feature, surface), n in sorted(rep["paywall"].items(), key=lambda kv: -kv[1]):
            out.append(_row(f"  {feature} ({surface})", n))
    else:
        out.append(_row("  (none)", "—"))
    out += [
        "",
        _row("Trials started",
             "{}  (events: {})".format(rep["trials"], rep["trial_events"])),
        _row("D7 return",
             "{}/{}  {}".format(rep["d7_returned"], rep["d7_eligible"],
                                _pct(rep["d7_returned"], rep["d7_eligible"]))),
    ]
    if rep["d7_partial"]:
        out.append(f"  ({rep['d7_partial']} of those still inside their return window — understated)")
    out.append("")
    out.append("Trials come from users.trial_started_at; the events count beside it is")
    out.append("telemetry's own view — a gap means events were blocked or predate F5.")
    return "\n".join(out)


def main(argv=None):
    today = datetime.now(timezone.utc).date()
    p = argparse.ArgumentParser(description="Print the Sheaf activation/conversion funnel.")
    p.add_argument("--from", dest="dfrom", default=str(today - timedelta(days=28)),
                   help="start date YYYY-MM-DD (default: 28 days ago)")
    p.add_argument("--to", dest="dto", default=str(today),
                   help="end date YYYY-MM-DD, inclusive (default: today)")
    args = p.parse_args(argv)
    start, end = _day_bounds(args.dfrom, args.dto)
    with db.connect() as conn:
        print(_fmt(compute(conn, start, end)))


if __name__ == "__main__":
    main()
