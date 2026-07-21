"""Connector protocol + a run() wrapper that standardizes ingest_log writes.

A connector implements one or more fetch methods returning plain rows; run()
wraps a callable so every ingestion attempt lands in ingest_log with ok /
partial / error / skipped, whether or not it raised.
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
