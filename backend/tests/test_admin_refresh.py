"""C2: the /api/refresh admin lever — token gate, dev-open loopback fallback,
and the per-source cooldown.

No test triggers real ingestion: app.scheduler.refresh is monkeypatched (the
route re-imports it from the module at call time, so setattr lands). The
cooldown check runs BEFORE dispatch and reads ingest_log, so cooldown tests
seed a log row and clean it up after themselves — ingest_log has no autouse
hygiene because nothing else writes it with the scheduler disabled."""
import pytest

from app import config, db, scheduler
from tests.conftest import q


@pytest.fixture()
def fake_refresh(monkeypatch):
    calls = []

    def _fake(source):
        calls.append(source)
        return {source: [["ok", "fake refresh (test)", 0]]}

    monkeypatch.setattr(scheduler, "refresh", _fake)
    return calls


@pytest.fixture()
def _clean_ingest_log():
    yield
    q("DELETE FROM ingest_log")


# ---------- dev-open mode (ADMIN_TOKEN unset — conftest pins it) ----------

def test_dev_open_allows_loopback_only(client, loopback_client, fake_refresh):
    assert config.ADMIN_TOKEN is None  # the mode under test
    r = loopback_client.post("/api/refresh/yahoo")
    assert r.status_code == 200
    assert r.json()["triggered"] == "yahoo" and fake_refresh == ["yahoo"]
    # same app, non-loopback peer ('testclient') → refused
    r = client.post("/api/refresh/yahoo")
    assert r.status_code == 403
    assert fake_refresh == ["yahoo"]  # never dispatched


# ---------- token mode ----------

def test_token_mode_gates_regardless_of_peer(client, fake_refresh, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_TOKEN", "test-secret")
    assert client.post("/api/refresh/yahoo").status_code == 403           # absent
    assert client.post("/api/refresh/yahoo",
                       headers={"X-Admin-Token": "wrong"}).status_code == 403
    r = client.post("/api/refresh/yahoo", headers={"X-Admin-Token": "test-secret"})
    assert r.status_code == 200  # right token wins even from a non-loopback peer
    assert fake_refresh == ["yahoo"]


def test_unknown_source_reports_error_entry(loopback_client):
    # unknown names never reach a connector — the registry answers
    r = loopback_client.post("/api/refresh/atlantis")
    assert r.status_code == 200
    entry = r.json()["results"]["atlantis"][0]
    assert entry[0] == "error" and "unknown" in entry[1]


# ---------- cooldown (after auth, regardless of it) ----------

def test_per_source_cooldown_429(loopback_client, fake_refresh, _clean_ingest_log):
    with db.connect() as conn:
        db.log_ingest(conn, "yahoo", "quotes", "ok", "seeded by test", 0)
    r = loopback_client.post("/api/refresh/yahoo")
    assert r.status_code == 429
    assert "cooldown" in r.json()["detail"] and "yahoo" in r.json()["detail"]
    assert fake_refresh == []  # refused before dispatch


def test_refresh_all_refuses_while_any_member_hot(loopback_client, fake_refresh,
                                                  _clean_ingest_log):
    # seed ONE hot member (news → ingest_log source 'gdelt' via _SOURCE_KEY)
    with db.connect() as conn:
        db.log_ingest(conn, "gdelt", "gdelt", "ok", "seeded by test", 0)
    r = loopback_client.post("/api/refresh/all")
    assert r.status_code == 429
    assert "news" in r.json()["detail"]  # names the hot member, registry name
    assert fake_refresh == []
