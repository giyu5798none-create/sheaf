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
429 = credential throttle (C6: SQLite-backed, survives restarts — login
counts FAILURES per identity 10/15 min and per client 30/15 min, signup and
org-join count attempts per client 30/15 min; uniform body across scopes),
409 on /upgrade = trial already used (one per account) or already pro.
"""
import hashlib
import hmac
import logging
import re
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

from . import config, db

router = APIRouter(prefix="/api/auth")

# main.py's logging.basicConfig gives app loggers a stdout handler at INFO
# (uvicorn's own loggers keep their handlers; they don't propagate to root).
log = logging.getLogger("sheaf.auth")

# C4: OWASP-recommended PBKDF2-SHA256 cost. Each row remembers the cost its
# hash was made at (users.pw_iters); login transparently re-hashes any row
# below current, so bumping this constant upgrades accounts one login at a
# time — no resets, no forced action.
_PBKDF2_ITERS = 600_000
_SESSION_DAYS = 30
_TRIAL_DAYS = 14
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _client_ip(request):
    """Client IP for throttle scopes + auth logs. With TRUST_PROXY set, take
    the FIRST hop of X-Forwarded-For — the original client, PROVIDED the edge
    proxy overwrites the client-supplied header. A proxy that merely appends
    lets any client spoof the first hop: dodge their own IP throttle, or fill
    a victim address's window — so the flag stays off unless the proxy in
    front is yours and configured that way. Off (default), the direct socket
    peer can't be spoofed, but behind a proxy it is the proxy's own address
    for every request (collective throttling — the trade-off .env.example
    documents). CAVEAT the C6 verify caught live: request.client is only
    socket truth when uvicorn runs with --no-proxy-headers (READMEs updated) —
    uvicorn's own proxy middleware is ON by default and trusts loopback
    peers' X-Forwarded-For, rewriting request.client before the app sees it,
    so on a localhost deploy any local client could pick its own scope."""
    if config.TRUST_PROXY and request is not None:
        first = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if first:
            return first
    return request.client.host if request and request.client else "?"


def _mask_email(email):
    """a***@example.com — enough to correlate abuse in logs, without logging PII wholesale."""
    local, _, domain = email.partition("@")
    return (local[:1] + "***@" + domain) if domain else "***"


# ---------- Credential throttle (C6: durable, proxy-aware) ----------
# SQLite-backed (login_attempts table) so limits survive restarts and any
# future multi-worker deployment — the predecessor was an in-process dict a
# restart forgave entirely, and it was the only brute-force control. Login
# counts FAILURES (a success proves the caller isn't guessing) against two
# scopes: the identity, so a distributed guess at one account trips at 10
# regardless of source IPs, and the client, so one box can't spray many
# accounts past 30. Signup and org-join count EVERY attempt instead —
# success is the abuse vector there (mass account creation, invite-code
# probing), and each signup burns a 600k-iteration PBKDF2 hash of CPU.
# Throttled (429) attempts are never recorded, so the window fully drains
# 15 minutes after the last counted attempt — no permanent lockout. The
# 429 body is byte-identical for every scope: which limit tripped, and
# whether the account exists, is not for the caller to learn.
_ATTEMPT_WINDOW_MIN = 15
_MAX_ID_FAILS = 10   # login failures per identity per window
_MAX_CLIENT = 30     # login failures / signup attempts / join attempts per client per window
_THROTTLE_DETAIL = "too many attempts, try later"


def _id_scope(email):
    # sha256 of the normalized address, not the address itself: the throttle
    # table never stores PII, and rows for unknown-email probes don't build a
    # directory of guessed addresses at rest.
    return "id:" + hashlib.sha256(email.encode("utf-8")).hexdigest()


def _scope_for_log(scope):
    # id: scopes are pseudonymous hashes — truncate like the public session
    # sids; ip:/signup:/join: scopes are short and meaningful, log whole.
    return scope[:19] + "…" if scope.startswith("id:") else scope


def _throttle_check(scopes):
    """Raise the uniform 429 if any (scope, limit) has spent its budget within
    the rolling window. Read-only, own short connection — safe to call before
    or inside a caller's transaction."""
    cutoff = (_now() - timedelta(minutes=_ATTEMPT_WINDOW_MIN)).isoformat(timespec="seconds")
    with db.connect() as conn:
        for scope, limit in scopes:
            n = conn.execute(
                "SELECT COUNT(*) FROM login_attempts WHERE scope = ? AND at >= ?",
                (scope, cutoff),
            ).fetchone()[0]
            if n >= limit:
                log.info("throttle tripped (%s)", _scope_for_log(scope))
                raise HTTPException(429, _THROTTLE_DETAIL)


