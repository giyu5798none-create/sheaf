"""Account auth — stdlib crypto only (pbkdf2_hmac + secrets + hmac), opaque
session tokens in SQLite (revocable logout, no key management). Only
sha256(token) is stored at rest (see _token_hash); sessions expire after
_SESSION_DAYS with a sliding refresh on use. Local demo
product: runs over plain HTTP on localhost; documented limitation.

Endpoints (prefix /api/auth): signup, login, me, logout, upgrade,
PATCH /profile, PATCH /password, GET /sessions, DELETE /sessions/{sid},
DELETE /sessions, DELETE /account.
Login returns an identical 401 body for unknown-email and wrong-password so
the endpoint doesn't leak which addresses have accounts; signup mirrors that
with a uniform 400 for any create failure (a distinct "already registered"
would reopen the same enumeration hole). Error contract for
the account-management endpoints: 401 = dead/missing session, 403 = wrong
password re-entry (deliberately distinct from session death so the frontend
can tell them apart), 422 = validation, 404 = unknown session id,
429 = per-IP rate limit on the two credential endpoints (10/min),
409 on /upgrade = trial already used (one per account) or already pro.
"""
import hashlib
import hmac
import logging
import re
import secrets
import sqlite3
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

from . import db

router = APIRouter(prefix="/api/auth")

# main.py's logging.basicConfig gives app loggers a stdout handler at INFO
# (uvicorn's own loggers keep their handlers; they don't propagate to root).
log = logging.getLogger("grainflow.auth")

# C4: OWASP-recommended PBKDF2-SHA256 cost. Each row remembers the cost its
# hash was made at (users.pw_iters); login transparently re-hashes any row
# below current, so bumping this constant upgrades accounts one login at a
# time — no resets, no forced action.
_PBKDF2_ITERS = 600_000
_SESSION_DAYS = 30
_TRIAL_DAYS = 14
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _client_ip(request):
    return request.client.host if request and request.client else "?"


def _mask_email(email):
    """a***@example.com — enough to correlate abuse in logs, without logging PII wholesale."""
    local, _, domain = email.partition("@")
    return (local[:1] + "***@" + domain) if domain else "***"


# ---------- Per-IP rate limit (credential endpoints only) ----------
# Stdlib token bucket: {ip: [monotonic hit timestamps]}, pruned on access.
# In-memory on purpose — single-process local deployment; a restart forgives
# everyone, which is fine for an anti-hammering floor (not a security boundary).
_RATE_MAX = 10       # attempts…
_RATE_WINDOW_S = 60  # …per rolling minute per IP
_rate_hits = {}


def _rate_limit(request):
    ip = _client_ip(request)
    now = time.monotonic()
    if len(_rate_hits) > 512:  # bound memory across many IPs: drop fully-expired buckets
        for stale in [k for k, v in _rate_hits.items() if not v or now - v[-1] >= _RATE_WINDOW_S]:
            del _rate_hits[stale]
    hits = [t for t in _rate_hits.get(ip, []) if now - t < _RATE_WINDOW_S]
    if len(hits) >= _RATE_MAX:
        _rate_hits[ip] = hits  # limit hits do NOT extend the window — no permanent lockout
        log.info("rate limit tripped on auth endpoint from %s", ip)
        raise HTTPException(429, "too many attempts — try again in a minute")
    hits.append(now)
    _rate_hits[ip] = hits


class Credentials(BaseModel):
    email: str
    password: str


class ProfileUpdate(BaseModel):
    display_name: str


class PasswordChange(BaseModel):
    current_password: str
    new_password: str


class AccountDelete(BaseModel):
    password: str


def _hash_pw(password, salt, iters):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)


def _now():
    return datetime.now(timezone.utc)


def _token_hash(token):
    """sha256 hex of a raw bearer — the ONLY form that ever touches the DB
    (C1): a leaked or backed-up SQLite file then holds nothing replayable.
    Plain sha256 with no salt/stretching is the right tool here — tokens are
    256-bit uniform random (preimage search is infeasible, unlike guessable
    passwords, which get PBKDF2), and a deterministic digest keeps session
    lookup an indexed point query."""
    return hashlib.sha256(token.encode()).hexdigest()


