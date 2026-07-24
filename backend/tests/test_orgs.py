"""ORGS: the membership edges that guard paid seats. Not a full orgs-API
suite — D1's charter is auth/tiers/gating, so these pin the invite/seat
paths that would leak org-derived pro if they regressed."""
from tests.conftest import auth, clear_scopes, make_user, q


def _mint_invite(client, owner, **body):
    r = client.post("/api/orgs/invites", json=body, headers=auth(owner["token"]))
    assert r.status_code == 201, r.text
    return r.json()["invite"]["code"]


def test_one_org_per_user(client, org_pair):
    owner, _ = org_pair
    r = client.post("/api/orgs", json={"name": "Second Desk"}, headers=auth(owner["token"]))
    assert r.status_code == 409


def test_bad_revoked_and_expired_invites_are_uniform_404(client, org_pair):
    owner, _ = org_pair
    joiner = make_user(client)
    bodies = set()
    # garbage code
    r = client.post("/api/orgs/join", json={"code": "no-such-code"}, headers=auth(joiner["token"]))
    assert r.status_code == 404
    bodies.add(r.content)
    # revoked code
    code = _mint_invite(client, owner)
    assert client.delete(f"/api/orgs/invites/{code}",
                         headers=auth(owner["token"])).status_code == 200
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(joiner["token"]))
    assert r.status_code == 404
    bodies.add(r.content)
    # expired code
    code = _mint_invite(client, owner)
    q("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00+00:00' WHERE code = ?", (code,))
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(joiner["token"]))
    assert r.status_code == 404
    bodies.add(r.content)
    clear_scopes("join:%")
    # uniform copy: none of the three outcomes is distinguishable
    assert len(bodies) == 1


def test_seat_limit_blocks_join(client, org_pair):
    owner, _ = org_pair
    code = _mint_invite(client, owner)
    q("UPDATE orgs SET seat_limit = 2 WHERE id = "
      "(SELECT org_id FROM org_members WHERE user_id = "
      " (SELECT id FROM users WHERE email = ?))", (owner["email"],))
    joiner = make_user(client)
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(joiner["token"]))
    clear_scopes("join:%")
    assert r.status_code == 409
    assert "no seats left" in r.json()["detail"]
    q("UPDATE orgs SET seat_limit = 5 WHERE seat_limit = 2")  # restore fixture org
    # the failed join must not have consumed an invite use
    r = client.get("/api/orgs/invites", headers=auth(owner["token"]))
    inv = next(i for i in r.json()["invites"] if i["code"] == code)
    assert inv["useCount"] == 0


def test_member_join_consumes_a_use(client, org_pair):
    owner, _ = org_pair
    code = _mint_invite(client, owner, maxUses=1)
    joiner = make_user(client)
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(joiner["token"]))
    clear_scopes("join:%")
    assert r.status_code == 200
    # the code is spent: next redemption gets the uniform 404
    second = make_user(client)
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(second["token"]))
    clear_scopes("join:%")
    assert r.status_code == 404
    # cleanup: joiner leaves so the fixture org's member count stays stable
    assert client.post("/api/orgs/leave", headers=auth(joiner["token"])).status_code == 200


def test_owner_with_members_cannot_delete_account(client, org_pair):
    owner, _ = org_pair
    r = client.request("DELETE", "/api/auth/account",
                       json={"password": owner["password"]}, headers=auth(owner["token"]))
    assert r.status_code == 409
    assert "transfer" in r.json()["detail"]
