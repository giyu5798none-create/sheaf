"""Primary unofficial market-data connector — Yahoo chart API, keyless.
Labeled "DELAYED · UNOFFICIAL" everywhere in the UI. CBOT grain prices arrive
in the fixtures' native units (US cents / USD), ~10 min delayed.

Two fetch modes:
  fetch_quotes(conn) — latest quote + ≤30-pt intraday history per symbol
  fetch_bars(conn)   — ~1y of daily OHLC bars per symbol

Per-symbol try/except isolation: one failing contract degrades only itself.
"""
import re
from datetime import datetime, timezone

import httpx

from .. import base
from ... import db
from ...symbols import LIVE_SYMBOLS, YAHOO, QUOTE_META, snap

_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/"
_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
_HEADERS = {"User-Agent": _UA, "Accept": "application/json"}
# Futures month codes → short month name (F=Jan … Z=Dec).
_CODE_MONTH = {"F": "Jan", "G": "Feb", "H": "Mar", "J": "Apr", "K": "May", "M": "Jun",
               "N": "Jul", "Q": "Aug", "U": "Sep", "V": "Oct", "X": "Nov", "Z": "Dec"}


def _chart(client, ysym, rng, interval):
    r = client.get(_BASE + ysym, params={"range": rng, "interval": interval}, headers=_HEADERS)
    r.raise_for_status()
    result = r.json()["chart"]["result"]
    if not result:
        raise ValueError(f"empty chart result for {ysym}")
    return result[0]


def _month_label(ysym):
    # Derive from the Yahoo symbol (deterministic): "ZWU26.CBT" -> "Sep 26".
    # Preferred over shortName, which Yahoo truncates at ~31 chars (drops the year).
    m = re.match(r"^[A-Z]{2,3}([FGHJKMNQUVXZ])(\d{2})\.", ysym)
    if not m:
        return None
    return f"{_CODE_MONTH[m.group(1)]} {m.group(2)}"


def _downsample(values, n=30):
    vals = [v for v in values if v is not None]
    if len(vals) <= n:
        return vals
    step = len(vals) / n
    return [vals[min(len(vals) - 1, int(i * step))] for i in range(n)]


def fetch_quotes(conn):
    """Refresh latest_quotes for every live symbol. prev_settle comes from the
    SAME intraday series' previousClose (meta) — so last/day-high/day-low and the
    prior settle always reference the same contract. A separate daily query (the
    old approach) landed the prior settle on a DIFFERENT delivery month for the
    continuous =F symbols around a roll, printing physically-impossible one-day
    %-changes (lean hogs -13%, milk +13%, …). One HTTP call per symbol now."""
    ok, errs = 0, []
    fetched = db.now_iso()
    rows = []
    with httpx.Client(timeout=12.0) as client:
        for sym in LIVE_SYMBOLS:
            ysym = YAHOO[sym]
            tick = QUOTE_META[sym]["tick"]
            try:
                intr = _chart(client, ysym, "1d", "15m")
                meta = intr["meta"]
                last = snap(meta.get("regularMarketPrice"), tick)
                closes = intr.get("indicators", {}).get("quote", [{}])[0].get("close", [])
                history = [snap(v, tick) for v in _downsample(closes)]
                # Same-series prior settle: previousClose is the prior regular
                # close of THIS symbol's series (continuous or explicit month),
                # so it's always the right contract. chartPreviousClose is the
                # documented fallback (identical for a 1d range).
                prev = meta.get("previousClose")
                if prev is None:
                    prev = meta.get("chartPreviousClose")
                rows.append({
                    "symbol": sym,
                    "last": last,
                    "prev_settle": snap(prev, tick),
                    "day_high": snap(meta.get("regularMarketDayHigh"), tick),
                    "day_low": snap(meta.get("regularMarketDayLow"), tick),
                    "volume": meta.get("regularMarketVolume") or None,  # 0 (spot FX) → honest "—"
                    "oi": None,  # Yahoo has no OI — honest null
                    "month_label": _month_label(ysym),
                    "history_json": _json_list(history),
                    "currency": meta.get("currency"),
                    "source": "yahoo",
                    "market_time": _epoch_to_iso(meta.get("regularMarketTime")),
                    "fetched_at": fetched,
                })
                ok += 1
            except Exception as e:  # noqa: BLE001 — isolate per symbol
                errs.append(f"{sym}:{type(e).__name__}")
    # Write AFTER all network I/O — the SQLite (WAL) write lock is then held only
    # for this tight loop, never across the ~40 HTTP fetches (which was stalling
    # concurrent scheduler jobs / authed writes up to busy_timeout).
    for row in rows:
        db.upsert(conn, "latest_quotes", row, ["symbol"])
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(LIVE_SYMBOLS)} quotes" + (f"; failed {', '.join(errs)}" if errs else "")
    return (status, detail, ok)


def fetch_bars(conn):
    """Upsert ~1y of daily OHLC bars per live symbol."""
    ok, errs, total = 0, [], 0
    fetched = db.now_iso()
    rows = []
    with httpx.Client(timeout=20.0) as client:
        for sym in LIVE_SYMBOLS:
            ysym = YAHOO[sym]
            tick = QUOTE_META[sym]["tick"]
            try:
                daily = _chart(client, ysym, "1y", "1d")
                ts = daily.get("timestamp", []) or []
                q = daily.get("indicators", {}).get("quote", [{}])[0]
                opens, highs, lows = q.get("open", []), q.get("high", []), q.get("low", [])
                closes, vols = q.get("close", []), q.get("volume", [])
                n = 0
                for i, t in enumerate(ts):
                    if _at(closes, i) is None:
                        continue
                    d = datetime.fromtimestamp(t, tz=timezone.utc).strftime("%Y-%m-%d")
                    rows.append({
                        "symbol": sym, "d": d,
                        "open": snap(_at(opens, i), tick),
                        "high": snap(_at(highs, i), tick),
                        "low": snap(_at(lows, i), tick),
                        "close": snap(closes[i], tick),
                        "volume": _at(vols, i),
                        "source": "yahoo", "fetched_at": fetched,
                    })
                    n += 1
                total += n
                ok += 1
            except Exception as e:  # noqa: BLE001
                errs.append(f"{sym}:{type(e).__name__}")
    # Batch the writes after all network I/O (see fetch_quotes) — keeps the write
    # lock off the ~40 slow chart fetches.
    for row in rows:
        db.upsert(conn, "futures_bars", row, ["symbol", "d"])
    status = "ok" if not errs else ("partial" if ok else "error")
    detail = f"{ok}/{len(LIVE_SYMBOLS)} symbols, {total} bars" + (f"; failed {', '.join(errs)}" if errs else "")
    return (status, detail, total)


# --- small helpers ---

def _at(arr, i):
    return arr[i] if i < len(arr) else None


def _epoch_to_iso(sec):
    if not sec:
        return None
    return datetime.fromtimestamp(sec, tz=timezone.utc).isoformat(timespec="seconds")


def _json_list(values):
    import json
    return json.dumps(values)
