"""Environment configuration. Reads .env (via python-dotenv) then os.environ,
with sensible dev defaults. The DB defaults to sitting one level above the app
dir, so when the app runs from the scratchpad mirror the SQLite file lands in
the scratchpad automatically (never on the TCC-restricted Desktop)."""
import os
from pathlib import Path

from dotenv import load_dotenv

# app/ -> backend/ ; load backend/.env if present
_BACKEND_DIR = Path(__file__).resolve().parent.parent
load_dotenv(_BACKEND_DIR / ".env")

# This module is imported before logging is configured (main.py calls
# basicConfig on the way in), so anything worth saying about how the
# environment resolved is collected here and emitted from the lifespan.
STARTUP_NOTES = []


def _env(name, legacy=None, default="", env=None, notes=None):
    """Read SHEAF_*, falling back to the pre-rebrand GRAINFLOW_* spelling.

    REMOVE the legacy arm AFTER 2026-10-23 (~90 days from the 2026-07-25
    rename; the frontend's matching shims live in frontend/src/storage.js).
    """
    env = os.environ if env is None else env
    notes = STARTUP_NOTES if notes is None else notes
    val = env.get(name, "").strip()
    if val:
        return val
    if legacy:
        val = env.get(legacy, "").strip()
        if val:
            notes.append(f"{legacy} is deprecated — rename it to {name} in backend/.env")
            return val
    return default


def _default_db_path(directory, notes):
    """Default DB location: backend/../sheaf.db.

    Pre-rebrand installs have grainflow.db sitting there instead. When only
    the legacy file exists we keep using it and SUGGEST the rename rather than
    moving it — another process (a launch config, a backup job) may still
    point at that exact path. REMOVE this fallback AFTER 2026-10-23.
    """
    current = directory / "sheaf.db"
    legacy = directory / "grainflow.db"
    if not current.exists() and legacy.exists():
        notes.append(
            f"using the pre-rebrand database at {legacy} — to adopt the new default, "
            f"stop the backend and rename it to {current.name} (not moved automatically)"
        )
        return str(legacy.resolve())
    return str(current.resolve())


DB_PATH = _env("SHEAF_DB", "GRAINFLOW_DB") or _default_db_path(_BACKEND_DIR.parent, STARTUP_NOTES)
NASS_API_KEY = os.environ.get("NASS_API_KEY", "").strip() or None
FAS_API_KEY = os.environ.get("FAS_API_KEY", "").strip() or None

# Shared secret for POST /api/refresh/{source} (sent as header X-Admin-Token).
# Unset ⇒ the endpoint stays dev-open: loopback-only, with a startup warning.
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "").strip() or None

# Trust X-Forwarded-For when resolving client IPs (credential throttle scopes +
# auth logs). Default false = direct socket peer. See .env.example for both
# failure modes; the spoofing trade-off is commented at auth._client_ip.
TRUST_PROXY = os.environ.get("TRUST_PROXY", "").strip().lower() in ("1", "true", "yes")
PORT = int(_env("SHEAF_PORT", "GRAINFLOW_PORT", "8000"))
CORS_ORIGINS = [
    o.strip() for o in _env(
        "SHEAF_CORS", "GRAINFLOW_CORS", "http://localhost:4173,http://127.0.0.1:4173"
    ).split(",") if o.strip()
]

# Public label for the whole feed, surfaced at /api/health and in the UI badge.
FEED_MODE = "delayed-unofficial"
