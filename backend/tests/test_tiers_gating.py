"""TIERS: server-side pro gating (A1) and the trial lifecycle (A2).

The pro data routes read an empty test DB, so a pass is a 200 with an empty
payload — what these tests pin is the AUTHORIZATION layer (401 without a
bearer, 403 for free, 200 for effective-pro), which is exactly the surface
the review called decorative before A1. Trial expiry is resolved at read
time from users.trial_ends_at (no cron), so tests move time by UPDATE-ing
the stamp — see conftest's determinism note."""
from datetime import datetime, timedelta, timezone

from tests.conftest import auth, make_user, q

PRO_ROUTES = ["/api/cot", "/api/cot/ZC", "/api/snd/corn", "/api/curve/ZC"]


def _past():
    return (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="seconds")


def test_pro_routes_401_without_bearer(client):
    for route in PRO_ROUTES:
        assert client.get(route).status_code == 401, route


def test_pro_routes_403_for_free_tier(client, free_user):
    for route in PRO_ROUTES:
        r = client.get(route, headers=auth(free_user["token"]))
        assert r.status_code == 403, route
        assert r.json()["detail"] == "pro required"


def test_pro_routes_200_for_trial_pro(client, pro_user):
    for route in PRO_ROUTES:
        r = client.get(route, headers=auth(pro_user["token"]))
        assert r.status_code == 200, route


def test_pro_route_validation_still_wins_for_pro(client, pro_user):
    # unknown root/commodity is a 404 (not a tier leak) once authorized
    assert client.get("/api/cot/XX", headers=auth(pro_user["token"])).status_code == 404
    assert client.get("/api/snd/caviar", headers=auth(pro_user["token"])).status_code == 404
    assert client.get("/api/curve/XX", headers=auth(pro_user["token"])).status_code == 404


# ---------- trial lifecycle (A2) ----------

def test_upgrade_starts_14_day_trial_once(client):
    u = make_user(client)
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 200
    ends = r.json()["trialEndsAt"]
    row = q("SELECT tier, trial_started_at, trial_ends_at FROM users WHERE email = ?",
            (u["email"],))[0]
    assert row["tier"] == "pro" and row["trial_ends_at"] == ends
    # ~14 days out (read-time math, generous half-day tolerance)
    delta = datetime.fromisoformat(ends) - datetime.now(timezone.utc)
    assert timedelta(days=13, hours=12) < delta <= timedelta(days=14)
    # the trial is spent forever: a second upgrade is refused while active…
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


def test_expired_trial_flips_effective_tier_and_gates(client):
    u = make_user(client, pro=True)
    assert client.get("/api/cot", headers=auth(u["token"])).status_code == 200
    q("UPDATE users SET trial_ends_at = ? WHERE email = ?", (_past(), u["email"]))
    r = client.get("/api/auth/me", headers=auth(u["token"]))
    assert r.json()["tier"] == "pro"              # the row keeps its state…
    assert r.json()["effectiveTier"] == "free"    # …expiry resolves at read time
    for route in PRO_ROUTES:
        assert client.get(route, headers=auth(u["token"])).status_code == 403, route
    # …and refused again after expiry (one per account, ever)
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


def test_pre_trial_era_pro_account_is_grandfathered(client):
    # Accounts upgraded before A2 existed: tier='pro', NULL trial columns.
    # They keep access forever and /upgrade refuses to bolt an expiry on.
    u = make_user(client)
    q("UPDATE users SET tier = 'pro' WHERE email = ?", (u["email"],))
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "already pro"
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"
    assert client.get("/api/cot", headers=auth(u["token"])).status_code == 200


def test_downgrade_cancels_but_never_refunds_the_trial(client):
    u = make_user(client, pro=True)
    r = client.post("/api/auth/downgrade", headers=auth(u["token"]))
    assert r.status_code == 200 and r.json()["tier"] == "free"
    assert client.get("/api/cot", headers=auth(u["token"])).status_code == 403
    row = q("SELECT trial_started_at FROM users WHERE email = ?", (u["email"],))[0]
    assert row["trial_started_at"] is not None  # spent stays spent
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


# ---------- org-derived pro ----------

def test_org_desk_member_is_pro_regardless_of_personal_tier(client, org_pair):
    owner, member = org_pair
    for u in (owner, member):
        me = client.get("/api/auth/me", headers=auth(u["token"])).json()
        assert me["tier"] == "free"             # personal tier untouched
        assert me["effectiveTier"] == "pro"     # org plan carries it
        assert me["org"]["plan"] == "desk"
        for route in PRO_ROUTES:
            assert client.get(route, headers=auth(u["token"])).status_code == 200, route


def test_org_pro_survives_individual_trial_expiry(client, org_pair):
    # Org-derived pro is checked BEFORE trial expiry in _effective_tier: an
    # org member whose personal trial lapsed keeps access through the org.
    _, member = org_pair
    q("UPDATE users SET tier = 'pro', trial_started_at = ?, trial_ends_at = ? WHERE email = ?",
      (_past(), _past(), member["email"]))
    me = client.get("/api/auth/me", headers=auth(member["token"])).json()
    assert me["effectiveTier"] == "pro"
    assert client.get("/api/cot", headers=auth(member["token"])).status_code == 200
    # restore the fixture member's personal state (session-scoped persona)
    q("UPDATE users SET tier = 'free', trial_started_at = NULL, trial_ends_at = NULL "
      "WHERE email = ?", (member["email"],))
