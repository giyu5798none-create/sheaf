"""Environment configuration. Reads .env (via python-dotenv) then os.environ,
with sensible dev defaults. The DB defaults to sitting one level above the app
dir, so when the app runs from the scratchpad mirror the SQLite file lands in
the scratchpad automatically (never on the TCC-restricted Desktop)."""
import os
from pathlib import Path
from urllib.parse import urlsplit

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

# Skip the ingestion scheduler entirely. D1's suite sets it (no test may touch
# the network); a deployment sets it on workers that should never ingest,
# rather than starting them and letting them lose the G1 lock race.
# GF_DISABLE_SCHEDULER is the ORIGINAL spelling and stays a first-class alias,
# not a deprecated one — it predates the SHEAF_* convention (same call as the
# frontend's gf: event prefix, which E3 also kept) and D1's conftest sets it,
# so it resolves silently with no rename note.
DISABLE_SCHEDULER = (os.environ.get("SHEAF_DISABLE_SCHEDULER", "").strip()
                     or os.environ.get("GF_DISABLE_SCHEDULER", "").strip()) == "1"
PORT = int(_env("SHEAF_PORT", "GRAINFLOW_PORT", "8000"))


class ConfigError(RuntimeError):
    """A misconfiguration the process must not start with.

    Raised at import, so uvicorn exits instead of coming up in a state that
    fails silently later — the whole point of the G3 pass is that a bad
    deployment says so at boot rather than at the first browser request.
    """


def _parse_origins(raw, var="SHEAF_CORS", notes=None):
    """Comma list -> exact CORS origins, rejecting anything a browser will
    never match.

    Starlette's CORSMiddleware compares the request's `Origin` header to this
    list by EXACT STRING. Browsers send a bare `scheme://host[:port]` — no
    trailing slash, host lowercased — so `https://sheaf.example/` in the
    config matches nothing, and the failure mode is every cross-origin request
    in production being refused with nothing logged anywhere. Each rule below
    exists because it turns one of those silent deployment mistakes into a
    boot-time error.
    """
    notes = STARTUP_NOTES if notes is None else notes
    entries = [o.strip() for o in raw.split(",") if o.strip()]
    if not entries:
        raise ConfigError(f"{var} is empty — set it to the origin(s) the browser app is served from")

    origins, schemes = [], set()
    for entry in entries:
        if entry == "*":
            raise ConfigError(
                f"{var} contains '*' — this API answers with bearer-authenticated data, "
                "so origins must be listed explicitly"
            )
        parts = urlsplit(entry)
        if parts.scheme not in ("http", "https"):
            raise ConfigError(
                f"{var} entry {entry!r} must start with http:// or https:// "
                "(an Origin header is always scheme://host[:port])"
            )
        if not parts.netloc:
            raise ConfigError(f"{var} entry {entry!r} has no host")
        extra = [n for n, v in (("path", parts.path), ("query", parts.query),
                                ("fragment", parts.fragment)) if v]
        if extra:
            raise ConfigError(
                f"{var} entry {entry!r} carries a {'/'.join(extra)} — an origin is "
                f"scheme://host[:port] only. Use {parts.scheme}://{parts.netloc} "
                "(even a trailing slash matches nothing)"
            )
        origin = f"{parts.scheme}://{parts.netloc.lower()}"
        if origin != entry:
            notes.append(f"{var}: normalised {entry} to {origin}")
        schemes.add(parts.scheme)
        if origin not in origins:
            origins.append(origin)

    if len(schemes) > 1:
        # A list carrying both schemes means dev config survived into a deploy
        # (or the reverse). Either way one half of it cannot work as intended,
        # so refuse rather than half-serve.
        raise ConfigError(
            f"{var} mixes http and https origins ({', '.join(origins)}) — a deployment is "
            "one or the other; drop the leftovers from the other environment"
        )
    return origins


