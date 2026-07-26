"""First-party product telemetry (F5) — POST /api/telemetry.

Endpoint (prefix /api/telemetry): POST "" takes a batch
{session, events:[{name, props?, t}]} and stores the events it recognises.

Three properties define this module, and each one is a deliberate constraint:

1. It NEVER 4xxs. A rejected batch is a broken app — the client fires and
   forgets on a page it is about to leave, and an error there would surface as
   a console error, a retry storm, or a blocked unload. Garbage is dropped
   silently and the response is always 200 {"ok": true, "stored": n}. That
   rules out a pydantic body model (auto-422 on malformed JSON) and the
   auth.py throttle (raises 429), so the body is read raw and parsed by hand
   — the same shape as billing.py's webhook, for the same reason.
2. It collects the MINIMUM. Event names come from ALLOWED below and prop keys
   from that event's own set; everything else is dropped rather than stored
   "just in case". Timestamps are the server's — the client sends `t` and we
   ignore it, so no browser writes history.
3. No IP and no user agent. Not stored, not logged, not read: there is no
   request.client access and no user-agent header anywhere in this file, which
   makes the promise in README.md's Telemetry section grep-verifiable. The
   throttle would have broken it too (its scopes are keyed by client IP) — the
   abuse bound here is the size caps below plus 90-day retention.

Attribution is best-effort by the same logic: optional_account returns the
account for any valid bearer and None for anything else, so a stale token
yields an anonymous event instead of an error.
"""
import json
import logging
import math
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Request

from .. import db
from ..auth import optional_account

log = logging.getLogger("sheaf.telemetry")
router = APIRouter(prefix="/api/telemetry", tags=["telemetry"])

MAX_EVENTS = 25          # per batch; the client sends at most this many
MAX_BODY = 32 * 1024     # bytes; a conforming batch is ~2-4 KB
MAX_STR = 120            # per string prop value
MAX_PROPS = 8            # per event; no allowlist below is near this
RETENTION_DAYS = 90

# Random per-tab id (crypto.randomUUID, or a base36 fallback) — never a token.
_SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

# Event name -> allowed prop keys. This dict IS the event allowlist: the keys
# are the only names that store. README.md's "Telemetry (what we collect)"
# section lists the same names and test_telemetry.py asserts the two stay
# identical — the same reciprocal discipline as schema.sql <-> KNOWN_TABLES.
ALLOWED = {
    "page_view":      frozenset({"route", "view"}),       # view: landing|dashboard (home only)
    "star_add":       frozenset({"symbol", "scope"}),     # scope: personal|org
    "alert_create":   frozenset({"symbol"}),
    "paywall_view":   frozenset({"feature", "surface"}),  # surface: dialog|teaser
    "paywall_cta":    frozenset({"feature", "surface"}),
    "trial_start":    frozenset({"surface"}),             # surface: dialog|page
    "radar_view":     frozenset({"root"}),
    "radar_pin":      frozenset({"root"}),
    "flip_feed_view": frozenset({"count"}),
    "checkout_start": frozenset({"plan"}),                # plan: monthly|annual
    # 11th event, beyond the review's ten: it retires the TODO(F5) hook in
    # frontend/src/errwatch.js and is how "the badge stayed honest" becomes
    # measurable. Message/source are truncated client-side and again here.
    "client_error":   frozenset({"message", "source", "count"}),
}


def _clean_props(name, props):
    """Keep only this event's allowlisted keys, with scalar values in bounds.
    Anything else — unknown key, list, dict, None, non-finite float — is
    dropped. Never raises: callers are handling a batch, not one value."""
    if not isinstance(props, dict):
        return {}
    allowed = ALLOWED[name]
    out = {}
    for key, value in props.items():
        if key not in allowed or len(out) >= MAX_PROPS:
            continue
        if isinstance(value, bool) or isinstance(value, int):
            out[key] = value
        elif isinstance(value, float):
            if math.isfinite(value):
                out[key] = value
        elif isinstance(value, str):
            out[key] = value[:MAX_STR]
    return out


def _clean_event(item):
    """(name, props_json) for a storable event, else None. The client's `t` is
    read past deliberately — see the module docstring."""
    if not isinstance(item, dict):
        return None
    name = item.get("name")
    if not isinstance(name, str) or name not in ALLOWED:
        return None
    props = _clean_props(name, item.get("props"))
    return name, json.dumps(props, ensure_ascii=False, separators=(",", ":"))


@router.post("")
async def ingest(request: Request, user=Depends(optional_account)):
    """Store an allowlisted batch. Always 200 — see the module docstring."""
    try:
        raw = await request.body()
        if len(raw) > MAX_BODY:
            return {"ok": True, "stored": 0}
        data = json.loads(raw)
        if not isinstance(data, dict):
            return {"ok": True, "stored": 0}
        session = data.get("session")
        items = data.get("events")
        if not isinstance(session, str) or not _SESSION_RE.fullmatch(session):
            return {"ok": True, "stored": 0}
        if not isinstance(items, list):
            return {"ok": True, "stored": 0}
        now = db.now_iso()
        uid = user["id"] if user is not None else None
        rows = []
        # Over-cap batches keep their FIRST events rather than dropping the
        # whole delivery: a conforming client never exceeds MAX_EVENTS, and
        # when something does, the earliest events are the ones a funnel wants.
        for item in items[:MAX_EVENTS]:
            cleaned = _clean_event(item)
            if cleaned:
                rows.append((now, uid, session, cleaned[0], cleaned[1]))
        if rows:
            with db.connect() as conn:
                conn.executemany(
                    "INSERT INTO events (ts, user_id, session_hash, name, props) "
                    "VALUES (?, ?, ?, ?, ?)",
                    rows,
                )
        return {"ok": True, "stored": len(rows)}
    except (ValueError, TypeError, AttributeError):
        return {"ok": True, "stored": 0}   # malformed JSON, or a shape we don't take
    except Exception:
        # A DB hiccup is ours, not the caller's. Log the fault, never the body.
        log.warning("telemetry batch not stored", exc_info=True)
        return {"ok": True, "stored": 0}


def purge_old_events(days=RETENTION_DAYS):
    """Drop events past the retention window. Returns the row count (the
    sessions_cleanup job runs this daily; see scheduler._sessions_job)."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")
    with db.connect() as conn:
        return conn.execute("DELETE FROM events WHERE ts < ?", (cutoff,)).rowcount
