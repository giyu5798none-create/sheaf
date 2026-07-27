"""Cross-process guard so exactly one process runs the ingestion scheduler.

The single-process assumption has always been there, unenforced: `uvicorn
--workers 2`, or any second backend started against the same DB (a verify rig,
a forgotten shell), double-fires every ingestion job. That means duplicate
upstream hammering — GDELT rate-limited us for an afternoon once from far less
— plus needless WAL write contention on one SQLite file.

Why a lock FILE and not a row in the DB: a SQLite lock can only be held across
a process lifetime by pinning a transaction open, which blocks every other
writer for as long as the scheduler lives. An advisory `flock` is released by
the KERNEL when the holder dies, `kill -9` and crashes included, so there is no
stale-owner state to reap — a "who owns it" table row would have to be trusted
after a crash left it lying.

The lock is keyed to the DATABASE, not the machine: two backends against two
different DB files both run schedulers (what a dev rig alongside the real one
wants), while two against the same file cannot. The flip side is that flock is
per-machine, so this does NOT coordinate two hosts sharing a DB over a network
mount — that deployment isn't supported anyway (neither is SQLite's locking).

Acquire from the running process, never at import: uvicorn's multi-worker mode
forks, and a lock inherited across fork is SHARED (same open file description),
so every worker would believe it won. app/main.py's lifespan is the right seam.
"""
import logging
import os
from pathlib import Path

from . import config

try:
    import fcntl
except ImportError:  # non-POSIX (Windows): no advisory locks in the stdlib
    fcntl = None

log = logging.getLogger("sheaf.scheduler")

# Held open for the process lifetime. Keeping the fd referenced HERE is
# load-bearing, not bookkeeping: closing it releases the flock, so a local
# variable that fell out of scope would drop the lock the moment it was GC'd.
_fd = None


def lock_path():
    """Sibling of the SQLite file, named after it — see the module docstring on
    why the DB (not the host) is the thing being locked."""
    return Path(config.DB_PATH + ".scheduler.lock")


def acquire():
    """True if this process may run the scheduler, False if another one is.

    Non-blocking on purpose: a worker that loses the race should serve the API
    immediately, not queue behind the winner for the winner's whole lifetime.
    """
    global _fd
    if _fd is not None:
        return True  # already ours (re-entrant start_scheduler)
    path = lock_path()
    if fcntl is None:
        log.warning("no advisory file locking on this platform — starting the "
                    "scheduler unguarded; run exactly one process (see backend/README.md)")
        return True
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o644)
    except OSError as e:
        log.warning("cannot open the scheduler lock at %s (%s) — starting the "
                    "scheduler unguarded; run exactly one process", path, e)
        return True
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return False  # the only "someone else holds it" answer
    except OSError as e:
        # Locking unsupported here (some network filesystems). That is a MISSING
        # guard, not a held lock — degrade loudly and still ingest, rather than
        # silently leaving the deployment with no scheduler at all.
        os.close(fd)
        log.warning("scheduler lock unusable at %s (%s) — starting the scheduler "
                    "unguarded; run exactly one process", path, e)
        return True
    _fd = fd
    # Contents are diagnostic only; flock never reads them. Truncate first so a
    # shorter pid can't leave a previous owner's trailing digits behind.
    os.ftruncate(fd, 0)
    os.write(fd, f"{os.getpid()}\n".encode())
    os.fsync(fd)
    return True


def release():
    """Drop the lock (no-op unless we hold it). The OS would do this at exit
    anyway; doing it explicitly matters when the app's lifespan ends inside a
    process that keeps running — a TestClient block, an embedded runner."""
    global _fd
    if _fd is None:
        return
    fd, _fd = _fd, None
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def held():
    """Whether THIS process holds the lock."""
    return _fd is not None


def owner_pid():
    """PID last written to the lock file, or None. Diagnostic only: a file left
    behind by a dead holder still reads back its pid — the flock is the truth,
    the number is just there to name a process in a log line."""
    try:
        return int(lock_path().read_text().strip())
    except (OSError, ValueError):
        return None