def _throttle_note(scopes):
    """Record one counted attempt per scope. Own connection ON PURPOSE: the
    caller is usually about to raise (login's 401), which unwinds ITS
    transaction — db.connect commits only on clean exit, so a note written on
    the caller's conn would silently roll back (the C1 lazy-purge bug class)."""
    at = _now().isoformat(timespec="seconds")
    with db.connect() as conn:
        conn.executemany("INSERT INTO login_attempts (scope, at) VALUES (?, ?)",
                         [(s, at) for s in scopes])


def _throttle_take(request, kind):
    """Check-then-record for the attempt-counted endpoints (signup, org join):
    one call at the top and every allowed attempt spends budget, succeed or
    fail — the drop-in replacement for the old _rate_limit call shape."""
    scope = kind + ":" + _client_ip(request)
    _throttle_check([(scope, _MAX_CLIENT)])
    _throttle_note([scope])


def purge_stale_attempts():
    """Daily sweep, riding C1's sessions_cleanup scheduler job: rows older
    than the window are dead weight — the count queries already ignore them.
    Returns the delete count for the scheduler log."""
    cutoff = (_now() - timedelta(minutes=_ATTEMPT_WINDOW_MIN)).isoformat(timespec="seconds")
    with db.connect() as conn:
        return conn.execute("DELETE FROM login_attempts WHERE at < ?", (cutoff,)).rowcount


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
        "u.stripe_customer_id, u.subscription_status, "
        "u.subscription_current_period_end, "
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


# Subscription states that carry Pro while the paid period is still running.
# past_due is deliberately included: the card failed but Stripe is still
# retrying, and the period the customer already paid for has not ended — cutting
# access mid-period over a retryable decline would be taking money for time it
# then refuses to serve. Stripe moves the subscription to canceled/unpaid when
# retries are exhausted, and the period-end check below is the backstop either
# way. `trialing` is Stripe's own card-on-file trial, distinct from the A2
# no-card trial tracked in trial_ends_at.
_LIVE_SUB_STATUS = ("active", "trialing", "past_due")


def _subscription_pro(row, now_s=None):
    """True while a paid subscription still entitles this row to Pro.

    Both halves are required: a live-looking status AND a period end still in
    the future. That makes a lost `customer.subscription.deleted` webhook fail
    CLOSED — access lapses on its own at the period end rather than persisting
    forever on a stale 'active'.

    This reads correctly against how cancellation actually arrives. A customer
    cancelling in the portal gets `cancel_at_period_end`: the subscription stays
    `active` and this keeps returning True for the rest of the period they paid
    for, with `deleted` (status `canceled`) landing only once that period is
    over. An immediate cancellation sends `deleted` straight away, and access
    ends with it — which is the right answer, since that is the path that
    refunds or voids the remaining time.

    Rows predating F4, and every account that never checked out, hold NULLs here
    and fall straight through."""
    end = row["subscription_current_period_end"]
    if not end:
        return False
    if row["subscription_status"] not in _LIVE_SUB_STATUS:
        return False
    return end > (now_s or _now().isoformat(timespec="seconds"))


def _effective_tier(row):
    """Org plan overrides the individual tier: desk/enterprise ⇒ 'pro', else a
    live paid subscription ⇒ 'pro', else the user's own users.tier — DOWNGRADED
    to 'free' once an individual trial has expired (tier stays 'pro' in the row;
    expiry is resolved here, never stored, so there's no cron to forget).

    Order is precedence: org-derived pro first (a desk seat is not the member's
    to lose), then the subscription, then trial state. The subscription sits
    ABOVE the trial deliberately — a customer who pays mid-trial must not have
    their access resolved by the trial clock that is about to run out. When a
    subscription lapses, resolution falls through to exactly the pre-F4 trial
    rules, so a paid account that cancels lands wherever its trial left it
    rather than in a special post-billing state.

    NOTE the webhook never writes users.tier (see api/billing.py) — billing
    state is the three subscription_* columns, resolved here at read time.
    Accepts any row/dict carrying org_plan + tier + trial_ends_at +
    subscription_status + subscription_current_period_end — importable by
    orgs.py and alerts.py."""
    if row["org_plan"] in ("desk", "enterprise"):
        return "pro"
    if _subscription_pro(row):
        return "pro"
    if (row["tier"] == "pro" and row["trial_ends_at"]
            and row["trial_ends_at"] < _now().isoformat(timespec="seconds")):
        return "free"
    return row["tier"]


