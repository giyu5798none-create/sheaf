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

# Default DB path: backend/../grainflow.db (i.e. inside grainflow/ or the mirror root)
_DEFAULT_DB = str((_BACKEND_DIR.parent / "grainflow.db").resolve())

DB_PATH = os.environ.get("GRAINFLOW_DB", _DEFAULT_DB)
NASS_API_KEY = os.environ.get("NASS_API_KEY", "").strip() or None
FAS_API_KEY = os.environ.get("FAS_API_KEY", "").strip() or None

# Shared secret for POST /api/refresh/{source} (sent as header X-Admin-Token).
# Unset ⇒ the endpoint stays dev-open: loopback-only, with a startup warning.
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "").strip() or None

# Trust X-Forwarded-For when resolving client IPs (credential throttle scopes +
# auth logs). Default false = direct socket peer. See .env.example for both
# failure modes; the spoofing trade-off is commented at auth._client_ip.
TRUST_PROXY = os.environ.get("TRUST_PROXY", "").strip().lower() in ("1", "true", "yes")
PORT = int(os.environ.get("GRAINFLOW_PORT", "8000"))
CORS_ORIGINS = [
    o.strip() for o in os.environ.get(
        "GRAINFLOW_CORS", "http://localhost:4173,http://127.0.0.1:4173"
    ).split(",") if o.strip()
]

# Public label for the whole feed, surfaced at /api/health and in the UI badge.
FEED_MODE = "delayed-unofficial"
