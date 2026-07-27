"""Ingestion scheduler + shared source registry.

APScheduler AsyncIOScheduler runs recurring jobs; each connector is sync (httpx
sync client) so jobs hop to a thread executor to avoid blocking the loop. The
same SOURCES registry powers the manual POST /api/refresh endpoint. P3 extends
SOURCES with weather/power/nass.

EXACTLY ONE process may run this (G1). The `_scheduler` global only ever made
that true within a process; `scheduler_lock` extends it across processes, so
`uvicorn --workers N` and a second backend on the same DB can no longer
double-fire every job. Losing that race is normal and harmless — the loser
serves the API and reads the same tables the winner is filling.

Cadences (per docs/data-sources.md): quotes 5 min while CBOT open / ~30 min
closed, EOD bars daily 20:15 CT (+ backfill on empty), calendar roll daily.
P4 adds cot (weekly, Fri evening ET after the CFTC release), psd (monthly,
post-WASDE), curve (30 min while CBOT open).
"""
import asyncio
import logging
from datetime import datetime, timedelta, timezone

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.date import DateTrigger
from apscheduler.triggers.interval import IntervalTrigger

from . import db, radar, scheduler_lock
from .api.telemetry import purge_old_events
from .auth import purge_expired_sessions, purge_stale_attempts
from .ingestion import base
from .ingestion.connectors import (yahoo_futures, open_meteo, nasa_power, nass_quickstats,
                                   gdelt, cftc_cot, usda_psd, curve_chain)
from .market_hours import cbot_open

log = logging.getLogger("sheaf.scheduler")

_scheduler = None


def _ingest(source, target, fn):
    with db.connect() as conn:
        return base.run(conn, source, target, fn)


# --- source registry: name -> list of (target, connector-fn) tuples ---
# refresh() and the scheduler both dispatch through this. Keys double as the
# /api/refresh/{source} names.
SOURCES = {
    "yahoo": [("quotes", yahoo_futures.fetch_quotes), ("bars", yahoo_futures.fetch_bars)],
    "weather": [("open-meteo", open_meteo.fetch)],
    "power": [("nasa-power", nasa_power.fetch_daily), ("climatology", nasa_power.fetch_climatology)],
    "nass": [("nass", nass_quickstats.fetch)],
    "news": [("gdelt", gdelt.fetch)],
    "cot": [("cot", cftc_cot.fetch)],
    "psd": [("psd", usda_psd.fetch)],
    "curve": [("curve", curve_chain.fetch)],
    # DERIVED, not ingested — radar.compute reads the tables the entries above
    # fill rather than any upstream. It lives in SOURCES anyway (unlike the
    # sessions_cleanup job) because it writes data rows the UI serves, so it
    # wants the same ingest_log audit trail and the /api/refresh demo lever.
    # LAST on purpose: refresh("all") runs it after the feeds it depends on.
    "radar": [("radar", radar.compute)],
}

# ingest_log source keys (for _ingest 'source' arg) differ from registry keys.
_SOURCE_KEY = {"weather": "open-meteo", "power": "nasa-power", "nass": "nass", "news": "gdelt",
               "cot": "cot", "psd": "psd", "curve": "curve", "radar": "radar"}


def refresh(source):
    """Run one source (or 'all') synchronously; returns {source: [results]}.
    Backs the manual /api/refresh endpoint (the reviewer-demo lever)."""
    names = list(SOURCES) if source == "all" else [source]
    results = {}
    for name in names:
        jobs = SOURCES.get(name)
        if not jobs:
            results[name] = [("error", "unknown or not-yet-available source", 0)]
            continue
        log_source = _SOURCE_KEY.get(name, name)
        results[name] = [_ingest(log_source, target, fn) for target, fn in jobs]
    return results


def _recent(source, target, minutes):
    with db.connect() as conn:
        row = conn.execute(
            "SELECT fetched_at FROM ingest_log WHERE source=? AND target=? "
            "AND status IN ('ok','partial') ORDER BY id DESC LIMIT 1",
            (source, target),
        ).fetchone()
    if not row:
        return False
    last = datetime.fromisoformat(row["fetched_at"])
    return (datetime.now(timezone.utc) - last).total_seconds() < minutes * 60


