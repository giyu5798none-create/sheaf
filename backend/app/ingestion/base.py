"""Connector protocol + a run() wrapper that standardizes ingest_log writes.

A connector implements one or more fetch methods returning plain rows; run()
wraps a callable so every ingestion attempt lands in ingest_log with ok /
partial / error / skipped, whether or not it raised.

STATUS (checked 2026-07-27): this module is vestigial, which matches the
review's DEBT-5. `Connector` is subclassed only by the three placeholder
connectors — barchart, databento_cme (typed stubs awaiting licensed keys) and
stooq_futures (disabled) — and they use it purely as a marker; none of them
call anything on it. `run()` has no callers at all: the live connectors write
their own `db.log_ingest` lines directly. So deleting this file along with
those stubs (prompt G2's plan) breaks nothing that runs today.

Recorded here because the opposite conclusion is easy to reach from a grep:
yahoo_futures.py — the connector behind all 48 live instruments — carried an
`import base` it never used, which made this file look load-bearing. That
import is gone as of 2026-07-27.
"""
from .. import db


class Connector:
    """Base for all source connectors. `source` is the ingest_log key."""
    source = "base"
    disabled = False
    disabled_reason = ""


def run(conn, source, target, fn):
    """Execute fn(conn) -> (status, detail, rows); log the outcome. Exceptions
    are caught and logged as 'error' so one bad source never kills a cycle."""
    try:
        status, detail, rows = fn(conn)
    except Exception as e:  # noqa: BLE001 — deliberate: isolate source failures
        db.log_ingest(conn, source, target, "error", f"{type(e).__name__}: {e}", 0)
        return ("error", str(e), 0)
    db.log_ingest(conn, source, target, status, detail, rows)
    return (status, detail, rows)
