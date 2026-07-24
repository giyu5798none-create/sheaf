"""LIMITS: A3 server caps (alerts 20, watchlist 60) and the C6 durable
credential throttle.

Cap nuance: the watchlist cap (60) deliberately clears the 52-symbol
universe, so the 61st star is unreachable through the API alone — the cap
tests seed rows directly and then hit the API for the refusal, which is the
guard being tested. Throttle tests likewise seed login_attempts rows instead
of replaying 30 live requests: the 429 then provably derives from SQLite
state alone — no in-process counter exists anymore — which IS the
"persists across app re-instantiation" property (a restart reads the same
table; the pre-C6 in-memory dict forgot everything)."""
from app import auth as auth_mod, config, db
from tests.conftest import auth, client_as, make_user, q


def seed_attempts(scope, n, minutes_ago=0):
    from datetime import timedelta
    at = (auth_mod._now() - timedelta(minutes=minutes_ago)).isoformat(timespec="seconds")
    with db.connect() as conn:
        conn.executemany("INSERT INTO login_attempts (scope, at) VALUES (?, ?)",
                         [(scope, at)] * n)


# ---------- A3: alert cap ----------

def test_alerts_are_pro_gated(client, free_user):
    r = client.get("/api/alerts", headers=auth(free_user["token"]))
    assert r.status_code == 403
    assert r.json()["detail"] == "price alerts are a Pro feature"
    r = client.post("/api/alerts", json={"symbol": "ZC", "op": "above", "threshold": 500},
                    headers=auth(free_user["token"]))
    assert r.status_code == 403
    assert client.get("/api/alerts").status_code == 401


def test_alert_cap_20_then_409(client):
    u = make_user(client, pro=True)
    for i in range(20):
        r = client.post("/api/alerts",
                        json={"symbol": "ZC", "op": "above", "threshold": 400 + i},
                        headers=auth(u["token"]))
        assert r.status_code == 201, r.text
    r = client.post("/api/alerts", json={"symbol": "ZW", "op": "below", "threshold": 500},
                    headers=auth(u["token"]))
    assert r.status_code == 409
    assert r.json()["detail"] == "alert limit reached"
    # deleting one frees a slot — the cap counts rows, not a lifetime tally
    alert_id = client.get("/api/alerts", headers=auth(u["token"])).json()["alerts"][0]["id"]
    assert client.delete(f"/api/alerts/{alert_id}", headers=auth(u["token"])).status_code == 200
    r = client.post("/api/alerts", json={"symbol": "ZW", "op": "below", "threshold": 500},
                    headers=auth(u["token"]))
    assert r.status_code == 201


def test_alert_validation(client, pro_user):
    t = auth(pro_user["token"])
    assert client.post("/api/alerts", json={"symbol": "ZC", "op": "sideways", "threshold": 1},
                       headers=t).status_code == 422
    assert client.post("/api/alerts", json={"symbol": "NOPE", "op": "above", "threshold": 1},
                       headers=t).status_code == 422


def test_org_derived_pro_can_use_alerts(client, org_pair):
    _, member = org_pair
    r = client.post("/api/alerts", json={"symbol": "ZS", "op": "above", "threshold": 1000},
                    headers=auth(member["token"]))
    assert r.status_code == 201
    client.delete(f"/api/alerts/{r.json()['id']}", headers=auth(member["token"]))


# ---------- A3: watchlist caps ----------

def test_watchlist_star_unstar_idempotent(client):
    u = make_user(client)
    t = auth(u["token"])
    assert client.get("/api/watchlist").status_code == 401
    assert client.put("/api/watchlist/ZC", headers=t).json()["symbols"] == ["ZC"]
    assert client.put("/api/watchlist/ZC", headers=t).json()["symbols"] == ["ZC"]  # idempotent
    assert client.put("/api/watchlist/NOPE", headers=t).status_code == 422
    assert client.delete("/api/watchlist/ZC", headers=t).json()["symbols"] == []
    assert client.delete("/api/watchlist/GONE", headers=t).status_code == 200  # unstar no-ops


def test_watchlist_cap_61st_star_409(client):
    u = make_user(client)
    uid = q("SELECT id FROM users WHERE email = ?", (u["email"],))[0]["id"]
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO watchlists (user_id, symbol, created_at) VALUES (?, ?, ?)",
            [(uid, f"FAKE{i}", db.now_iso()) for i in range(60)])
    r = client.put("/api/watchlist/ZC", headers=auth(u["token"]))
    assert r.status_code == 409
    assert "watchlist limit reached (60)" in r.json()["detail"]
    # re-starring something ALREADY on the list stays legal at the cap
    with db.connect() as conn:
        conn.execute("DELETE FROM watchlists WHERE user_id = ? AND symbol = 'FAKE0'", (uid,))
        conn.execute("INSERT INTO watchlists (user_id, symbol, created_at) VALUES (?, 'ZW', ?)",
                     (uid, db.now_iso()))
    assert client.put("/api/watchlist/ZW", headers=auth(u["token"])).status_code == 200