def last_ingest_age(name):
    """Seconds since the newest ingest_log row for a refresh-source name
    (None = never ran). Backs the /api/refresh cooldown (C2). ANY status
    counts — an errored fetch still hit (or tripped the rate limiter of) the
    upstream, which is exactly what the cooldown protects — and scheduler-
    written rows count too: the upstream doesn't care who asked."""
    key = _SOURCE_KEY.get(name, name)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT fetched_at FROM ingest_log WHERE source=? ORDER BY id DESC LIMIT 1",
            (key,),
        ).fetchone()
    if not row:
        return None
    return (datetime.now(timezone.utc) - datetime.fromisoformat(row["fetched_at"])).total_seconds()


def _bars_empty():
    with db.connect() as conn:
        return conn.execute("SELECT COUNT(*) FROM futures_bars").fetchone()[0] == 0


# --- async job wrappers (run sync connectors off the event loop) ---

async def _to_thread(fn, *a):
    # get_running_loop, not get_event_loop: identical here (every caller is a
    # coroutine, so a loop is always running) but get_event_loop is deprecated
    # from a coroutine and 3.12+ warns on it. DEBT-6.
    return await asyncio.get_running_loop().run_in_executor(None, fn, *a)


async def _quotes_job():
    # 5-min cadence while CBOT open; when closed, only proceed every ~30 min.
    if not cbot_open() and _recent("yahoo", "quotes", 25):
        return
    await _to_thread(_ingest, "yahoo", "quotes", yahoo_futures.fetch_quotes)


async def _bars_job():
    await _to_thread(_ingest, "yahoo", "bars", yahoo_futures.fetch_bars)


async def _weather_job():
    await _to_thread(_ingest, "open-meteo", "open-meteo", open_meteo.fetch)


async def _power_job():
    await _to_thread(_ingest, "nasa-power", "nasa-power", nasa_power.fetch_daily)


async def _nass_job():
    await _to_thread(_ingest, "nass", "nass", nass_quickstats.fetch)


async def _news_job():
    await _to_thread(_ingest, "gdelt", "gdelt", gdelt.fetch)


async def _cot_job():
    await _to_thread(_ingest, "cot", "cot", cftc_cot.fetch)


async def _psd_job():
    await _to_thread(_ingest, "psd", "psd", usda_psd.fetch)


async def _curve_job():
    # Curve refresh only matters while CBOT trades; when closed the stored
    # rows already ARE the settled state. Still fetch if the table is empty.
    if not cbot_open() and not _table_empty("curve_quotes"):
        return
    await _to_thread(_ingest, "curve", "curve", curve_chain.fetch)


async def _radar_job():
    # Derived from the other sources, so it runs after them: EOD bars land
    # 20:15 CT and the COT release is fetched 19:30 CT on Fridays.
    await _to_thread(_ingest, "radar", "radar", radar.compute)


async def _sessions_job():
    # C1 hygiene: the lazy purge in _user_for_token only catches tokens that
    # get presented again — sweep the abandoned ones daily. C6 rides along:
    # throttle rows older than their 15-min window are dead weight too (the
    # count queries already ignore them; this just keeps the table tiny). So
    # does F5's telemetry retention — the 90-day window README.md promises is
    # only true if something enforces it.
    purged = await _to_thread(purge_expired_sessions)
    if purged:
        log.info("purged %d expired session(s)", purged)
    stale = await _to_thread(purge_stale_attempts)
    if stale:
        log.info("purged %d stale login-attempt row(s)", stale)
    old = await _to_thread(purge_old_events)
    if old:
        log.info("purged %d telemetry event(s) past retention", old)


def _table_empty(table):
    with db.connect() as conn:
        return conn.execute(
            f"SELECT COUNT(*) FROM {db._check_ident(table, table=True)}"
        ).fetchone()[0] == 0


