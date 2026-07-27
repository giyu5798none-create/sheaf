"""G1: the single-scheduler guarantee, and the runtime's independence from scripts/.

The lock tests use a real SUBPROCESS rather than a second fd in this process.
Two open file descriptions in one process do contend on POSIX, so an in-process
test would pass — but it would prove the wrong thing: what's under test is
"another uvicorn worker", and only a separate process exercises the inheritance
and lifetime behaviour that makes flock the right primitive.

Nothing here starts APScheduler's jobs (they hit the network); the assertion is
that start_scheduler REFUSES, which is reached before any job is added.
"""
import os
import re
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

from app import config, scheduler, scheduler_lock

BACKEND_DIR = Path(__file__).resolve().parent.parent
APP_DIR = BACKEND_DIR / "app"


class Holder:
    """A separate process holding the scheduler lock for the same DB."""

    def __init__(self, db_path):
        code = textwrap.dedent("""
            import os, sys, time
            sys.path.insert(0, %r)
            os.environ["SHEAF_DB"] = %r
            os.environ["GRAINFLOW_DB"] = ""
            from app import scheduler_lock
            ok = scheduler_lock.acquire()
            print("ACQUIRED" if ok else "REFUSED", flush=True)
            sys.stdin.readline()          # hold it until the test lets go
        """) % (str(BACKEND_DIR), str(db_path))
        self.proc = subprocess.Popen([sys.executable, "-c", code],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     text=True)
        assert self.proc.stdout.readline().strip() == "ACQUIRED"

    def stop(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()       # the readline returns → process exits
            self.proc.wait(timeout=10)


@pytest.fixture()
def holder():
    h = Holder(config.DB_PATH)
    try:
        yield h
    finally:
        h.stop()


@pytest.fixture(autouse=True)
def _release_after():
    """No test may leak the lock — or a constructed scheduler — into the next
    one. The `_scheduler` reset is belt-and-braces: correct code never gets
    past the lock check to build one, but a REGRESSION would, and it should
    fail its own test rather than the next one's."""
    yield
    scheduler_lock.release()
    scheduler._scheduler = None


# --- the lock itself -------------------------------------------------------

def test_lock_file_sits_next_to_the_database():
    # Keyed to the DB, not the host: two backends on two DBs both schedule.
    assert str(scheduler_lock.lock_path()) == config.DB_PATH + ".scheduler.lock"
    assert scheduler_lock.lock_path().parent == Path(config.DB_PATH).parent


def test_acquire_succeeds_and_records_our_pid():
    assert scheduler_lock.acquire() is True
    assert scheduler_lock.held() is True
    assert scheduler_lock.owner_pid() == os.getpid()


def test_acquire_is_reentrant_within_one_process():
    assert scheduler_lock.acquire() is True
    assert scheduler_lock.acquire() is True  # already ours, not a self-deadlock


def test_a_second_process_is_refused(holder):
    assert scheduler_lock.acquire() is False
    assert scheduler_lock.held() is False
    assert scheduler_lock.owner_pid() == holder.proc.pid


def test_the_lock_is_released_when_the_holder_exits(holder):
    assert scheduler_lock.acquire() is False
    holder.stop()
    assert scheduler_lock.acquire() is True   # kernel released it on exit


def test_release_hands_the_lock_over_without_exiting():
    assert scheduler_lock.acquire() is True
    scheduler_lock.release()
    assert scheduler_lock.held() is False
    # A fresh process can take it while we are still alive.
    h = Holder(config.DB_PATH)
    try:
        assert scheduler_lock.acquire() is False
    finally:
        h.stop()


def test_a_stale_lock_file_alone_blocks_nothing(tmp_path, monkeypatch):
    """The flock is the truth; a leftover file with a dead pid in it is not."""
    db = tmp_path / "stale.db"
    monkeypatch.setattr(config, "DB_PATH", str(db))
    Path(str(db) + ".scheduler.lock").write_text("999999\n")
    assert scheduler_lock.acquire() is True
    assert scheduler_lock.owner_pid() == os.getpid()


# --- what the scheduler does with it ---------------------------------------

def test_start_scheduler_refuses_when_another_process_owns_the_lock(holder, caplog):
    caplog.set_level("INFO", logger="sheaf.scheduler")
    assert scheduler.start_scheduler() is None
    assert scheduler._scheduler is None            # nothing was constructed
    lines = [r.getMessage() for r in caplog.records]
    hits = [ln for ln in lines if "serves API only" in ln]
    assert len(hits) == 1, lines                   # ONE clear line, not a storm
    assert str(holder.proc.pid) in hits[0]


def test_shutdown_releases_the_lock():
    assert scheduler_lock.acquire() is True
    scheduler.shutdown_scheduler()                 # no scheduler running: still releases
    assert scheduler_lock.held() is False


def test_api_serves_fine_without_a_scheduler(client):
    """The whole premise of an API-only worker: every route still answers, and
    /api/health reports source ages rather than requiring fresh ones."""
    assert scheduler._scheduler is None             # the suite never starts one
    r = client.get("/api/health")
    assert r.status_code == 200
    assert "sources" in r.json()
    assert client.get("/api/quotes").status_code == 200


# --- DEBT-6 / DEBT-7: runtime hygiene, asserted structurally ---------------

def _app_sources():
    return [p for p in APP_DIR.rglob("*.py")]


def test_the_running_app_never_imports_from_scripts():
    """DEBT-7. app/ must not depend on the scripts/ package being importable —
    that couples the server to a cwd/sys.path layout it doesn't control."""
    pattern = re.compile(r"^\s*(from\s+scripts[\s.]|import\s+scripts\b)", re.M)
    offenders = [str(p.relative_to(BACKEND_DIR)) for p in _app_sources()
                 if pattern.search(p.read_text())]
    assert offenders == []


def test_the_calendar_seed_is_shared_not_duplicated():
    """One source of truth: scripts/init_db.py re-exports the app module's list
    (so the historical import path still resolves) rather than owning a copy."""
    from app.calendar_seed import CALENDAR_SEED
    from scripts.init_db import CALENDAR_SEED as SCRIPT_SEED
    assert SCRIPT_SEED is CALENDAR_SEED
    assert ("WASDE", "USDA OCE", "monthly:12@12:00ET") in CALENDAR_SEED


def test_no_deprecated_event_loop_lookup_in_app_code():
    """DEBT-6. asyncio.get_event_loop() from inside a coroutine is deprecated
    and warns from 3.12; get_running_loop is the drop-in."""
    offenders = [str(p.relative_to(BACKEND_DIR)) for p in _app_sources()
                 if "asyncio.get_event_loop(" in p.read_text()]
    assert offenders == []
