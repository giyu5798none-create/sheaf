"""Sheaf backend entrypoint. FastAPI app with CORS for the dev frontend,
DB init on startup, and (from P2) the ingestion scheduler in the lifespan.

Run: uvicorn app.main:app --port 8000 --no-proxy-headers --app-dir <backend dir>
(--no-proxy-headers: the app owns client-IP resolution — see auth._client_ip;
uvicorn's default proxy-header middleware trusts loopback peers' XFF and
would rewrite request.client before the app sees it.)

Every process running this app serves the full API. At most ONE of them also
runs the ingestion scheduler — whichever wins the lock in scheduler_lock; the
rest log a line and skip it. So API workers scale freely (`--workers N`) with
no extra configuration, and nothing double-ingests. backend/README.md
("Running it") has both incantations.
"""
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

# App loggers (sheaf.auth failed-login lines, etc.) need a root handler —
# uvicorn configures only its OWN loggers (uvicorn / uvicorn.error /
# uvicorn.access, propagate off), so without this, module-level .info() calls
# would fall to logging's WARNING-only lastResort and vanish. basicConfig is a
# no-op if a root handler already exists (e.g. under test runners).
logging.basicConfig(level=logging.INFO, format="%(levelname)s:     %(name)s — %(message)s")

from . import config, db
from .api.alerts import router as alerts_router
from .api.billing import router as billing_router
from .api.orgs import router as orgs_router
from .api.prefs import router as prefs_router
from .api.routes import router
from .api.telemetry import router as telemetry_router
from .api.watchlists import router as watchlists_router
from .auth import router as auth_router
from .calendar_seed import CALENDAR_SEED
from .scheduler import start_scheduler, shutdown_scheduler
from .transport import hsts_middleware


log = logging.getLogger("sheaf.main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    _seed_calendar_if_empty()
    # Deferred env-resolution notes (deprecated var names, legacy DB filename):
    # config.py runs before logging is configured, so it banks them for here.
    for note in config.STARTUP_NOTES:
        log.warning(note)
    if not config.ADMIN_TOKEN:
        log.warning("ADMIN_TOKEN unset — POST /api/refresh/{source} is dev-open "
                    "(loopback-only); set it in backend/.env before deploying behind a proxy")
    # D1: the test suite must never fire ingestion jobs (network) — the whole
    # scheduler is gated, not individual jobs, so a fresh test DB stays empty
    # and deterministic. shutdown_scheduler() below is a safe no-op when the
    # scheduler never started.
    if config.DISABLE_SCHEDULER:
        log.info("scheduler disabled by env (SHEAF_DISABLE_SCHEDULER / "
                 "GF_DISABLE_SCHEDULER = 1)")
    else:
        # G1: start_scheduler acquires a cross-process lock next to the DB and
        # returns None if another process already owns the scheduler role. That
        # worker still serves every route — see backend/README.md "Running it".
        start_scheduler()
    try:
        yield
    finally:
        shutdown_scheduler()


def _seed_calendar_if_empty():
    with db.connect() as conn:
        n = conn.execute("SELECT COUNT(*) FROM report_calendar").fetchone()[0]
        if n == 0:
            conn.executemany(
                "INSERT INTO report_calendar (name, src, rule, next_at) VALUES (?, ?, ?, NULL)",
                CALENDAR_SEED,
            )


app = FastAPI(title="Sheaf API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["*"],
)
# Registered after CORS, so it wraps it: preflight responses (which
# CORSMiddleware answers itself, without calling the app) carry HSTS too.
# config validated CORS_ORIGINS at import — a malformed origin list, or one
# mixing schemes, has already stopped the process by the time we get here.
app.middleware("http")(hsts_middleware)
app.include_router(router)
app.include_router(auth_router)
app.include_router(alerts_router)
app.include_router(watchlists_router)
app.include_router(prefs_router)
app.include_router(orgs_router)
app.include_router(billing_router)
app.include_router(telemetry_router)


@app.get("/")
def root():
    return {"service": "sheaf-api", "mode": config.FEED_MODE, "docs": "/docs"}