def _sid(token_hash):
    """Public session id for list/revoke — first 16 hex chars of the STORED
    hash. Byte-identical to the pre-C1 sha256(raw)[:16], so client-visible
    sids survived the hash-at-rest migration unchanged."""
    return token_hash[:16]


def _check_password(row, password):
    # Verify at the cost THIS row was hashed with (pw_iters), not the current
    # constant — legacy rows stay verifiable until a login upgrades them.
    return hmac.compare_digest(
        bytes(row["pw_hash"]),
        _hash_pw(password, bytes(row["salt"]), row["pw_iters"]))


def _new_session(conn, user_id, user_agent=None):
    # The raw token exists only in this return value (→ login/signup response
    # → client storage); the row stores its hash.
    token = secrets.token_urlsafe(32)
    now = _now()
    conn.execute(
        "INSERT INTO sessions (token, user_id, created_at, expires_at, user_agent, last_seen) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (_token_hash(token), user_id, now.isoformat(timespec="seconds"),
         (now + timedelta(days=_SESSION_DAYS)).isoformat(timespec="seconds"),
         user_agent[:250] if user_agent else None,
         now.isoformat(timespec="seconds")),
    )
    return token


def _bearer(authorization):
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "missing bearer token")
    return authorization[7:].strip()


def _account_state(conn, user_id):
    """THE user→account resolver (review DEBT-8): the one query owning the
    users ⟕ org join whose row feeds _effective_tier/_org_out. login and
    _user_for_token (hence every bearer endpoint, require_pro included) read
    this shape — resolving tier/org anywhere else lets the copies drift,
    which in security code means the paywall and the account disagree.
    Aliases MANDATORY: orgs.created_at would collide with users.created_at.
    LEFT JOIN stays 1:1 (org_members.user_id is the PK) — org_* is NULL for
    users without an org."""
    return conn.execute(
        "SELECT u.id, u.email, u.tier, u.created_at, "
        "u.display_name, u.trial_started_at, u.trial_ends_at, "
        "om.org_id, om.role AS org_role, o.name AS org_name, "
        "o.plan AS org_plan, o.seat_limit AS org_seat_limit "
        "FROM users u "
        "LEFT JOIN org_members om ON om.user_id = u.id "
        "LEFT JOIN orgs o ON o.id = om.org_id WHERE u.id = ?",
        (user_id,),
    ).fetchone()


def _user_for_token(conn, token):
    """Resolve a raw bearer to its account row, or raise the uniform 401s.
    Lookup is by _token_hash — hashing the attacker-controlled probe BEFORE
    the indexed equality means timing reveals nothing about stored digests,
    so no constant-time ceremony is needed on the SQL match itself."""
    th = _token_hash(token)
    s = conn.execute(
        "SELECT user_id, expires_at, last_seen FROM sessions WHERE token = ?",
        (th,),
    ).fetchone()
    if not s:
        raise HTTPException(401, "invalid session")
    now = _now()
    now_s = now.isoformat(timespec="seconds")
    if s["expires_at"] < now_s:
        # Lazy purge on presentation; purge_expired_sessions sweeps the rows
        # that never get presented again. Deleted on a SEPARATE connection:
        # the 401 raise unwinds the caller's transaction (db.connect commits
        # only on clean exit), which would silently roll back a DELETE issued
        # on `conn` — the pre-C1 code did exactly that, so its lazy purge
        # never stuck.
        with db.connect() as purge_conn:
            purge_conn.execute("DELETE FROM sessions WHERE token = ?", (th,))
        raise HTTPException(401, "session expired")
    sets, vals = [], []
    # Throttled activity touch — at most one write per session per 5 minutes,
    # and every authed endpoint (including /me on boot) refreshes it for free.
    ls = s["last_seen"]
    if not ls or (now - datetime.fromisoformat(ls)).total_seconds() > 300:
        sets.append("last_seen = ?")
        vals.append(now_s)
    # Sliding expiry: active sessions stay alive (_SESSION_DAYS from last
    # use), but rewriting the stamp per request would mean a write on every
    # authed call — refresh only once it has drifted ≥1 day below full.
    if s["expires_at"] < (now + timedelta(days=_SESSION_DAYS - 1)).isoformat(timespec="seconds"):
        sets.append("expires_at = ?")
        vals.append((now + timedelta(days=_SESSION_DAYS)).isoformat(timespec="seconds"))
    if sets:
        conn.execute("UPDATE sessions SET " + ", ".join(sets) + " WHERE token = ?",
                     (*vals, th))
    row = _account_state(conn, s["user_id"])
    if not row:
        raise HTTPException(401, "invalid session")  # user vanished mid-flight
    return row


