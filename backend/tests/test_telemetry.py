"""F5 telemetry: the never-4xx contract, the allowlist, and attribution.

The endpoint's whole job is to be un-break-able by its caller, so most of
these tests assert a 200 on input that any other route would reject — and
then check the DB to prove the garbage did NOT land. Row assertions are
scoped by session_hash (the `client` fixture shares one DB across the file,
so global counts would be flaky), which doubles as session_hash coverage.
"""
import json

import pytest

from app import db
from app.api import telemetry
from tests.conftest import auth, make_user, q

SESSION = "tab-abcdefgh-0001"


def post_ev(client, events, token=None, session=SESSION, **kw):
    body = {"session": session, "events": events}
    headers = auth(token) if token else {}
    return client.post("/api/telemetry", json=body, headers=headers, **kw)


def rows_for(session):
    return q("SELECT ts, user_id, session_hash, name, props FROM events "
             "WHERE session_hash = ? ORDER BY id", (session,))


# ---- the happy path -------------------------------------------------------

def test_batch_stores_and_filters_props(client):
    s = "tab-store-0001"
    r = post_ev(client, [
        {"name": "page_view", "props": {"route": "radar", "junk": "x"}, "t": "2020-01-01T00:00:00+00:00"},
        {"name": "star_add", "props": {"symbol": "ZW", "scope": "personal"}},
    ], session=s)
    assert r.status_code == 200
    assert r.json() == {"ok": True, "stored": 2}

    rows = rows_for(s)
    assert [x["name"] for x in rows] == ["page_view", "star_add"]
    assert json.loads(rows[0]["props"]) == {"route": "radar"}     # 'junk' dropped
    assert json.loads(rows[1]["props"]) == {"symbol": "ZW", "scope": "personal"}
    # Server stamps the time; the client's `t` is ignored entirely.
    assert not rows[0]["ts"].startswith("2020-01-01")
    assert rows[0]["user_id"] is None                              # anonymous


def test_every_allowlisted_name_is_storable(client):
    """A name in ALLOWED must actually store — catches a typo'd key that would
    silently make one event undroppable-by-design AND uncollectable."""
    s = "tab-names-0001"
    r = post_ev(client, [{"name": n} for n in sorted(telemetry.ALLOWED)], session=s)
    assert r.json()["stored"] == len(telemetry.ALLOWED)
    assert {x["name"] for x in rows_for(s)} == set(telemetry.ALLOWED)


# ---- never 4xx ------------------------------------------------------------

def test_unknown_event_name_is_dropped_not_rejected(client):
    s = "tab-bogus-0001"
    r = post_ev(client, [{"name": "drop_table"}, {"name": "page_view"}], session=s)
    assert r.status_code == 200
    assert r.json()["stored"] == 1
    assert [x["name"] for x in rows_for(s)] == ["page_view"]


@pytest.mark.parametrize("body", [
    b"{nope",                       # malformed JSON
    b"[]",                          # not an object
    b'"a string"',
    b'{"events": []}',              # no session
    b'{"session": "tab-abcdefgh", "events": "nope"}',
    b'{"session": "tab-abcdefgh"}',
])
def test_malformed_bodies_are_200_and_store_nothing(client, body):
    before = q("SELECT COUNT(*) c FROM events")[0]["c"]
    r = client.post("/api/telemetry", content=body,
                    headers={"Content-Type": "application/json"})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "stored": 0}
    assert q("SELECT COUNT(*) c FROM events")[0]["c"] == before


@pytest.mark.parametrize("session", [
    "short",                                   # < 8 chars
    "has spaces and !",                        # bad charset
    "x" * 65,                                  # > 64 chars
    "",
])
def test_bad_session_hash_drops_the_batch(client, session):
    before = q("SELECT COUNT(*) c FROM events")[0]["c"]
    r = post_ev(client, [{"name": "page_view"}], session=session)
    assert r.status_code == 200
    assert r.json()["stored"] == 0
    assert q("SELECT COUNT(*) c FROM events")[0]["c"] == before


def test_oversize_body_is_200_and_stores_nothing(client):
    s = "tab-huge-0001"
    fat = [{"name": "page_view", "props": {"route": "x" * 900}} for _ in range(60)]
    r = post_ev(client, fat, session=s)
    assert r.status_code == 200
    assert r.json()["stored"] == 0
    assert rows_for(s) == []


def test_over_cap_batch_keeps_the_first_25(client):
    s = "tab-cap-0001"
    r = post_ev(client, [{"name": "page_view", "props": {"route": f"r{i}"}}
                         for i in range(30)], session=s)
    assert r.json()["stored"] == telemetry.MAX_EVENTS
    rows = rows_for(s)
    assert len(rows) == 25
    assert json.loads(rows[0]["props"])["route"] == "r0"    # oldest kept
    assert json.loads(rows[-1]["props"])["route"] == "r24"