async def _bootstrap_job():
    # On startup: refresh quotes (fast) + backfill anything empty so a fresh DB
    # hydrates the UI on first load without waiting for the scheduled cadences.
    await _to_thread(_ingest, "yahoo", "quotes", yahoo_futures.fetch_quotes)
    if _bars_empty():
        await _to_thread(_ingest, "yahoo", "bars", yahoo_futures.fetch_bars)
    if _table_empty("climatology"):
        await _to_thread(_ingest, "nasa-power", "climatology", nasa_power.fetch_climatology)
    if _table_empty("weather_daily"):
        await _to_thread(_ingest, "open-meteo", "open-meteo", open_meteo.fetch)
    if _table_empty("agro_climate"):
        await _to_thread(_ingest, "nasa-power", "nasa-power", nasa_power.fetch_daily)
    if _table_empty("news_items"):
        await _to_thread(_ingest, "gdelt", "gdelt", gdelt.fetch)
    if _table_empty("cot_reports"):
        await _to_thread(_ingest, "cot", "cot", cftc_cot.fetch)
    if _table_empty("curve_quotes"):
        await _to_thread(_ingest, "curve", "curve", curve_chain.fetch)
    if _table_empty("psd_data"):  # monthly data; skips cleanly w/o FAS key
        await _to_thread(_ingest, "psd", "psd", usda_psd.fetch)
    await _to_thread(_ingest, "nass", "nass", nass_quickstats.fetch)  # skips cleanly w/o key
    # LAST: derived from everything above. On a fresh DB this backfills the
    # posture history; afterwards it just brings the newest date up to date.
    await _to_thread(_ingest, "radar", "radar", radar.compute)


def start_scheduler():
    """Start the ingestion scheduler in THIS process, if it may.

    Returns the scheduler, or None when another process already holds the
    cross-process lock (see scheduler_lock). Losing that race is a normal
    state, not an error: every route reads the same DB, so an API-only worker
    is fully functional — /api/health's source ages simply reflect whoever is
    doing the ingesting.
    """
    global _scheduler
    if _scheduler is not None:
        return _scheduler
    if not scheduler_lock.acquire():
        pid = scheduler_lock.owner_pid()
        log.info("scheduler already running in another process%s — this worker "
                 "serves API only", f" (pid {pid})" if pid else "")
        return None
    sched = AsyncIOScheduler(timezone="UTC")
    sched.add_job(_quotes_job, IntervalTrigger(minutes=5), id="quotes",
                  max_instances=1, coalesce=True)
    sched.add_job(_bars_job, CronTrigger(hour=20, minute=15, timezone="America/Chicago"),
                  id="eod_bars", max_instances=1, coalesce=True)
    sched.add_job(_weather_job, IntervalTrigger(hours=6), id="weather",
                  max_instances=1, coalesce=True)
    sched.add_job(_power_job, CronTrigger(hour=6, minute=0, timezone="UTC"),
                  id="power", max_instances=1, coalesce=True)
    sched.add_job(_nass_job, CronTrigger(day_of_week="tue", hour=5, minute=0, timezone="UTC"),
                  id="nass", max_instances=1, coalesce=True)
    sched.add_job(_news_job, IntervalTrigger(minutes=30), id="news",
                  max_instances=1, coalesce=True)
    # COT publishes Friday ~15:30 ET (Tuesday as-of data) — fetch Friday evening.
    sched.add_job(_cot_job, CronTrigger(day_of_week="fri", hour=20, minute=30,
                                        timezone="America/New_York"),
                  id="cot", max_instances=1, coalesce=True)
    # PSD updates with WASDE (~9th-12th) — monthly sweep on the 13th.
    sched.add_job(_psd_job, CronTrigger(day=13, hour=4, minute=0, timezone="UTC"),
                  id="psd", max_instances=1, coalesce=True)
    sched.add_job(_curve_job, IntervalTrigger(minutes=30), id="curve",
                  max_instances=1, coalesce=True)
    # Posture snapshots: after the EOD bars cron (20:15 CT) and the Friday COT
    # fetch (19:30 CT), so each day's row is computed from that day's settles.
    sched.add_job(_radar_job, CronTrigger(hour=21, minute=0, timezone="America/Chicago"),
                  id="radar", max_instances=1, coalesce=True)
    # Session hygiene (C1) — not an ingestion source, so it lives outside
    # SOURCES; daily off-peak UTC like the other maintenance crons.
    sched.add_job(_sessions_job, CronTrigger(hour=7, minute=30, timezone="UTC"),
                  id="sessions_cleanup", max_instances=1, coalesce=True)
    sched.add_job(_bootstrap_job,
                  DateTrigger(run_date=datetime.now(timezone.utc) + timedelta(seconds=2)),
                  id="bootstrap")
    sched.start()
    _scheduler = sched
    return sched


def shutdown_scheduler():
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None
    # Unconditional: release() no-ops unless we hold it, and this is what hands
    # the scheduler role to the next process without waiting for this one to die.
    scheduler_lock.release()