def _sub_out(row):
    """Compact subscription block for /me + login state; None when the account
    has never subscribed. Read by the frontend to show plan status and decide
    whether to offer the billing portal — never to decide access (the server
    resolves that in _effective_tier)."""
    if not row["subscription_status"]:
        return None
    return {"status": row["subscription_status"],
            "currentPeriodEnd": row["subscription_current_period_end"],
            "pro": _subscription_pro(row)}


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


def require_account(authorization: str = Header(default=None)):
    """FastAPI dependency that only AUTHENTICATES: same 401 shapes as
    require_pro (_bearer / _user_for_token), no tier check, returns the row.

    For routes whose authorization answer depends on a path param and so cannot
    be decided by a dependency — the COT / S&D / curve routes, where a free
    account may read its ONE pinned grain (F3). They resolve the effective tier
    and the pin inside the handler; everything with a tier-only answer keeps
    using require_pro."""
    token = _bearer(authorization)
    with db.connect() as conn:
        return _user_for_token(conn, token)


def require_pro(authorization: str = Header(default=None)):
    """FastAPI dependency for routes gated on tier ALONE — the server-side
    counterpart of the frontend's proGate, because a client-only paywall is just
    a suggestion. Resolves the session exactly like the account endpoints (same
    401 shapes from _bearer/_user_for_token), then checks the EFFECTIVE tier so
    desk/enterprise org members qualify. Returns the user row for handlers that
    want it. Alerts keep their own composition of the same parts
    (feature-specific 403 copy).

    The COT / S&D / curve routes moved to require_account + an in-handler check
    when the pinned-grain carve-out landed (F3) — their answer depends on WHICH
    root is asked for, which a dependency cannot see."""
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
    if _effective_tier(row) != "pro":
        raise HTTPException(403, "pro required")
    return row


def optional_pro(authorization: str = Header(default=None)):
    """Soft counterpart of require_pro for endpoints that are FREE but reveal
    EXTRA detail to Pro (radar history's per-factor breakdown). Returns the
    user row when the caller is effectively pro, else None — never raises.

    Swallowing the 401s is the point: the frontend attaches its session bearer
    to every request, so a stale or expired token must not turn a free endpoint
    into an error page. Anything that isn't a valid pro session simply gets the
    free shape. Endpoints that GATE access still use require_pro.

    Deliberately NOT pin-aware: the pinned-grain carve-out (F3) opens today's
    factor detail for one root, computed client-side from the live sources.
    Factor HISTORY stays Pro for every root — it is a distinct thing to sell,
    and the free band/score history is already the shareable hook."""
    if not authorization:
        return None
    try:
        token = _bearer(authorization)
        with db.connect() as conn:
            row = _user_for_token(conn, token)
    except HTTPException:
        return None
    return row if _effective_tier(row) == "pro" else None


def optional_account(authorization: str = Header(default=None)):
    """Softest of the three: the account row behind ANY valid bearer — any tier,
    trial state irrelevant — and None for everything else (absent, malformed,
    expired, unknown). Never raises. optional_pro cannot stand in here: it
    returns None for a perfectly valid FREE session, which is most of the
    people a funnel needs to count.

    Built for telemetry (F5), where attribution is best-effort by definition: a
    stale token must degrade an event to anonymous, not fail a request the
    client fires and forgets. Note this still slides session expiry and touches
    last_seen through _user_for_token — an open tab that is emitting events IS
    an active session, which is the honest reading."""
    if not authorization:
        return None
    try:
        token = _bearer(authorization)
        with db.connect() as conn:
            return _user_for_token(conn, token)
    except HTTPException:
        return None


