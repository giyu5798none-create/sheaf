"""Organizations — Desk/Enterprise orgs, members/roles, invite codes, shared
watchlists and desk templates (Phase 5A).

One org per user (org_members.user_id is the PK). Effective tier is COMPUTED
from the org plan (see auth._effective_tier), never stored on users.tier.

Mirrors the house style (alerts.py / watchlists.py / prefs.py): stdlib +
FastAPI, db.connect() context manager, camelCase JSON out. The router prefix
and name stay put — main.py already includes it.

Error contract:
    401  dead/missing session (via _user_for_token / _bearer)
    403  role too low / entitlement
    404  unknown row · not in an org · UNIFORM copy for any bad invite code
    409  conflicts: already in an org, seats full, caps, last-owner, dup name
    413  desk blob over 64 KB
    422  validation
    429  per-IP rate limit (POST /join only, shared with the auth bucket)
"""
import json
import secrets
from datetime import timedelta
from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

from .. import db
from ..auth import (_bearer, _effective_tier, _mask_email, _now, _throttle_take,
                    _user_for_token)
from ..symbols import YAHOO

router = APIRouter(prefix="/api/orgs", tags=["orgs"])

# Role ordering for min-role gates. Higher rank ⇒ more authority.
_RANK = {"member": 0, "admin": 1, "owner": 2}

MAX_ORG_WATCHLIST = 60     # mirrors the personal cap (above the 52-contract universe)
MAX_ORG_DESKS = 20         # published templates per org
_MAX_DESK_BYTES = 64 * 1024
_INVITE_MAX_USES = (1, 100)     # clamp range, default 10
_INVITE_EXPIRES_DAYS = (1, 30)  # clamp range, default 14


# ---------- request bodies ----------
class OrgCreate(BaseModel):
    name: str


class OrgRename(BaseModel):
    name: str


class RoleUpdate(BaseModel):
    role: str


class InviteCreate(BaseModel):
    role: Optional[str] = None
    maxUses: Optional[int] = None
    expiresDays: Optional[int] = None


class JoinBody(BaseModel):
    code: str


class DeskCreate(BaseModel):
    name: str
    desk: Any


# ---------- helpers ----------
def _member(conn, authorization, min_role=None):
    """Authed caller's membership row (from the universal JOIN); 404 if not in
    an org, 403 if below min_role."""
    row = _user_for_token(conn, _bearer(authorization))
    if row["org_id"] is None:
        raise HTTPException(404, "not in an organization")
    if min_role and _RANK[row["org_role"]] < _RANK[min_role]:
        raise HTTPException(403, "insufficient role for this action")
    return row


def _clean_name(name):
    n = (name or "").strip()
    if not n or len(n) > 60:
        raise HTTPException(422, "name must be 1–60 characters")
    return n


def _clamp(value, lo, hi, default):
    if value is None:
        return default
    try:
        value = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, value))


def _who(uid, display_name, email):
    """Human label for a possibly-departed member; NULL author → 'former member'."""
    if uid is None or email is None:
        return "former member"
    return display_name or _mask_email(email)


def _widget_count(blob):
    """Widgets in a published desk blob ({v,seq,widgets:[...]}); 0 if unparseable."""
    try:
        data = json.loads(blob)
    except (TypeError, ValueError):
        return 0
    widgets = data.get("widgets") if isinstance(data, dict) else None
    return len(widgets) if isinstance(widgets, list) else 0


def _org_view(conn, org_id, role):
    """The GET "" org shape for a given caller role."""
    o = conn.execute(
        "SELECT id, name, plan, seat_limit, created_at, sso_provider FROM orgs WHERE id = ?",
        (org_id,),
    ).fetchone()
    count = conn.execute(
        "SELECT COUNT(*) FROM org_members WHERE org_id = ?", (org_id,)
    ).fetchone()[0]
    return {
        "id": o["id"],
        "name": o["name"],
        "plan": o["plan"],
        "seatLimit": o["seat_limit"],
        "role": role,
        "memberCount": count,
        "createdAt": o["created_at"],
        "ssoProvider": o["sso_provider"],
    }