CORS_ORIGINS = _parse_origins(
    _env("SHEAF_CORS", "GRAINFLOW_CORS", "http://localhost:4173,http://127.0.0.1:4173")
)

# An https deployment necessarily terminates TLS at a proxy, which is exactly
# the situation TRUST_PROXY exists for. Not fatal — the app works either way —
# but silently collective throttling is worth one line at boot.
if all(o.startswith("https://") for o in CORS_ORIGINS) and not TRUST_PROXY:
    STARTUP_NOTES.append(
        "SHEAF_CORS is https but TRUST_PROXY is unset — behind a TLS-terminating proxy every "
        "client resolves to the proxy's address (login throttles apply collectively) and HSTS "
        "is not emitted. Set TRUST_PROXY=1 once the proxy OVERWRITES X-Forwarded-For (docs/deploy.md)"
    )

# Where the browser app is served from — Stripe sends the customer back here
# after Checkout / the billing portal. Defaults to the first CORS origin, which
# is the same "where the frontend lives" answer expressed once; set it
# explicitly in any deployment where the two legitimately differ.
APP_ORIGIN = _env("SHEAF_APP_ORIGIN", default=(CORS_ORIGINS[0] if CORS_ORIGINS else "http://localhost:4173")).rstrip("/")

# --- Stripe (F4) -----------------------------------------------------------
# All four are required together: a half-configured billing surface is worse
# than none (a checkout that 500s after the customer commits). Unset ⇒ the
# whole billing surface degrades to the no-card trial and the app runs exactly
# as it did before — same keyless principle as NASS_API_KEY / FAS_API_KEY.
STRIPE_SECRET_KEY = os.environ.get("STRIPE_SECRET_KEY", "").strip() or None
STRIPE_WEBHOOK_SECRET = os.environ.get("STRIPE_WEBHOOK_SECRET", "").strip() or None
STRIPE_PRICE_MONTHLY = os.environ.get("STRIPE_PRICE_MONTHLY", "").strip() or None
STRIPE_PRICE_ANNUAL = os.environ.get("STRIPE_PRICE_ANNUAL", "").strip() or None

_STRIPE_VARS = {
    "STRIPE_SECRET_KEY": STRIPE_SECRET_KEY, "STRIPE_WEBHOOK_SECRET": STRIPE_WEBHOOK_SECRET,
    "STRIPE_PRICE_MONTHLY": STRIPE_PRICE_MONTHLY, "STRIPE_PRICE_ANNUAL": STRIPE_PRICE_ANNUAL,
}
STRIPE_CONFIGURED = all(_STRIPE_VARS.values())
if not STRIPE_CONFIGURED and any(_STRIPE_VARS.values()):
    # Partial config is a deployment mistake, not a mode — say so loudly and
    # treat it as unset rather than letting checkout fail mid-purchase.
    STARTUP_NOTES.append(
        "Stripe is only partially configured (missing: "
        + ", ".join(n for n, v in _STRIPE_VARS.items() if not v)
        + ") — billing stays OFF and the app runs trial-only"
    )

# APP_ORIGIN is where Stripe returns a customer after Checkout. It falls back
# to the first CORS origin, which on a same-origin deployment nobody had to
# think about CORS for is still the DEV default — and then a real payment ends
# at a page on the customer's own machine. Not fatal: testing billing locally
# against `stripe listen` is a legitimate loopback setup (backend/README.md).
if STRIPE_CONFIGURED and urlsplit(APP_ORIGIN).hostname in ("localhost", "127.0.0.1", "::1"):
    STARTUP_NOTES.append(
        f"Stripe is configured but customers return to {APP_ORIGIN} — correct for local "
        "testing, wrong for a deployment. Set SHEAF_CORS (or SHEAF_APP_ORIGIN) to the "
        "public origin before taking real payments"
    )

# Public label for the whole feed, surfaced at /api/health and in the UI badge.
FEED_MODE = "delayed-unofficial"
