"""G3: the deployment surface — origin validation and HTTPS/HSTS.

Both mechanisms exist to convert a silent production failure into a loud one,
so the tests care as much about what is REFUSED as about what works.

The origin rules are tested against `_parse_origins` directly rather than by
re-importing config under a patched environment: config resolves at import,
one import per process, and a re-import dance would test the reload machinery
instead of the rule. The fail-loud behaviour it exists for is covered
end-to-end by the subprocess test at the bottom — a real interpreter, a real
`from app.main import app`, a real non-zero exit.
"""
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app import config, transport
from app.config import ConfigError, _parse_origins

BACKEND_DIR = Path(__file__).resolve().parent.parent


# ---------------------------------------------------------------------------
# SHEAF_CORS validation
# ---------------------------------------------------------------------------

def test_plain_list_parses():
    assert _parse_origins("https://sheaf.example,https://www.sheaf.example", notes=[]) == [
        "https://sheaf.example", "https://www.sheaf.example"]


def test_whitespace_and_duplicates_collapse():
    got = _parse_origins(" https://a.example , https://a.example ,https://b.example ", notes=[])
    assert got == ["https://a.example", "https://b.example"]


def test_host_is_lowercased_with_a_note():
    notes = []
    assert _parse_origins("https://SHEAF.example", notes=notes) == ["https://sheaf.example"]
    assert notes and "normalised" in notes[0]


def test_port_is_part_of_the_origin():
    assert _parse_origins("http://127.0.0.1:4173", notes=[]) == ["http://127.0.0.1:4173"]


def test_wildcard_refused():
    """Matches the wildcard branch's OWN wording, not just any refusal: with
    that branch gone, '*' still fails the scheme rule, but the operator gets
    "must start with http://" for a value where the real answer is "list your
    origins". A mutation probe caught exactly that."""
    with pytest.raises(ConfigError, match="listed explicitly"):
        _parse_origins("*", notes=[])


@pytest.mark.parametrize("bad", [
    "https://sheaf.example/",            # THE one that matters: exact-string match
    "https://sheaf.example/app",
    "https://sheaf.example?x=1",
    "https://sheaf.example#frag",
])
def test_anything_past_the_host_is_refused(bad):
    """A browser sends `scheme://host[:port]` and Starlette compares strings,
    so a trailing slash silently refuses every cross-origin request."""
    with pytest.raises(ConfigError) as e:
        _parse_origins(bad, notes=[])
    assert "https://sheaf.example" in str(e.value)  # the message names the fix


@pytest.mark.parametrize("bad", ["sheaf.example", "ftp://sheaf.example", "//sheaf.example"])
def test_scheme_required(bad):
    with pytest.raises(ConfigError, match="http"):
        _parse_origins(bad, notes=[])


def test_missing_host_refused():
    with pytest.raises(ConfigError, match="no host"):
        _parse_origins("https://", notes=[])


def test_empty_refused():
    with pytest.raises(ConfigError, match="empty"):
        _parse_origins(" , ", notes=[])


def test_mixed_schemes_refused():
    """Dev config left in a deployment (or vice versa) — half of it cannot work."""
    with pytest.raises(ConfigError, match="mixes http and https"):
        _parse_origins("http://localhost:4173,https://sheaf.example", notes=[])


def test_same_scheme_many_origins_is_fine():
    assert len(_parse_origins("https://a.example,https://b.example,https://c.example", notes=[])) == 3


def test_the_shipped_default_survives_its_own_rules():
    assert config.CORS_ORIGINS == ["http://localhost:4173", "http://127.0.0.1:4173"]


def test_cors_middleware_uses_the_validated_list():
    """The wildcard ban is worth nothing if the app doesn't read this list."""
    from app.main import app
    cors = [m for m in app.user_middleware if "CORSMiddleware" in str(m)]
    assert cors, "CORS middleware not installed"
    assert cors[0].kwargs["allow_origins"] == config.CORS_ORIGINS


# ---------------------------------------------------------------------------
# HTTPS detection + HSTS
# ---------------------------------------------------------------------------

class FakeURL:
    def __init__(self, scheme):
        self.scheme = scheme


class FakeRequest:
    def __init__(self, scheme="http", headers=None):
        self.url = FakeURL(scheme)
        self.headers = headers or {}


