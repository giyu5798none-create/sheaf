"""Grain futures-curve connector — the next listed contract months per grain
root, via the same keyless Yahoo chart API the quotes use (DELAYED ·
UNOFFICIAL, same labeling). Feeds curve_quotes for the carry/inversion panel.

Month cycles are encoded as data (CME listing cycles, verified against the
exchange's product pages); build_chain() computes which months are currently
listed from today's date. Grain contracts stop trading around the business day
before the 15th of the delivery month, so the current month is dropped from
the 14th on (approximate by design: a just-expired month that slips through
simply fails its fetch and degrades only itself).

Load per cycle: 8 roots x 5 months = 40 requests, one per contract (range=5d
daily bars carries last + prev settle in a single call), 0.2s apart. The
scheduler only runs this while CBOT is open (or when the table is empty).
"""
import re
import time
from datetime import datetime, timezone

import httpx

from ... import db
from ...symbols import QUOTE_META, snap
from .yahoo_futures import _chart, _month_label

# CME listing cycles per root (month codes in calendar order).
CYCLES = {
    "ZC": "HKNUZ",     # corn: Mar May Jul Sep Dec
    "ZW": "HKNUZ",     # Chicago SRW wheat
    "KE": "HKNUZ",     # KC HRW wheat
    "ZO": "HKNUZ",     # oats
    "ZS": "FHKNQUX",   # soybeans: Jan Mar May Jul Aug Sep Nov
    "ZM": "FHKNQUVZ",  # soybean meal: Jan Mar May Jul Aug Sep Oct Dec
    "ZL": "FHKNQUVZ",  # soybean oil
    "ZR": "FHKNUX",    # rough rice: Jan Mar May Jul Sep Nov
}
GRAIN_ROOTS = list(CYCLES)

_MONTH_NUM = {"F": 1, "G": 2, "H": 3, "J": 4, "K": 5, "M": 6,
              "N": 7, "Q": 8, "U": 9, "V": 10, "X": 11, "Z": 12}
_CODE_BY_NUM = {n: c for c, n in _MONTH_NUM.items()}
_N_MONTHS = 5    # curve depth per root
_ROLL_DAY = 14   # drop the delivery month from ~the day before the 15th
# Same symbol shape yahoo_futures._month_label parses: ZCZ26.CBT
_SYM_RE = re.compile(r"^[A-Z]{2,3}([FGHJKMNQUVXZ])(\d{2})\.")


def build_chain(root, today=None):
    """Next _N_MONTHS listed Yahoo month symbols for a root, expiry order."""
    cycle = CYCLES[root]
    t = today or datetime.now(timezone.utc).date()
    y, m = t.year, t.month
    if t.day >= _ROLL_DAY:  # delivery month is expiring/expired — start next month
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    out = []
    while len(out) < _N_MONTHS:
        code = _CODE_BY_NUM[m]
        if code in cycle:
            out.append(f"{root}{code}{y % 100:02d}.CBT")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def expiry_key(month_symbol):
    """(year, month) sort key for a month symbol — lexical order lies
    ('ZCH27' < 'ZCU26'); routes use this to order the chain by expiry."""
    m = _SYM_RE.match(month_symbol)
    if not m:
        return (9999, 13)
    return (2000 + int(m.group(2)), _MONTH_NUM[m.group(1)])


def fetch(conn):
    """Refresh curve_quotes for every grain root; prune months that rolled off.
    Returns (status, detail, rows) for ingestion.base.run()."""
    ok, errs, unlisted = 0, [], []
    expected = 0
    fetched = db.now_iso()
    first = True
    with httpx.Client(timeout=12.0) as client:
        for root in CYCLES:
            tick = QUOTE_META[root]["tick"]
            chain = build_chain(root)
            expected += len(chain)
            for ysym in chain:
                if not first:
                    time.sleep(0.2)  # politeness gap — 40 calls per cycle max
                first = False
                try:
                    c = _chart(client, ysym, "5d", "1d")
                    meta = c["meta"]
                    dcloses = [v for v in c.get("indicators", {}).get("quote", [{}])[0]
                               .get("close", []) if v is not None]
                    # Same prev-settle rule as fetch_quotes: second-to-last daily
                    # close, NOT meta.chartPreviousClose (range-window artifact).
                    db.upsert(conn, "curve_quotes", {
                        "root": root,
                        "month_symbol": ysym,
                        "month_label": _month_label(ysym),
                        "last": snap(meta.get("regularMarketPrice"), tick),
                        "prev_settle": snap(dcloses[-2], tick) if len(dcloses) >= 2 else None,
                        "fetched_at": fetched,
                    }, ["root", "month_symbol"])
                    ok += 1
                except httpx.HTTPStatusError as e:
                    # Yahoo 404 = the exchange has not listed that month yet
                    # (thin markets like oats carry fewer forward months).
                    # Real-world gap, not a failure — like NASS out-of-season.
                    if e.response.status_code == 404:
                        unlisted.append(ysym)
                    else:
                        errs.append(f"{ysym}:HTTP{e.response.status_code}")
                except Exception as e:  # noqa: BLE001 — isolate per contract
                    errs.append(f"{ysym}:{type(e).__name__}")
            # Months that rolled off the computed chain are expired — drop them.
            qmarks = ",".join("?" for _ in chain)
            conn.execute(
                f"DELETE FROM curve_quotes WHERE root=? AND month_symbol NOT IN ({qmarks})",
                [root] + chain)
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{expected} contract months across {len(CYCLES)} roots"
    if unlisted:
        detail += f"; {len(unlisted)} unlisted ({', '.join(unlisted)})"
    if errs:
        detail += f"; failed {', '.join(errs)}"
    return (status, detail, ok)
