"""AUTH: account lifecycle, session handling, and the C1/C4 at-rest promises.

Uniform-error nuance the anti-enumeration tests encode: login returns ONE
401 body for unknown-email and wrong-password (byte-identical — asserted).
Signup's duplicate-email path is a 400 whose copy deliberately does not say
"already registered"; a 400-vs-201 signal is structural to any open-signup
API (you cannot create the same account twice), so the assertable property
is the neutral copy + the login side staying uniform, not statistical
indistinguishability of signup outcomes."""
import hashlib
from datetime import timedelta

from app import auth as auth_mod
from tests.conftest import auth, make_user, q


def _session_row(token):
    rows = q("SELECT * FROM sessions WHERE token = ?",
             (hashlib.sha256(token.encode()).hexdigest(),))
    return rows[0] if rows else None


def _shift_iso(iso, **delta):
    from datetime import datetime
    return (datetime.fromisoformat(iso) + timedelta(**delta)).isoformat(timespec="seconds")


# ---------- signup / login ----------

def test_signup_happy_path(client):
    u = make_user(client)
    r = client.get("/api/auth/me", headers=auth(u["token"]))
    assert r.status_code == 200
    body = r.json()
    assert body["email"] == u["email"]
    assert body["tier"] == "free" and body["effectiveTier"] == "free"
    assert body["org"] is None and body["trialEndsAt"] is None


def test_signup_validation(client):
    r = client.post("/api/auth/signup", json={"email": "not-an-email", "password": "longenough1"})
    assert r.status_code == 422
    r = client.post("/api/auth/signup", json={"email": "short-pw@sheaf-tests.local", "password": "short"})
    assert r.status_code == 422


def test_signup_duplicate_email_is_uniform(client):
    u = make_user(client)
    r = client.post("/api/auth/signup",
                    json={"email": u["email"], "password": "another-pw-123"})
    assert r.status_code == 400
    detail = r.json()["detail"].lower()
    assert "already" not in detail and "registered" not in detail and "exists" not in detail
    # and the account is untouched — original credentials still log in
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200


def test_login_unknown_email_and_wrong_password_are_byte_identical(client):
    u = make_user(client)
    r_wrong = client.post("/api/auth/login",
                          json={"email": u["email"], "password": "wrong-password-1"})
    r_unknown = client.post("/api/auth/login",
                            json={"email": "nobody-here@sheaf-tests.local",
                                  "password": "wrong-password-1"})
    assert r_wrong.status_code == r_unknown.status_code == 401
    assert r_wrong.content == r_unknown.content  # C4 checklist: body equality, not just status


def test_login_happy_path_returns_fresh_session(client):
    u = make_user(client)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200
    body = r.json()
    assert body["token"] != u["token"]
    assert body["user"]["email"] == u["email"]
    assert body["user"]["effectiveTier"] == "free"


def test_missing_or_garbage_bearer_401(client):
    assert client.get("/api/auth/me").status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": "Basic zzz"}).status_code == 401
    assert client.get("/api/auth/me", headers=auth("not-a-real-token")).status_code == 401


# ---------- C1: sessions at rest ----------

def test_token_stored_hashed_at_rest(client):
    u = make_user(client)
    raw = u["token"]
    # the raw bearer must appear NOWHERE in the sessions table
    assert not q("SELECT 1 FROM sessions WHERE token = ?", (raw,))
    row = _session_row(raw)
    assert row is not None  # only its sha256 hex does
    assert len(row["token"]) == 64 and row["token"] != raw


def test_expired_session_401_and_lazy_purge_commits(client):
    u = make_user(client)
    row = _session_row(u["token"])
    q("UPDATE sessions SET expires_at = ? WHERE token = ?",
      (_shift_iso(row["expires_at"], days=-60), row["token"]))
    r = client.get("/api/auth/me", headers=auth(u["token"]))
    assert r.status_code == 401
    # Regression guard for the pre-C1 bug: the delete rode the raising
    # transaction and silently rolled back. It must survive the 401.
    assert _session_row(u["token"]) is None


def test_sliding_refresh_at_most_once_per_day(client):
    u = make_user(client)
    row = _session_row(u["token"])
    fresh_expiry = row["expires_at"]
    # Fresh session (expires 30d out): an authed call must NOT rewrite the stamp.
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 200
    assert _session_row(u["token"])["expires_at"] == fresh_expiry
    # Simulate 3 idle days by backdating the stamps: now it has drifted >1 day
    # below full, so the next authed call slides it forward again.
    q("UPDATE sessions SET expires_at = ?, last_seen = ? WHERE token = ?",
      (_shift_iso(fresh_expiry, days=-3), _shift_iso(row["last_seen"], days=-3), row["token"]))
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 200
    slid = _session_row(u["token"])["expires_at"]
    assert slid > _shift_iso(fresh_expiry, days=-3)
    assert slid >= fresh_expiry  # back to ~full _SESSION_DAYS from now