def _members_out(conn, org_id):
    rows = conn.execute(
        "SELECT m.user_id, m.role, m.joined_at, u.email, u.display_name "
        "FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? "
        "ORDER BY CASE m.role WHEN 'owner' THEN 2 WHEN 'admin' THEN 1 ELSE 0 END DESC, "
        "m.joined_at",
        (org_id,),
    ).fetchall()
    return [{
        "userId": r["user_id"],
        "email": r["email"],
        "displayName": r["display_name"],
        "role": r["role"],
        "joinedAt": r["joined_at"],
    } for r in rows]


def _invite_out(r):
    return {
        "code": r["code"],
        "role": r["role"],
        "maxUses": r["max_uses"],
        "useCount": r["use_count"],
        "createdAt": r["created_at"],
        "expiresAt": r["expires_at"],
        "revoked": bool(r["revoked"]),
    }


def _watch(conn, org_id):
    rows = conn.execute(
        "SELECT w.symbol, w.created_at, w.added_by, u.display_name, u.email "
        "FROM org_watchlists w LEFT JOIN users u ON u.id = w.added_by "
        "WHERE w.org_id = ? ORDER BY w.created_at, w.symbol",
        (org_id,),
    ).fetchall()
    symbols = [r["symbol"] for r in rows]
    items = [{
        "symbol": r["symbol"],
        "addedBy": _who(r["added_by"], r["display_name"], r["email"]),
        "createdAt": r["created_at"],
    } for r in rows]
    return symbols, items


# ---------- org lifecycle ----------
@router.post("", status_code=201)
def create_org(body: OrgCreate, authorization: str = Header(default=None)):
    name = _clean_name(body.name)
    with db.connect() as conn:
        row = _user_for_token(conn, _bearer(authorization))
        if row["org_id"] is not None:
            raise HTTPException(409, "you're already in an organization")
        now = db.now_iso()
        cur = conn.execute(
            "INSERT INTO orgs (name, plan, seat_limit, created_at) VALUES (?, 'desk', 5, ?)",
            (name, now),
        )
        org_id = cur.lastrowid
        conn.execute(
            "INSERT INTO org_members (user_id, org_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
            (row["id"], org_id, now),
        )
        return {"org": _org_view(conn, org_id, "owner")}