def test_db_failure_still_answers_200(client, monkeypatch):
    def boom():
        raise RuntimeError("disk on fire")
    monkeypatch.setattr(db, "connect", boom)
    r = post_ev(client, [{"name": "page_view"}], session="tab-boom-0001")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "stored": 0}


# ---- prop value rules -----------------------------------------------------

def test_prop_values_are_bounded_and_typed(client):
    s = "tab-props-0001"
    post_ev(client, [{"name": "client_error", "props": {
        "message": "e" * 500,        # truncated
        "source": ["not", "a", "string"],   # dropped
        "count": 3,                  # kept
    }}], session=s)
    props = json.loads(rows_for(s)[0]["props"])
    assert len(props["message"]) == telemetry.MAX_STR
    assert "source" not in props
    assert props["count"] == 3


def test_non_dict_props_and_items_are_survivable(client):
    s = "tab-shapes-0001"
    r = post_ev(client, ["nope", 42, None, {"name": "page_view", "props": "nope"},
                         {"noname": 1}], session=s)
    assert r.status_code == 200
    assert r.json()["stored"] == 1
    assert json.loads(rows_for(s)[0]["props"]) == {}


# ---- attribution ----------------------------------------------------------

def test_valid_bearer_attributes_the_event(client):
    u = make_user(client)
    s = "tab-auth-0001"
    post_ev(client, [{"name": "radar_view", "props": {"root": "ZC"}}],
            token=u["token"], session=s)
    uid = q("SELECT id FROM users WHERE email = ?", (u["email"],))[0]["id"]
    assert rows_for(s)[0]["user_id"] == uid


def test_garbage_bearer_is_anonymous_not_401(client):
    s = "tab-badtok-0001"
    r = client.post("/api/telemetry", json={"session": s, "events": [{"name": "page_view"}]},
                    headers={"Authorization": "Bearer not-a-real-token"})
    assert r.status_code == 200          # the whole point of optional_account
    assert r.json()["stored"] == 1
    assert rows_for(s)[0]["user_id"] is None


def test_account_delete_unlinks_events_but_keeps_them(client):
    u = make_user(client)
    s = "tab-del-0001"
    post_ev(client, [{"name": "star_add", "props": {"symbol": "ZC"}}],
            token=u["token"], session=s)
    assert rows_for(s)[0]["user_id"] is not None

    r = client.request("DELETE", "/api/auth/account",
                       json={"password": u["password"]}, headers=auth(u["token"]))
    assert r.status_code == 200
    rows = rows_for(s)
    assert len(rows) == 1                # row survives …
    assert rows[0]["user_id"] is None    # … anonymised


# ---- retention ------------------------------------------------------------

def test_purge_drops_only_events_past_retention(client):
    from datetime import datetime, timedelta, timezone
    old = (datetime.now(timezone.utc) - timedelta(days=91)).isoformat(timespec="seconds")
    young = (datetime.now(timezone.utc) - timedelta(days=89)).isoformat(timespec="seconds")
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO events (ts, user_id, session_hash, name, props) "
            "VALUES (?, NULL, 'tab-purge-0001', 'page_view', '{}')",
            [(old,), (young,)],
        )
    assert telemetry.purge_old_events() == 1
    assert [r["ts"] for r in rows_for("tab-purge-0001")] == [young]


# ---- the promise in README stays true -------------------------------------

def test_readme_lists_exactly_the_allowlisted_events():
    """README.md's Telemetry section is the user-facing contract; ALLOWED is
    the enforcement. Drift means the honesty section is a lie."""
    import re
    from pathlib import Path
    readme = (Path(__file__).resolve().parents[2] / "README.md").read_text()
    section = readme.split("## Telemetry")[1].split("\n## ")[0]
    listed = set(re.findall(r"^- `([a-z_]+)`", section, re.M))
    assert listed == set(telemetry.ALLOWED)


def test_module_reads_no_ip_or_user_agent():
    """The no-IP/no-UA promise is a property of the source, so assert on it:
    a future edit that reaches for request.client or the UA header has to
    delete this test to pass, which is the point."""
    from pathlib import Path
    src = Path(telemetry.__file__).read_text()
    code = "\n".join(l for l in src.splitlines() if not l.strip().startswith("#"))
    body = code.split('"""', 2)[-1]          # drop the module docstring
    for needle in ("request.client", "user_agent", "X-Forwarded-For", "_client_ip"):
        assert needle not in body, f"telemetry.py must not touch {needle}"