def _effective_tier(row):
    """Org plan overrides the individual tier: desk/enterprise ⇒ 'pro', else the
    user's own users.tier — DOWNGRADED to 'free' once an individual trial has
    expired (tier stays 'pro' in the row; expiry is resolved here, never stored,
    so there's no cron to forget). Org-derived pro is checked first and is
    untouched by trial expiry. Accepts any row/dict carrying org_plan + tier +
    trial_ends_at — importable by orgs.py and alerts.py."""
    if row["org_plan"] in ("desk", "enterprise"):
        return "pro"
    if (row["tier"] == "pro" and row["trial_ends_at"]
            and row["trial_ends_at"] < _now().isoformat(timespec="seconds")):
        return "free"
    return row["tier"]


def _org_out(row):
    """Compact org block for /me + login state; None when the user has no org.
    Accepts any row/dict carrying the org_* keys from the universal JOIN."""
    if row["org_id"] is None:
        return None
    return {"id": row["org_id"], "name": row["org_name"], "role": row["org_role"],
            "plan": row["org_plan"], "seatLimit": row["org_seat_limit"]}


def purge_expired_sessions():
    """Daily scheduler sweep: expired sessions already die lazily when
    presented (_user_for_token), but a token never presented again would sit
    in the table forever. Returns the delete count for the scheduler log."""
    with db.connect() as conn:
        cur = conn.execute("DELETE FROM sessions WHERE expires_at < ?",
                           (_now().isoformat(timespec="seconds"),))
        return cur.rowcount


def require_pro(authorization: str = Header(default=None)):
    """FastAPI dependency gating the Pro data routes (COT / S&D / curve) —
    the server-side counterpart of the frontend's proGate, because a client-only
    paywall is just a suggestion. Resolves the session exactly like the account
    endpoints (same 401 shapes from _bearer/_user_for_token), then checks the
    EFFECTIVE tier so desk/enterprise org members qualify. Returns the user row
    for handlers that want it. Alerts keep their own composition of the same
    parts (feature-specific 403 copy)."""
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
    if _effective_tier(row) != "pro":
        raise HTTPException(403, "pro required")
    return row


@router.post("/signup", status_code=201)
def signup(creds: Credentials, request: Request, user_agent: str = Header(default=None)):
    _rate_limit(request)
    email = creds.email.strip().lower()
    if not _EMAIL_RE.match(email):
        raise HTTPException(422, "invalid email address")
    if len(creds.password) < 8:
        raise HTTPException(422, "password must be at least 8 characters")
    salt = secrets.token_bytes(16)
    pw_hash = _hash_pw(creds.password, salt, _PBKDF2_ITERS)
    with db.connect() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users (email, pw_hash, salt, pw_iters, tier, created_at) "
                "VALUES (?, ?, ?, ?, 'free', ?)",
                (email, pw_hash, salt, _PBKDF2_ITERS, _now().isoformat(timespec="seconds")),
            )
        except sqlite3.IntegrityError:
            # Uniform copy on purpose: "email already registered" told anyone
            # which addresses have accounts — undoing login's uniform 401.
            log.info("signup rejected (duplicate email) for %s from %s",
                     _mask_email(email), _client_ip(request))
            raise HTTPException(400, "unable to create an account with these details")
        token = _new_session(conn, cur.lastrowid, user_agent)
    # A brand-new account is never in an org: org null, effectiveTier free.
    return {"token": token, "user": {"email": email, "tier": "free", "displayName": None,
                                     "effectiveTier": "free", "org": None, "trialEndsAt": None}}