@router.get("")
def get_org(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        return {"org": _org_view(conn, row["org_id"], row["org_role"])}


@router.patch("")
def rename_org(body: OrgRename, authorization: str = Header(default=None)):
    name = _clean_name(body.name)
    with db.connect() as conn:
        row = _member(conn, authorization, "admin")
        conn.execute("UPDATE orgs SET name = ? WHERE id = ?", (name, row["org_id"]))
        return {"org": _org_view(conn, row["org_id"], row["org_role"])}


@router.delete("")
def delete_org(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization, "owner")
        count = conn.execute(
            "SELECT COUNT(*) FROM org_members WHERE org_id = ?", (row["org_id"],)
        ).fetchone()[0]
        if count > 1:
            raise HTTPException(409, "remove members first")
        conn.execute("DELETE FROM orgs WHERE id = ?", (row["org_id"],))  # cascades membership
    return {"ok": True}


# ---------- members ----------
@router.get("/members")
def list_members(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        return {"members": _members_out(conn, row["org_id"])}


@router.patch("/members/{user_id}")
def set_member_role(user_id: int, body: RoleUpdate, authorization: str = Header(default=None)):
    role = body.role
    if role not in ("owner", "admin", "member"):
        raise HTTPException(422, "role must be 'owner', 'admin' or 'member'")
    with db.connect() as conn:
        row = _member(conn, authorization, "owner")
        target = conn.execute(
            "SELECT user_id, role FROM org_members WHERE user_id = ? AND org_id = ?",
            (user_id, row["org_id"]),
        ).fetchone()
        if not target:
            raise HTTPException(404, "not a member of this organization")
        if user_id == row["id"]:
            raise HTTPException(409, "transfer ownership to another member to change your own role")
        if role == "owner":
            # Atomic ownership transfer: target → owner, caller → admin.
            conn.execute(
                "UPDATE org_members SET role = 'owner' WHERE user_id = ? AND org_id = ?",
                (user_id, row["org_id"]),
            )
            conn.execute(
                "UPDATE org_members SET role = 'admin' WHERE user_id = ? AND org_id = ?",
                (row["id"], row["org_id"]),
            )
        else:
            conn.execute(
                "UPDATE org_members SET role = ? WHERE user_id = ? AND org_id = ?",
                (role, user_id, row["org_id"]),
            )
        return {"members": _members_out(conn, row["org_id"])}


@router.delete("/members/{user_id}")
def remove_member(user_id: int, authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization, "admin")
        target = conn.execute(
            "SELECT user_id, role FROM org_members WHERE user_id = ? AND org_id = ?",
            (user_id, row["org_id"]),
        ).fetchone()
        if not target:
            raise HTTPException(404, "not a member of this organization")
        if user_id == row["id"]:
            raise HTTPException(409, "use leave to remove yourself")
        # Admins may only remove plain members; owners may remove anyone but self.
        if row["org_role"] == "admin" and target["role"] != "member":
            raise HTTPException(403, "admins can only remove members")
        conn.execute(
            "DELETE FROM org_members WHERE user_id = ? AND org_id = ?",
            (user_id, row["org_id"]),
        )
        return {"members": _members_out(conn, row["org_id"])}


@router.post("/leave")
def leave_org(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        if row["org_role"] == "owner":
            raise HTTPException(409, "transfer ownership first, or delete the organization")
        conn.execute("DELETE FROM org_members WHERE user_id = ?", (row["id"],))
    return {"ok": True}


# ---------- invites ----------
@router.get("/invites")
def list_invites(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization, "admin")
        rows = conn.execute(
            "SELECT * FROM org_invites WHERE org_id = ? ORDER BY created_at DESC",
            (row["org_id"],),
        ).fetchall()
        return {"invites": [_invite_out(r) for r in rows]}


@router.post("/invites", status_code=201)
def create_invite(body: InviteCreate, authorization: str = Header(default=None)):
    role = body.role or "member"
    if role not in ("admin", "member"):
        raise HTTPException(422, "invite role must be 'admin' or 'member'")
    with db.connect() as conn:
        row = _member(conn, authorization, "admin")
        if role == "admin" and row["org_role"] != "owner":
            raise HTTPException(403, "only the owner can mint admin invites")
        max_uses = _clamp(body.maxUses, _INVITE_MAX_USES[0], _INVITE_MAX_USES[1], 10)
        days = _clamp(body.expiresDays, _INVITE_EXPIRES_DAYS[0], _INVITE_EXPIRES_DAYS[1], 14)
        now = _now()
        code = secrets.token_urlsafe(24)
        conn.execute(
            "INSERT INTO org_invites (code, org_id, role, created_by, created_at, expires_at, "
            "max_uses, use_count, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)",
            (code, row["org_id"], role, row["id"], now.isoformat(timespec="seconds"),
             (now + timedelta(days=days)).isoformat(timespec="seconds"), max_uses),
        )
        inv = conn.execute("SELECT * FROM org_invites WHERE code = ?", (code,)).fetchone()
        return {"invite": _invite_out(inv)}


@router.delete("/invites/{code}")
def revoke_invite(code: str, authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization, "admin")
        inv = conn.execute(
            "SELECT code FROM org_invites WHERE code = ? AND org_id = ?",
            (code, row["org_id"]),
        ).fetchone()
        if not inv:
            raise HTTPException(404, "unknown invite code")
        conn.execute("UPDATE org_invites SET revoked = 1 WHERE code = ?", (code,))
    return {"ok": True}


@router.post("/join")
def join_org(body: JoinBody, request: Request, authorization: str = Header(default=None)):
    # Per-client attempt budget (C6 durable throttle, own join: scope — no
    # longer sharing login's bucket, whose counts are now failures-only):
    # join is anonymous-code redemption, so every attempt spends budget.
    _throttle_take(request, "join")
    code = (body.code or "").strip()
    with db.connect() as conn:
        # Serialize concurrent redemptions of the same code under a write lock:
        # sqlite3's default deferred isolation makes the seat/use_count guards
        # below lock-free reads, so two simultaneous joins could each pass the
        # checks and both INSERT — overrunning seat_limit / max_uses (paid-seat
        # bypass). BEGIN IMMEDIATE takes the RESERVED lock up front (no txn is
        # open yet, so no double-BEGIN); a racing join blocks on busy_timeout
        # and then re-reads the now-updated counts. Safe because join is rare.
        conn.execute("BEGIN IMMEDIATE")
        row = _user_for_token(conn, _bearer(authorization))
        if row["org_id"] is not None:
            raise HTTPException(409, "you're already in an organization")
        now = db.now_iso()
        inv = conn.execute("SELECT * FROM org_invites WHERE code = ?", (code,)).fetchone()
        # Uniform 404 for every unusable code so redemption can't probe org state.
        if (not inv or inv["revoked"] or inv["expires_at"] < now
                or inv["use_count"] >= inv["max_uses"]):
            raise HTTPException(404, "invalid or expired invite code")
        org = conn.execute(
            "SELECT id, seat_limit FROM orgs WHERE id = ?", (inv["org_id"],)
        ).fetchone()
        if not org:
            raise HTTPException(404, "invalid or expired invite code")
        count = conn.execute(
            "SELECT COUNT(*) FROM org_members WHERE org_id = ?", (inv["org_id"],)
        ).fetchone()[0]
        if count >= org["seat_limit"]:
            raise HTTPException(409, f"no seats left ({count} of {org['seat_limit']} used)")
        conn.execute(
            "INSERT INTO org_members (user_id, org_id, role, joined_at) VALUES (?, ?, ?, ?)",
            (row["id"], inv["org_id"], inv["role"], now),
        )
        # Self-checking increment (defense-in-depth beyond the write lock): only
        # claims a use if the invite is still valid AND under its cap.
        claimed = conn.execute(
            "UPDATE org_invites SET use_count = use_count + 1 "
            "WHERE code = ? AND revoked = 0 AND expires_at >= ? AND use_count < max_uses",
            (code, now),
        )
        if claimed.rowcount != 1:
            raise HTTPException(404, "invalid or expired invite code")
        newrow = _user_for_token(conn, _bearer(authorization))
        return {"org": _org_view(conn, newrow["org_id"], newrow["org_role"]),
                "effectiveTier": _effective_tier(newrow)}


# ---------- shared watchlist (separate store from personal) ----------
@router.get("/watchlist")
def list_org_watchlist(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        symbols, items = _watch(conn, row["org_id"])
        return {"symbols": symbols, "items": items}


@router.put("/watchlist/{symbol}")
@router.post("/watchlist/{symbol}")  # CORS-safe alias for the browser client
def star_org_symbol(symbol: str, authorization: str = Header(default=None)):
    sym = symbol.upper()
    if sym not in YAHOO:
        raise HTTPException(422, "unknown symbol")
    with db.connect() as conn:
        row = _member(conn, authorization)
        exists = conn.execute(
            "SELECT 1 FROM org_watchlists WHERE org_id = ? AND symbol = ?",
            (row["org_id"], sym),
        ).fetchone()
        if not exists:
            n = conn.execute(
                "SELECT COUNT(*) FROM org_watchlists WHERE org_id = ?", (row["org_id"],)
            ).fetchone()[0]
            if n >= MAX_ORG_WATCHLIST:
                raise HTTPException(409, f"watchlist limit reached ({MAX_ORG_WATCHLIST})")
            conn.execute(
                "INSERT INTO org_watchlists (org_id, symbol, added_by, created_at) "
                "VALUES (?, ?, ?, ?)",
                (row["org_id"], sym, row["id"], db.now_iso()),
            )
        symbols, _ = _watch(conn, row["org_id"])
        return {"symbols": symbols}


@router.delete("/watchlist/{symbol}")
def unstar_org_symbol(symbol: str, authorization: str = Header(default=None)):
    sym = symbol.upper()
    with db.connect() as conn:
        row = _member(conn, authorization)
        conn.execute(
            "DELETE FROM org_watchlists WHERE org_id = ? AND symbol = ?",
            (row["org_id"], sym),
        )
        symbols, _ = _watch(conn, row["org_id"])
        return {"symbols": symbols}


# ---------- desk templates ----------
@router.get("/desks")
def list_desks(authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        rows = conn.execute(
            "SELECT d.id, d.name, d.desk_json, d.updated_at, d.created_by, "
            "u.display_name, u.email FROM org_desks d LEFT JOIN users u ON u.id = d.created_by "
            "WHERE d.org_id = ? ORDER BY d.updated_at DESC, d.id DESC",
            (row["org_id"],),
        ).fetchall()
        return {"desks": [{
            "id": r["id"],
            "name": r["name"],
            "createdBy": _who(r["created_by"], r["display_name"], r["email"]),
            "updatedAt": r["updated_at"],
            "widgetCount": _widget_count(r["desk_json"]),
        } for r in rows]}


@router.get("/desks/{desk_id}")
def get_desk(desk_id: int, authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        d = conn.execute(
            "SELECT id, name, desk_json FROM org_desks WHERE id = ? AND org_id = ?",
            (desk_id, row["org_id"]),
        ).fetchone()
        if not d:
            raise HTTPException(404, "template not found")
        try:
            desk = json.loads(d["desk_json"])
        except ValueError:  # surface the raw blob rather than 500 on a corrupt row
            desk = d["desk_json"]
        return {"id": d["id"], "name": d["name"], "desk": desk}


@router.post("/desks", status_code=201)
def create_desk(body: DeskCreate, authorization: str = Header(default=None)):
    name = _clean_name(body.name)
    blob = json.dumps(body.desk, ensure_ascii=False, separators=(",", ":"))
    if len(blob.encode("utf-8")) > _MAX_DESK_BYTES:
        raise HTTPException(413, "desk template too large (64 KB max)")
    with db.connect() as conn:
        row = _member(conn, authorization)
        dup = conn.execute(
            "SELECT 1 FROM org_desks WHERE org_id = ? AND name = ?",
            (row["org_id"], name),
        ).fetchone()
        if dup:
            raise HTTPException(409, "a template with this name exists — delete it or pick another name")
        n = conn.execute(
            "SELECT COUNT(*) FROM org_desks WHERE org_id = ?", (row["org_id"],)
        ).fetchone()[0]
        if n >= MAX_ORG_DESKS:
            raise HTTPException(409, f"template limit reached ({MAX_ORG_DESKS})")
        now = db.now_iso()
        cur = conn.execute(
            "INSERT INTO org_desks (org_id, name, desk_json, created_by, updated_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (row["org_id"], name, blob, row["id"], now),
        )
        return {
            "id": cur.lastrowid,
            "name": name,
            "createdBy": row["display_name"] or _mask_email(row["email"]),
            "updatedAt": now,
            "widgetCount": _widget_count(blob),
        }


@router.delete("/desks/{desk_id}")
def delete_desk(desk_id: int, authorization: str = Header(default=None)):
    with db.connect() as conn:
        row = _member(conn, authorization)
        d = conn.execute(
            "SELECT id, created_by FROM org_desks WHERE id = ? AND org_id = ?",
            (desk_id, row["org_id"]),
        ).fetchone()
        if not d:
            raise HTTPException(404, "template not found")
        # Author may delete their own; admins+ may delete anyone's.
        if d["created_by"] != row["id"] and _RANK[row["org_role"]] < _RANK["admin"]:
            raise HTTPException(403, "only the author or an admin can delete this template")
        conn.execute("DELETE FROM org_desks WHERE id = ?", (desk_id,))
    return {"ok": True}
