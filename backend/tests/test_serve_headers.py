"""C3: the frontend dev server's security headers (frontend/serve.py).

Lives in the backend suite because it IS the repo's server-behavior test
home (the frontend has no test runner by design); the FIXLOG's C3 entry
promised exactly these assertions. Each test boots serve.py as a subprocess
on an ephemeral loopback port — stdlib http.server, no network beyond
127.0.0.1, ~1s each."""
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

SERVE = Path(__file__).resolve().parent.parent.parent / "frontend" / "serve.py"


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def serve_headers():
    """Factory: boot serve.py (optionally with the API-origin env var), fetch
    /, return the response headers; guarantees teardown."""
    procs = []

    def _boot(api_env=None, var="SHEAF_API"):
        port = _free_port()
        env = {**os.environ}
        env.pop("SHEAF_API", None)
        env.pop("GRAINFLOW_API", None)
        if api_env:
            env[var] = api_env
        p = subprocess.Popen([sys.executable, str(SERVE), str(port)], env=env,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        procs.append(p)
        deadline = time.time() + 10
        while True:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1) as r:
                    return dict(r.headers)
            except OSError:
                if time.time() > deadline or p.poll() is not None:
                    raise RuntimeError("serve.py did not come up")
                time.sleep(0.05)

    yield _boot
    for p in procs:
        p.terminate()
        p.wait(timeout=5)


def test_security_headers_present(serve_headers):
    h = serve_headers()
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


def test_sheaf_api_env_reshapes_connect_src(serve_headers):
    csp = serve_headers(api_env="https://api.example.com")["Content-Security-Policy"]
    connect = next(d for d in csp.split("; ") if d.startswith("connect-src"))
    assert "https://api.example.com" in connect
    assert "127.0.0.1:8000" not in connect  # override replaces the dev default


def test_legacy_grainflow_api_env_still_honored(serve_headers):
    """E3 deprecated fallback — REMOVE this test with the shim (2026-10-23)."""
    csp = serve_headers(api_env="https://old.example.com",
                        var="GRAINFLOW_API")["Content-Security-Policy"]
    connect = next(d for d in csp.split("; ") if d.startswith("connect-src"))
    assert "https://old.example.com" in connect
