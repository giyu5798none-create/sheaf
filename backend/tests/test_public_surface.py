"""PUBLIC SURFACE regression guard: the free endpoints must answer 200 with
no Authorization header — so tier gating can never silently over-reach. On
the empty test DB every payload is the honest zero state (sim quotes, empty
news), which also pins the fallback shapes the frontend depends on."""
from app import config
from app.symbols import YAHOO


def test_health_no_auth(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["db_path"] == config.DB_PATH  # the temp DB — isolation visible
    assert body["mode"] == "delayed-unofficial"
    assert set(body["sources"]) >= {"yahoo", "gdelt", "cot", "psd", "curve"}
    assert body["sources"]["nass"]["configured"] is False  # keys pinned empty in tests


def test_quotes_no_auth_full_universe_sim_fallback(client):
    r = client.get("/api/quotes")
    assert r.status_code == 200
    rows = r.json()
    assert len(rows) == len(YAHOO)  # every contract answers, even un-ingested
    assert all(row["mode"] == "sim" for row in rows)  # empty DB ⇒ honest sim tag


def test_news_no_auth(client):
    r = client.get("/api/news")
    assert r.status_code == 200 and r.json() == []


def test_meta_no_auth(client):
    r = client.get("/api/meta")
    assert r.status_code == 200
    body = r.json()
    assert set(body["liveSymbols"]).issubset(set(YAHOO))
    assert body["nassConfigured"] is False


def test_bars_no_auth_and_unknown_symbol_404(client):
    r = client.get("/api/bars/ZC")
    assert r.status_code == 200
    assert r.json() == {"symbol": "ZC", "source": "sim", "bars": []}
    assert client.get("/api/bars/NOPE").status_code == 404


def test_regions_no_auth_stable_shape(client):
    r = client.get("/api/regions")
    assert r.status_code == 200
    rows = r.json()
    assert len(rows) >= 8
    for row in rows:
        assert {"name", "tempAnom", "precipAnom", "condition"} <= set(row)


def test_root_banner(client):
    r = client.get("/")
    assert r.status_code == 200 and r.json()["service"] == "grainflow-api"
