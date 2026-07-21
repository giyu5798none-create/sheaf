"""Per-user preference KV (My Space desk layout, future settings).

Endpoints (prefix /api/prefs): GET /{key}, PUT /{key}, DELETE /{key}.
Bearer-authed via the sessions table, ANY tier — prefs back cross-device sync
of user state, not a Pro gate (the router already Pro-gates My Space itself;
the KV stays generic for future settings). Values are arbitrary JSON, stored
serialized in user_prefs.value (TEXT); serialized values over 64 KB are
rejected 413 so one runaway blob can't bloat the DB. Keys are free-form but
constrained to a safe charset (^[a-z0-9_.-]{1,64}$ → 422 otherwise).
Mirrors alerts.py style: stdlib + FastAPI, db.connect() context manager,
camelCase JSON out.
"""
import json
import re
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from .. import db
from ..auth import _bearer, _user_for_token

router = APIRouter(prefix="/api/prefs", tags=["prefs"])

_KEY_RE = re.compile(r"^[a-z0-9_.-]{1,64}$")
_MAX_VALUE_BYTES = 64 * 1024


class PrefPut(BaseModel):
    value: Any  # any JSON shape; pydantic v2 keeps a bare Any field required


def _check_key(key):
    if not _KEY_RE.fullmatch(key):
        raise HTTPException(422, "invalid pref key (expected ^[a-z0-9_.-]{1,64}$)")


@router.get("/{key}")
def get_pref(key: str, authorization: str = Header(default=None)):
    _check_key(key)
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        row = conn.execute(
            "SELECT value, updated_at FROM user_prefs WHERE user_id = ? AND key = ?",
            (user["id"], key),
        ).fetchone()
    if not row:
        raise HTTPException(404, "pref not found")
    try:
        value = json.loads(row["value"])
    except ValueError:  # unparseable stored blob — surface raw rather than 500
        value = row["value"]
    return {"key": key, "value": value, "updatedAt": row["updated_at"]}


@router.put("/{key}")
def put_pref(key: str, body: PrefPut, authorization: str = Header(default=None)):
    _check_key(key)
    blob = json.dumps(body.value, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > _MAX_VALUE_BYTES:
        raise HTTPException(413, "pref value too large (64 KB max)")
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        now = db.now_iso()
        conn.execute(
            "INSERT INTO user_prefs (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, "
            "updated_at = excluded.updated_at",
            (user["id"], key, blob, now),
        )
    return {"key": key, "value": body.value, "updatedAt": now}


@router.delete("/{key}")
def delete_pref(key: str, authorization: str = Header(default=None)):
    """Idempotent — deleting an absent key still answers {"ok": true}."""
    _check_key(key)
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        conn.execute(
            "DELETE FROM user_prefs WHERE user_id = ? AND key = ?",
            (user["id"], key),
        )
    return {"ok": True}