@router.post("/login")
def login(creds: Credentials, request: Request, user_agent: str = Header(default=None)):
    _rate_limit(request)
    email = creds.email.strip().lower()
    with db.connect() as conn:
        row = conn.execute(
            "SELECT id, pw_hash, salt, pw_iters FROM users WHERE email = ?",
            (email,)
        ).fetchone()
        # Same 401 for unknown email and bad password — no account enumeration.
        if not row or not _check_password(row, creds.password):
            log.info("failed login for %s from %s", _mask_email(email), _client_ip(request))
            raise HTTPException(401, "invalid credentials")
        if row["pw_iters"] < _PBKDF2_ITERS:
            # C4 transparent upgrade: this is the one moment we hold the
            # just-verified plaintext, so re-hash it at the current cost
            # (fresh salt too). Commits together with the session below;
            # strictly `<` so a lowered constant never weakens a stored hash.
            salt = secrets.token_bytes(16)
            conn.execute(
                "UPDATE users SET pw_hash = ?, salt = ?, pw_iters = ? WHERE id = ?",
                (_hash_pw(creds.password, salt, _PBKDF2_ITERS), salt,
                 _PBKDF2_ITERS, row["id"]))
        token = _new_session(conn, row["id"], user_agent)
        # Build client state directly (never round-trips /me) from the shared
        # resolver — login agrees with /me about tier/org by construction
        # (DEBT-8: this used to hand-duplicate the org join here).
        acct = _account_state(conn, row["id"])
    return {"token": token, "user": {"email": email, "tier": acct["tier"],
                                     "displayName": acct["display_name"],
                                     "effectiveTier": _effective_tier(acct), "org": _org_out(acct),
                                     "trialEndsAt": acct["trial_ends_at"]}}