def test_purge_expired_sessions_sweep(client):
    u = make_user(client)
    row = _session_row(u["token"])
    q("UPDATE sessions SET expires_at = ? WHERE token = ?",
      (_shift_iso(row["expires_at"], days=-60), row["token"]))
    assert auth_mod.purge_expired_sessions() >= 1
    assert _session_row(u["token"]) is None


# ---------- session management endpoints ----------

def test_session_list_and_current_flag(client):
    u = make_user(client)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    second = r.json()["token"]
    r = client.get("/api/auth/sessions", headers=auth(second))
    assert r.status_code == 200
    sessions = r.json()["sessions"]
    assert len(sessions) == 2
    assert sum(1 for s in sessions if s["current"]) == 1
    assert all(len(s["sid"]) == 16 for s in sessions)


def test_revoke_specific_session(client):
    u = make_user(client)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    second = r.json()["token"]
    sid_first = _session_row(u["token"])["token"][:16]
    r = client.delete(f"/api/auth/sessions/{sid_first}", headers=auth(second))
    assert r.status_code == 200 and r.json()["current"] is False
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 401
    assert client.get("/api/auth/me", headers=auth(second)).status_code == 200
    r = client.delete("/api/auth/sessions/0000000000000000", headers=auth(second))
    assert r.status_code == 404


def test_revoke_other_sessions_keeps_current(client):
    u = make_user(client)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    second = r.json()["token"]
    r = client.delete("/api/auth/sessions", headers=auth(second))
    assert r.status_code == 200 and r.json()["revoked"] == 1
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 401
    assert client.get("/api/auth/me", headers=auth(second)).status_code == 200


def test_logout_revokes(client):
    u = make_user(client)
    assert client.post("/api/auth/logout", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 401
    assert _session_row(u["token"]) is None


# ---------- password change (+ C4 stamps) ----------

def test_password_change_revokes_others_not_current(client):
    u = make_user(client)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    second = r.json()["token"]
    r = client.patch("/api/auth/password",
                     json={"current_password": "nope-nope-nope", "new_password": "brand-new-pw-1"},
                     headers=auth(second))
    assert r.status_code == 403  # wrong re-entered password, session still alive
    r = client.patch("/api/auth/password",
                     json={"current_password": u["password"], "new_password": "brand-new-pw-1"},
                     headers=auth(second))
    assert r.status_code == 200 and r.json()["revokedOthers"] == 1
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 401
    assert client.get("/api/auth/me", headers=auth(second)).status_code == 200
    r = client.post("/api/auth/login", json={"email": u["email"], "password": "brand-new-pw-1"})
    assert r.status_code == 200
    row = q("SELECT pw_iters FROM users WHERE email = ?", (u["email"],))[0]
    assert row["pw_iters"] == auth_mod._PBKDF2_ITERS  # change_password stamps current cost


# ---------- C4: PBKDF2 cost lifecycle ----------

def test_signup_stamps_current_pbkdf2_cost(client):
    u = make_user(client)
    row = q("SELECT pw_iters FROM users WHERE email = ?", (u["email"],))[0]
    assert row["pw_iters"] == auth_mod._PBKDF2_ITERS == 600_000


def test_login_transparently_rehashes_legacy_cost_rows(client):
    u = make_user(client)
    # Rewrite the row byte-faithful to a pre-C4 account: hash at 100k. Login
    # sees only row state, so this is an exact simulation of a legacy account.
    import secrets
    legacy_salt = secrets.token_bytes(16)
    legacy_hash = auth_mod._hash_pw(u["password"], legacy_salt, 100_000)
    q("UPDATE users SET pw_hash = ?, salt = ?, pw_iters = 100000 WHERE email = ?",
      (legacy_hash, legacy_salt, u["email"]))
    # wrong password still verifies (at the row's cost) to a 401, no upgrade
    r = client.post("/api/auth/login", json={"email": u["email"], "password": "wrong-password-1"})
    assert r.status_code == 401
    assert q("SELECT pw_iters FROM users WHERE email = ?", (u["email"],))[0]["pw_iters"] == 100_000
    # correct login verifies at 100k, then re-hashes at current cost + fresh salt
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200
    row = q("SELECT pw_iters, salt FROM users WHERE email = ?", (u["email"],))[0]
    assert row["pw_iters"] == auth_mod._PBKDF2_ITERS
    assert bytes(row["salt"]) != legacy_salt
    # and the upgraded hash still verifies
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200


# ---------- account deletion ----------

def test_delete_account_requires_password_then_removes_everything(client):
    u = make_user(client)
    r = client.request("DELETE", "/api/auth/account", json={"password": "not-my-password"},
                       headers=auth(u["token"]))
    assert r.status_code == 403
    r = client.request("DELETE", "/api/auth/account", json={"password": u["password"]},
                       headers=auth(u["token"]))
    assert r.status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).status_code == 401
    assert not q("SELECT 1 FROM users WHERE email = ?", (u["email"],))
    assert _session_row(u["token"]) is None
