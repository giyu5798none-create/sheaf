"""C3: the frontend dev server's security headers (frontend/serve.py).
G3: and the API-origin meta tag it injects into index.html.

Lives in the backend suite because it IS the repo's server-behavior test
home (the frontend has no test runner by design); the FIXLOG's C3 entry
promised exactly these assertions. Each test boots serve.py as a subprocess
on an ephemeral loopback port — stdlib http.server, no network beyond
127.0.0.1, ~1s each."""
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request
from collections import namedtuple
from pathlib import Path

import pytest

SERVE = Path(__file__).resolve().parent.parent.parent / "frontend" / "serve.py"

Page = namedtuple("Page", "headers body")


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def serve_page():
    """Factory: boot serve.py (optionally with the API-origin env var), fetch
    /, return its headers and body; guarantees teardown.

    `host` sets the Host header, which decides which loopback spelling the
    injected meta tag names."""
    procs = []

    def _boot(api_env=None, var="SHEAF_API", host=None):
        port = _free_port()
        env = {**os.environ}
        env.pop("SHEAF_API", None)
        env.pop("GRAINFLOW_API", None)
        if api_env:
            env[var] = api_env
        p = subprocess.Popen([sys.executable, str(SERVE), str(port)], env=env,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        procs.append(p)
        headers = {"Host": f"{host}:{port}"} if host else {}
        req = urllib.request.Request(f"http://127.0.0.1:{port}/", headers=headers)
        deadline = time.time() + 10
        while True:
            try:
                with urllib.request.urlopen(req, timeout=1) as r:
                    return Page(dict(r.headers), r.read().decode("utf-8"))
            except OSError:
                if time.time() > deadline or p.poll() is not None:
                    raise RuntimeError("serve.py did not come up")
                time.sleep(0.05)

    yield _boot
    for p in procs:
        p.terminate()
        p.wait(timeout=5)


def _meta_api(html):
    m = re.search(r'<meta\s+name="sheaf-api"\s+content="([^"]*)"', html)
    assert m, "no <meta name=\"sheaf-api\"> in the served index.html"
    return m.group(1)


def test_security_headers_present(serve_page):
    h = serve_page().headers
    csp = h["Content-Security-Policy"]
    assert "default-src 'self'" in csp
    assert "script-src 'self'" in csp          # the XSS backstop C3 shipped
    assert "img-src 'self' data: blob:" in csp  # chart PNG export depends on blob:
    assert "frame-ancestors 'none'" in csp
    # dev default: connect-src allows both loopback spellings of the backend
    assert "http://127.0.0.1:8000" in csp and "http://localhost:8000" in csp
    assert h["X-Content-Type-Options"] == "nosniff"
    assert h["Referrer-Policy"] == "no-referrer"
    assert h["Cache-Control"] == "no-store"


def test_sheaf_api_env_reshapes_connect_src(serve_page):
    csp = serve_page(api_env="https://api.example.com").headers["Content-Security-Policy"]
    connect = next(d for d in csp.split("; ") if d.startswith("connect-src"))
    assert "https://api.example.com" in connect
    assert "127.0.0.1:8000" not in connect  # override replaces the dev default


def test_legacy_grainflow_api_env_still_honored(serve_page):
    """E3 deprecated fallback — REMOVE this test with the shim (2026-10-23)."""
    csp = serve_page(api_env="https://old.example.com",
                     var="GRAINFLOW_API").headers["Content-Security-Policy"]
    connect = next(d for d in csp.split("; ") if d.startswith("connect-src"))
    assert "https://old.example.com" in connect


# ---------------------------------------------------------------------------
# G3: the API-origin meta tag
# ---------------------------------------------------------------------------

def test_dev_server_fills_in_the_api_meta_tag(serve_page):
    """index.html ships `content=""` (same origin — the deployed shape). Dev
    is the exception, so the dev server fills it in."""
    assert _meta_api(serve_page().body) == "http://127.0.0.1:8000"


def test_meta_tag_follows_the_host_spelling(serve_page):
    """localhost and 127.0.0.1 are different origins to a browser; matching
    the two keeps dev off whichever spelling SHEAF_CORS omitted."""
    assert _meta_api(serve_page(host="localhost").body) == "http://localhost:8000"


def test_meta_tag_and_connect_src_come_from_one_value(serve_page):
    """The invariant worth having: the dev server cannot point the page at an
    origin its own CSP forbids."""
    page = serve_page(api_env="https://api.example.com")
    api = _meta_api(page.body)
    assert api == "https://api.example.com"
    assert api in page.headers["Content-Security-Policy"]


def test_content_length_matches_the_rewritten_body(serve_page):
    """The meta tag is substituted after the file is read, so the length has
    to be recomputed — a stale one truncates the app shell."""
    page = serve_page(api_env="https://a-much-longer-api-origin.example.com")
    assert int(page.headers["Content-Length"]) == len(page.body.encode("utf-8"))
    assert page.body.rstrip().endswith("</html>")