@router.get("/me")
def me(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        return {"email": row["email"], "tier": row["tier"],
                "effectiveTier": _effective_tier(row), "createdAt": row["created_at"],
                "displayName": row["display_name"], "org": _org_out(row),
                "trialEndsAt": row["trial_ends_at"]}


@router.post("/logout")
def logout(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        _user_for_token(conn, token)  # 401 if not a live session
        conn.execute("DELETE FROM sessions WHERE token = ?", (_token_hash(token),))
    return {"ok": True}


# TODO(STRIPE — prompt F4): this endpoint is the seam where checkout replaces
# the no-card trial. Intended flow: POST /api/billing/checkout creates a Stripe
# Checkout Session (mode=subscription, 14-day trial_period_days) and returns its
# URL; the frontend redirects there instead of calling /upgrade. A webhook
# (checkout.session.completed / customer.subscription.updated|deleted) becomes
# the ONLY writer of users.tier, and _effective_tier() then reads subscription
# state instead of trial_ends_at. Until then: one no-card 14-day trial per
# account, enforced server-side below.
@router.post("/upgrade")
def upgrade(authorization: str = Header(default=None)):
    """Start the free Pro trial: tier='pro' for _TRIAL_DAYS, one per account —
    trial_started_at non-NULL means it's spent, forever (409). A pre-trial-era
    'pro' account (no trial on record) also 409s: starting a "trial" would bolt
    an expiry onto access that never had one."""
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        if row["trial_started_at"] is not None:
            raise HTTPException(409, "trial already used")
        if row["tier"] == "pro":
            raise HTTPException(409, "already pro")
        now = _now()
        ends = (now + timedelta(days=_TRIAL_DAYS)).isoformat(timespec="seconds")
        conn.execute(
            "UPDATE users SET tier = 'pro', trial_started_at = ?, trial_ends_at = ? WHERE id = ?",
            (now.isoformat(timespec="seconds"), ends, row["id"]),
        )
        email = row["email"]
    return {"email": email, "tier": "pro", "trialEndsAt": ends}


@router.post("/downgrade")
def downgrade(authorization: str = Header(default=None)):
    """Cancel Pro — flips the account back to 'free'. The trial columns are
    deliberately KEPT: canceling does not refund the one-per-account trial.
    (Desk-org members keep effective Pro via the org.)"""
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        conn.execute("UPDATE users SET tier = 'free' WHERE id = ?", (row["id"],))
        email = row["email"]
        ends = row["trial_ends_at"]
    return {"email": email, "tier": "free", "trialEndsAt": ends}


@router.patch("/profile")
def update_profile(body: ProfileUpdate, authorization: str = Header(default=None)):
    token = _bearer(authorization)
    name = body.display_name.strip()
    if len(name) > 60:
        raise HTTPException(422, "display name too long (60 max)")
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        conn.execute("UPDATE users SET display_name = ? WHERE id = ?",
                     (name or None, row["id"]))  # empty string stores NULL
        email, user_tier = row["email"], row["tier"]
    return {"email": email, "tier": user_tier, "displayName": name or None}


@router.patch("/password")
def change_password(body: PasswordChange, authorization: str = Header(default=None)):
    token = _bearer(authorization)
    if len(body.new_password) < 8:
        raise HTTPException(422, "password must be at least 8 characters")
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        cred = conn.execute("SELECT pw_hash, salt, pw_iters FROM users WHERE id = ?",
                            (row["id"],)).fetchone()
        if not _check_password(cred, body.current_password):
            raise HTTPException(403, "current password is incorrect")
        salt = secrets.token_bytes(16)
        conn.execute("UPDATE users SET pw_hash = ?, salt = ?, pw_iters = ? WHERE id = ?",
                     (_hash_pw(body.new_password, salt, _PBKDF2_ITERS), salt,
                      _PBKDF2_ITERS, row["id"]))
        # Standard hygiene: revoke every OTHER session, keep this one alive so
        # the user isn't logged out mid-flow.
        cur = conn.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?",
                           (row["id"], _token_hash(token)))
        revoked = cur.rowcount
    return {"ok": True, "revokedOthers": revoked}


@router.get("/sessions")
def list_sessions(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    th = _token_hash(token)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        rows = conn.execute(
            "SELECT token, created_at, expires_at, user_agent, last_seen FROM sessions "
            "WHERE user_id = ? ORDER BY COALESCE(last_seen, created_at) DESC",
            (row["id"],),
        ).fetchall()
    return {"sessions": [{
        "sid": _sid(r["token"]),
        "createdAt": r["created_at"],
        "expiresAt": r["expires_at"],
        "lastSeen": r["last_seen"],
        "userAgent": r["user_agent"],
        # compare_digest per the secrets-handling constraint — a plain == on a
        # value derived from the caller's bearer is a (theoretical) timing tell.
        "current": hmac.compare_digest(r["token"], th),
    } for r in rows]}


@router.delete("/sessions/{sid}")
def revoke_session(sid: str, authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        # sid = stored-hash[:16], so this is a plain prefix query now (pre-C1
        # it needed a Python-side sha256 loop). The sid is public, not a
        # secret — no constant-time ceremony on the match itself.
        match = conn.execute(
            "SELECT token FROM sessions WHERE user_id = ? AND substr(token, 1, 16) = ?",
            (row["id"], sid),
        ).fetchone()
        if not match:
            raise HTTPException(404, "unknown session")
        conn.execute("DELETE FROM sessions WHERE token = ?", (match["token"],))
    # current=True means the caller logged out
    return {"ok": True, "current": hmac.compare_digest(match["token"], _token_hash(token))}


@router.delete("/sessions")
def revoke_other_sessions(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        cur = conn.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?",
                           (row["id"], _token_hash(token)))
        revoked = cur.rowcount
    return {"ok": True, "revoked": revoked}


@router.delete("/account")
def delete_account(body: AccountDelete, authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        cred = conn.execute("SELECT pw_hash, salt, pw_iters FROM users WHERE id = ?",
                            (row["id"],)).fetchone()
        if not _check_password(cred, body.password):
            raise HTTPException(403, "password is incorrect")
        # Org membership first (before the alerts/sessions/user deletes). An owner
        # with other members must transfer first (409); a sole-member owner takes
        # the org down with them (cascade clears members/invites/watchlist/desks);
        # a plain member/admin just drops their membership row.
        mem = conn.execute(
            "SELECT org_id, role FROM org_members WHERE user_id = ?", (row["id"],)
        ).fetchone()
        if mem:
            if mem["role"] == "owner":
                others = conn.execute(
                    "SELECT COUNT(*) FROM org_members WHERE org_id = ? AND user_id != ?",
                    (mem["org_id"], row["id"]),
                ).fetchone()[0]
                if others > 0:
                    raise HTTPException(409, "transfer organization ownership first")
                conn.execute("DELETE FROM orgs WHERE id = ?", (mem["org_id"],))
            else:
                conn.execute("DELETE FROM org_members WHERE user_id = ?", (row["id"],))
        # Explicit child-row deletes — belt and braces even with PRAGMA
        # foreign_keys=ON (db.connect); order: alerts, sessions, then the user.
        conn.execute("DELETE FROM alerts WHERE user_id = ?", (row["id"],))
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (row["id"],))
        conn.execute("DELETE FROM users WHERE id = ?", (row["id"],))
    return {"ok": True}
