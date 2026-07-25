"""PREFS: the generic per-user KV behind My Space desks, the onboarding
checklist and — since F3 — the Radar pin.

The router had no coverage until the pin made it load-bearing for
AUTHORIZATION: /api/cot, /api/snd and /api/curve now read user_prefs to decide
what a free account may see. These tests pin the store's contract (auth, key
validation, isolation, the size cap, cascade on account delete); the pin's own
read-side sanitization lives in test_tiers_gating.py, which is the file that
cares what a malformed value DOES."""
from tests.conftest import auth, make_user, q

KEY = "/api/prefs/desk.test"


def test_prefs_require_a_session(client):
    assert client.get(KEY).status_code == 401
    assert client.put(KEY, json={"value": 1}).status_code == 401
    assert client.delete(KEY).status_code == 401
    assert client.get(KEY, headers=auth("not-a-real-token")).status_code == 401


def test_absent_key_is_404_not_an_empty_value(client, free_user):
    r = client.get("/api/prefs/never.written", headers=auth(free_user["token"]))
    assert r.status_code == 404
    assert r.json()["detail"] == "pref not found"


def test_put_get_roundtrip_upserts_in_place(client):
    u = make_user(client)
    blob = {"root": "ZW", "nested": [1, 2, {"ok": True}], "unicode": "blé"}
    r = client.put(KEY, json={"value": blob}, headers=auth(u["token"]))
    assert r.status_code == 200 and r.json()["value"] == blob
    first = r.json()["updatedAt"]

    r = client.get(KEY, headers=auth(u["token"]))
    assert r.status_code == 200 and r.json()["value"] == blob

    # second write replaces rather than duplicating (PK is user_id+key)
    r = client.put(KEY, json={"value": {"root": "ZS"}}, headers=auth(u["token"]))
    assert r.status_code == 200 and r.json()["value"] == {"root": "ZS"}
    assert r.json()["updatedAt"] >= first
    rows = q("SELECT value FROM user_prefs WHERE key = 'desk.test' AND user_id = "
             "(SELECT id FROM users WHERE email = ?)", (u["email"],))
    assert len(rows) == 1


def test_delete_is_idempotent(client):
    u = make_user(client)
    client.put(KEY, json={"value": 1}, headers=auth(u["token"]))
    for _ in range(2):
        r = client.delete(KEY, headers=auth(u["token"]))
        assert r.status_code == 200 and r.json() == {"ok": True}
    assert client.get(KEY, headers=auth(u["token"])).status_code == 404


def test_key_shape_is_enforced(client, free_user):
    for bad in ["Desk.Test", "desk test", "desk/../etc", "desk;drop", "", "x" * 65]:
        r = client.get(f"/api/prefs/{bad}", headers=auth(free_user["token"]))
        # a slash reroutes (404 from the router), everything else is a 422
        assert r.status_code in (404, 422), bad


def test_oversize_values_are_refused(client):
    u = make_user(client)
    r = client.put(KEY, json={"value": "x" * (64 * 1024 + 1)}, headers=auth(u["token"]))
    assert r.status_code == 413
    assert client.get(KEY, headers=auth(u["token"])).status_code == 404  # nothing stored


def test_prefs_are_per_account(client):
    a, b = make_user(client), make_user(client)
    client.put(KEY, json={"value": {"root": "ZW"}}, headers=auth(a["token"]))
    assert client.get(KEY, headers=auth(b["token"])).status_code == 404
    client.put(KEY, json={"value": {"root": "ZS"}}, headers=auth(b["token"]))
    assert client.get(KEY, headers=auth(a["token"])).json()["value"] == {"root": "ZW"}


def test_prefs_die_with_the_account(client):
    # user_prefs has ON DELETE CASCADE and db.connect() sets foreign_keys=ON —
    # delete_account never names the table, so this is the only thing keeping a
    # deleted user's desk (and pin) from outliving them.
    u = make_user(client)
    client.put(KEY, json={"value": {"root": "ZW"}}, headers=auth(u["token"]))
    uid = q("SELECT id FROM users WHERE email = ?", (u["email"],))[0]["id"]
    r = client.request("DELETE", "/api/auth/account", json={"password": u["password"]},
                       headers=auth(u["token"]))
    assert r.status_code == 200
    assert q("SELECT 1 FROM user_prefs WHERE user_id = ?", (uid,)) == []