@router.post("/signup", status_code=201)
def signup(creds: Credentials, request: Request, user_agent: str = Header(default=None)):
    _throttle_take(request, "signup")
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
    # A brand-new account is never in an org and has never checked out: org
    # null, effectiveTier free, no subscription.
    return {"token": token, "user": {"email": email, "tier": "free", "displayName": None,
                                     "effectiveTier": "free", "org": None, "trialEndsAt": None,
                                     "subscription": None}}


@router.post("/login")
def login(creds: Credentials, request: Request, user_agent: str = Header(default=None)):
    # Normalized exactly like the row lookup below, so the identity scope and
    # the account it protects can never drift apart.
    email = creds.email.strip().lower()
    id_scope = _id_scope(email)
    ip_scope = "ip:" + _client_ip(request)
    _throttle_check([(id_scope, _MAX_ID_FAILS), (ip_scope, _MAX_CLIENT)])
    with db.connect() as conn:
        row = conn.execute(
            "SELECT id, pw_hash, salt, pw_iters FROM users WHERE email = ?",
            (email,)
        ).fetchone()
        # Same 401 for unknown email and bad password — no account enumeration.
        if not row or not _check_password(row, creds.password):
            _throttle_note([id_scope, ip_scope])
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
        # Proven owner ⇒ forgive the identity's failure tally (their own typos
        # plus anyone else's guesses at this address). Deliberately NOT the
        # client scope: logging in to an account you control must not refuel
        # an IP budget being spent spraying other accounts. Rides this conn —
        # commits atomically with the session on the clean exit.
        conn.execute("DELETE FROM login_attempts WHERE scope = ?", (id_scope,))
        # Build client state directly (never round-trips /me) from the shared
        # resolver — login agrees with /me about tier/org by construction
        # (DEBT-8: this used to hand-duplicate the org join here).
        acct = _account_state(conn, row["id"])
    return {"token": token, "user": {"email": email, "tier": acct["tier"],
                                     "displayName": acct["display_name"],
                                     "effectiveTier": _effective_tier(acct), "org": _org_out(acct),
                                     "trialEndsAt": acct["trial_ends_at"],
                                     "subscription": _sub_out(acct)}}


@router.get("/me")
def me(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
        return {"email": row["email"], "tier": row["tier"],
                "effectiveTier": _effective_tier(row), "createdAt": row["created_at"],
                "displayName": row["display_name"], "org": _org_out(row),
                "trialEndsAt": row["trial_ends_at"], "subscription": _sub_out(row)}


@router.post("/logout")
def logout(authorization: str = Header(default=None)):
    token = _bearer(authorization)
    with db.connect() as conn:
        _user_for_token(conn, token)  # 401 if not a live session
        conn.execute("DELETE FROM sessions WHERE token = ?", (_token_hash(token),))
    return {"ok": True}


# F4 landed alongside this, NOT on top of it: checkout lives in api/billing.py
# and this endpoint stays exactly what it was — the no-card path. The two
# coexist because they answer different questions ("let me try it" vs "I'll
# pay"), and _effective_tier resolves a live subscription ahead of trial state
# so paying mid-trial upgrades cleanly.
#
# One deliberate departure from the F4 sketch that stood here: the webhook does
# NOT write users.tier. Billing state lives in the subscription_* columns and is
# resolved at read time, so there is no stored tier to go stale when a webhook
# is lost, retried out of order, or replayed — the same discipline A2 already
# used for trial expiry. users.tier remains the individual-trial flag, written
# only by this endpoint and /downgrade.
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
        # Telemetry is UNLINKED, not deleted (events.user_id is ON DELETE SET
        # NULL): the person leaves, the anonymous funnel shape stays. Explicit
        # here for the same reason as the deletes below.
        conn.execute("UPDATE events SET user_id = NULL WHERE user_id = ?", (row["id"],))
        # Explicit child-row deletes — belt and braces even with PRAGMA
        # foreign_keys=ON (db.connect); order: alerts, sessions, then the user.
        conn.execute("DELETE FROM alerts WHERE user_id = ?", (row["id"],))
        conn.execute("DELETE FROM sessions WHERE user_id = ?", (row["id"],))
        conn.execute("DELETE FROM users WHERE id = ?", (row["id"],))
    return {"ok": True}