def test_direct_tls_is_https():
    assert transport.request_is_https(FakeRequest(scheme="https")) is True


def test_plain_http_is_not_https():
    assert transport.request_is_https(FakeRequest()) is False


def test_forwarded_proto_ignored_without_trust_proxy(monkeypatch):
    """Default posture: anyone who can reach uvicorn directly could otherwise
    pin a year of HSTS onto the domain with one forged header."""
    monkeypatch.setattr(config, "TRUST_PROXY", False)
    req = FakeRequest(headers={"x-forwarded-proto": "https"})
    assert transport.request_is_https(req) is False


def test_forwarded_proto_honored_with_trust_proxy(monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    req = FakeRequest(headers={"x-forwarded-proto": "https"})
    assert transport.request_is_https(req) is True


def test_forwarded_proto_http_stays_insecure(monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    assert transport.request_is_https(FakeRequest(headers={"x-forwarded-proto": "http"})) is False


def test_forwarded_proto_takes_the_first_hop(monkeypatch):
    """`X-Forwarded-Proto: https, http` — the browser-facing hop is first."""
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    assert transport.request_is_https(FakeRequest(headers={"x-forwarded-proto": "https, http"})) is True
    assert transport.request_is_https(FakeRequest(headers={"x-forwarded-proto": "http, https"})) is False


def test_no_hsts_on_plain_http(client):
    """A stray HSTS header from http://localhost:8000 would pin every other
    localhost project in that browser profile to HTTPS."""
    r = client.get("/api/health")
    assert r.status_code == 200
    assert "strict-transport-security" not in {k.lower() for k in r.headers}


def test_no_hsts_from_a_forged_header(client, monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", False)
    r = client.get("/api/health", headers={"X-Forwarded-Proto": "https"})
    assert "strict-transport-security" not in {k.lower() for k in r.headers}


def test_hsts_when_the_proxy_is_trusted(client, monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    r = client.get("/api/health", headers={"X-Forwarded-Proto": "https"})
    assert r.headers["strict-transport-security"] == transport.HSTS_VALUE
    assert "max-age=" in r.headers["strict-transport-security"]


def test_hsts_reaches_cors_preflight_responses(client, monkeypatch):
    """CORSMiddleware answers preflights itself without calling the app, so
    this only holds because the HSTS middleware is registered outside it."""
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    r = client.options("/api/quotes", headers={
        "Origin": config.CORS_ORIGINS[0],
        "Access-Control-Request-Method": "GET",
        "X-Forwarded-Proto": "https",
    })
    assert r.status_code == 200
    assert r.headers["strict-transport-security"] == transport.HSTS_VALUE


def test_hsts_on_error_responses_too(client, monkeypatch):
    monkeypatch.setattr(config, "TRUST_PROXY", True)
    r = client.get("/api/cot", headers={"X-Forwarded-Proto": "https"})
    assert r.status_code == 401
    assert "strict-transport-security" in {k.lower() for k in r.headers}


# ---------------------------------------------------------------------------
# Fail loud, for real
# ---------------------------------------------------------------------------

def _boot(cors_value):
    """Import the app in a fresh interpreter with SHEAF_CORS set. Returns
    (returncode, stderr). Nothing is served and the scheduler is disabled."""
    env = {**os.environ, "SHEAF_CORS": cors_value, "GRAINFLOW_CORS": "",
           "GF_DISABLE_SCHEDULER": "1"}
    p = subprocess.run([sys.executable, "-c", "import app.main"],
                       cwd=str(BACKEND_DIR), env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, p.stderr


def test_a_bad_origin_list_stops_the_process():
    code, err = _boot("https://sheaf.example/")
    assert code != 0, "the app started with an origin list that matches nothing"
    assert "ConfigError" in err and "trailing slash" in err


def test_a_wildcard_stops_the_process():
    code, err = _boot("*")
    assert code != 0
    assert "ConfigError" in err


def test_a_good_origin_list_boots():
    """The control: same rig, valid value, exit 0 — so the failures above are
    the validation talking and not a broken subprocess harness."""
    code, err = _boot("https://sheaf.example,https://www.sheaf.example")
    assert code == 0, err