def test_org_watchlist_cap_mirrors(client, org_pair):
    owner, _ = org_pair
    org_id = q("SELECT org_id FROM org_members WHERE user_id = "
               "(SELECT id FROM users WHERE email = ?)", (owner["email"],))[0]["org_id"]
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO org_watchlists (org_id, symbol, added_by, created_at) VALUES (?, ?, NULL, ?)",
            [(org_id, f"FAKE{i}", db.now_iso()) for i in range(60)])
    r = client.put("/api/orgs/watchlist/ZC", headers=auth(owner["token"]))
    assert r.status_code == 409
    assert "watchlist limit reached (60)" in r.json()["detail"]
    q("DELETE FROM org_watchlists WHERE org_id = ?", (org_id,))  # restore fixture org


# ---------- C6: durable credential throttle ----------

def test_login_identity_limit_trips_on_seeded_rows_alone(client):
    """10 identity-scoped failures → 429 EVEN WITH correct credentials, and
    the state came purely from the table — this process recorded no failure,
    which is the re-instantiation/durability proof (see module docstring)."""
    u = make_user(client)
    seed_attempts(auth_mod._id_scope(u["email"]), 10)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 429
    # a second, freshly-built client stack sees the same 429 (same DB)
    fresh = client_as("testclient")
    r = fresh.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 429


def test_login_client_scope_limit(client):
    u = make_user(client)
    seed_attempts("ip:testclient", 30)  # TestClient's peer host is 'testclient'
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 429
    # …and a different peer address is NOT throttled (scope is per-client)
    other = client_as("10.9.9.9")
    r = other.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200


def test_successful_login_clears_identity_scope_not_client_scope(client):
    u = make_user(client)
    for _ in range(2):
        r = client.post("/api/auth/login",
                        json={"email": u["email"], "password": "wrong-password-1"})
        assert r.status_code == 401
    id_scope = auth_mod._id_scope(u["email"])
    assert q("SELECT COUNT(*) AS n FROM login_attempts WHERE scope = ?", (id_scope,))[0]["n"] == 2
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200
    assert q("SELECT COUNT(*) AS n FROM login_attempts WHERE scope = ?", (id_scope,))[0]["n"] == 0
    # the client scope keeps its tally — owning one account must not refuel
    # an address that may be spraying others
    assert q("SELECT COUNT(*) AS n FROM login_attempts WHERE scope = 'ip:testclient'")[0]["n"] == 2


def test_signup_throttle_counts_attempts_and_429_is_not_recorded(client):
    seed_attempts("signup:testclient", 30)
    r = client.post("/api/auth/signup",
                    json={"email": "throttled@sheaf-tests.local", "password": "longenough1"})
    assert r.status_code == 429
    # throttled attempts never spend budget — the window self-drains
    assert q("SELECT COUNT(*) AS n FROM login_attempts "
             "WHERE scope = 'signup:testclient'")[0]["n"] == 30
    assert not q("SELECT 1 FROM users WHERE email = 'throttled@sheaf-tests.local'")


def test_join_throttle_and_429_body_uniform_across_scopes(client, org_pair):
    _, member = org_pair
    u = make_user(client)
    # trip all three scope kinds in one test and compare the bodies
    seed_attempts("join:testclient", 30)
    r_join = client.post("/api/orgs/join", json={"code": "whatever"},
                         headers=auth(member["token"]))
    assert r_join.status_code == 429
    seed_attempts("signup:testclient", 30)
    r_signup = client.post("/api/auth/signup",
                           json={"email": "x-uniform@sheaf-tests.local",
                                 "password": "longenough1"})
    assert r_signup.status_code == 429
    seed_attempts(auth_mod._id_scope(u["email"]), 10)
    r_login = client.post("/api/auth/login",
                          json={"email": u["email"], "password": u["password"]})
    assert r_login.status_code == 429
    # byte-identical 429s: which limit tripped is not for the caller to learn
    assert r_join.content == r_signup.content == r_login.content


def test_attempt_window_rolls_and_purge_drops_stale_rows(client):
    u = make_user(client)
    # rows older than the 15-min window don't count toward the limit…
    seed_attempts(auth_mod._id_scope(u["email"]), 10, minutes_ago=20)
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200
    # …and the daily sweep deletes them while keeping fresh rows
    seed_attempts("ip:sweep-probe", 3)
    seed_attempts("ip:sweep-stale", 4, minutes_ago=20)
    assert auth_mod.purge_stale_attempts() >= 4
    assert q("SELECT COUNT(*) AS n FROM login_attempts WHERE scope = 'ip:sweep-probe'")[0]["n"] == 3
    assert q("SELECT COUNT(*) AS n FROM login_attempts WHERE scope = 'ip:sweep-stale'")[0]["n"] == 0


# ---------- C6: _client_ip unit tests (both TRUST_PROXY states) ----------

class _FakeRequest:
    def __init__(self, host, xff=None):
        self.headers = {"x-forwarded-for": xff} if xff else {}
        self.client = type("Peer", (), {"host": host})() if host else None


def test_client_ip_default_ignores_xff(monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", False)
    req = _FakeRequest("203.0.113.7", xff="6.6.6.6, 7.7.7.7")
    assert auth_mod._client_ip(req) == "203.0.113.7"  # socket peer wins; XFF spoofable


def test_client_ip_trust_proxy_takes_first_hop(monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    assert auth_mod._client_ip(_FakeRequest("127.0.0.1", xff="6.6.6.6, 7.7.7.7")) == "6.6.6.6"
    # trusted mode but no header present → fall back to the peer
    assert auth_mod._client_ip(_FakeRequest("127.0.0.1")) == "127.0.0.1"
    # degenerate: no client info at all
    assert auth_mod._client_ip(_FakeRequest(None)) == "?"
