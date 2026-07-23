"""Price alerts (Pro) — the client evaluates crossings on its fast tape and
PATCHes the outcome; the server persists and enforces ownership, the Pro tier,
and the per-user cap. Mirrors auth.py style: stdlib + FastAPI, db.connect()
context manager, camelCase JSON out.

Endpoints (prefix /api/alerts): GET list, POST create, PATCH {id} trigger/
rearm, DELETE {id}. Every endpoint 403s for non-Pro users (server-side gate —
the client mirrors it by not loading alerts for free tiers).
"""
import math

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

from .. import db
from ..auth import _bearer, _effective_tier, _user_for_token
from ..symbols import YAHOO

router = APIRouter(prefix="/api/alerts")
MAX_ALERTS = 20


class AlertCreate(BaseModel):
    symbol: str
    op: str            # 'above' | 'below'
    threshold: float


class AlertPatch(BaseModel):
    action: str        # 'trigger' | 'rearm'


def _auth(conn, authorization):
    """Authed user row, gated to the Pro tier (alerts are a Pro feature). The
    gate reads the EFFECTIVE tier, so Desk/Enterprise org members qualify."""
    row = _user_for_token(conn, _bearer(authorization))
    if _effective_tier(row) != "pro":
        raise HTTPException(403, "price alerts are a Pro feature")
    return row


def _row_out(r):
    return {
        "id": r["id"],
        "symbol": r["symbol"],
        "op": r["op"],
        "threshold": r["threshold"],
        "active": bool(r["active"]),
        "createdAt": r["created_at"],
        "triggeredAt": r["triggered_at"],
    }


@router.get("")
def list_alerts(authorization: str = Header(default=None)):
    with db.connect() as conn:
        user = _auth(conn, authorization)
        rows = conn.execute(
            "SELECT * FROM alerts WHERE user_id = ? ORDER BY active DESC, id DESC",
            (user["id"],),
        ).fetchall()
    return {"alerts": [_row_out(r) for r in rows]}


@router.post("", status_code=201)
def create_alert(body: AlertCreate, authorization: str = Header(default=None)):
    if body.op not in ("above", "below"):
        raise HTTPException(422, "op must be 'above' or 'below'")
    symbol = body.symbol.upper()
    if symbol not in YAHOO:
        raise HTTPException(422, "unknown symbol")
    if not math.isfinite(body.threshold):
        raise HTTPException(422, "threshold must be a finite number")
    with db.connect() as conn:
        user = _auth(conn, authorization)
        # COUNT(*) not COUNT(active): triggered alerts still occupy the bell
        # list until deleted — the cap is the list size the upgrade page sells.
        n = conn.execute(
            "SELECT COUNT(*) FROM alerts WHERE user_id = ?", (user["id"],)
        ).fetchone()[0]
        if n >= MAX_ALERTS:
            raise HTTPException(409, "alert limit reached")
        cur = conn.execute(
            "INSERT INTO alerts (user_id, symbol, op, threshold, active, created_at, triggered_at) "
            "VALUES (?, ?, ?, ?, 1, ?, NULL)",
            (user["id"], symbol, body.op, body.threshold, db.now_iso()),
        )
        row = conn.execute("SELECT * FROM alerts WHERE id = ?", (cur.lastrowid,)).fetchone()
    return _row_out(row)


@router.patch("/{alert_id}")
def patch_alert(alert_id: int, body: AlertPatch, authorization: str = Header(default=None)):
    if body.action not in ("trigger", "rearm"):
        raise HTTPException(422, "action must be 'trigger' or 'rearm'")
    with db.connect() as conn:
        user = _auth(conn, authorization)
        row = conn.execute(
            "SELECT id FROM alerts WHERE id = ? AND user_id = ?",
            (alert_id, user["id"]),
        ).fetchone()
        if not row:
            raise HTTPException(404, "alert not found")
        if body.action == "trigger":
            conn.execute(
                "UPDATE alerts SET active = 0, triggered_at = ? WHERE id = ?",
                (db.now_iso(), alert_id),
            )
        else:
            conn.execute(
                "UPDATE alerts SET active = 1, triggered_at = NULL WHERE id = ?",
                (alert_id,),
            )
        updated = conn.execute("SELECT * FROM alerts WHERE id = ?", (alert_id,)).fetchone()
    return _row_out(updated)


@router.delete("/{alert_id}")
def delete_alert(alert_id: int, authorization: str = Header(default=None)):
    with db.connect() as conn:
        user = _auth(conn, authorization)
        row = conn.execute(
            "SELECT id FROM alerts WHERE id = ? AND user_id = ?",
            (alert_id, user["id"]),
        ).fetchone()
        if not row:
            raise HTTPException(404, "alert not found")
        conn.execute("DELETE FROM alerts WHERE id = ?", (alert_id,))
    return {"ok": True}
