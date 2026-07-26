"""D1 test harness.

Isolation model
---------------
One FRESH temp SQLite DB per pytest session (the prompt's granularity). The
env seam already existed: config.py reads SHEAF_DB at import time, and its
load_dotenv(override=False) means values set BEFORE that import beat
backend/.env — so this module pins the environment first and only then do
fixtures import `app.*`. That ordering is the one hard rule of the harness;
it is why the env block below sits at module top, not inside a fixture.

The scheduler (network ingestion + cron jobs) is gated off via
GF_DISABLE_SCHEDULER=1 (see app/main.py lifespan) — no test may touch the
network. The DB is initialized by the session `client` fixture entering
TestClient's context manager, which runs the real lifespan: schema.sql +
db._migrate() + calendar seed, exactly like production boot.

Determinism / time
------------------
No now() seam was added to auth.py, deliberately (the prompt allows one "if
needed" — it is not): every time-dependent rule (trial expiry, session
expiry, sliding refresh, throttle windows) is resolved at READ time against
ISO stamps stored in the DB, so tests make time pass by UPDATE-ing the stamp,
not by freezing the clock. Real wall-clock only ever moves forward between a
seeded stamp and its assertion, which can only make an "expired" row more
expired — no flakiness window.

State hygiene
-------------
Tests share the session DB, so: every MUTATING test builds its own user via
make_user(); the session-scoped free_user / pro_user / org_* fixtures are for
READ-ONLY assertions (tier gates, shapes). make_user() also deletes the
signup-throttle rows it just spent, so creating the ~30th fixture user never
trips the real 30/15-min signup budget mid-suite; an autouse fixture wipes
login_attempts after every test for the same reason. Throttle tests therefore
seed their own rows explicitly — which doubles as the durability proof (the
429 comes from SQLite state alone, never from in-process history).
"""
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))  # `app` + `scripts` importable from any cwd

# ---- environment BEFORE any app import (config.py reads env at import) ----
_TMP = tempfile.mkdtemp(prefix="sheaf-tests-")
os.environ["SHEAF_DB"] = str(Path(_TMP) / "test.db")
# Neutralize the pre-rebrand spelling too: SHEAF_DB already wins, but an empty
# value keeps a developer's backend/.env from re-adding the deprecation note.
os.environ["GRAINFLOW_DB"] = ""
os.environ["GF_DISABLE_SCHEDULER"] = "1"
# Pin the toggles that change auth/admin behavior to their defaults, so a
# developer's backend/.env (ADMIN_TOKEN, TRUST_PROXY, data keys) can't leak
# into test semantics. Empty string ⇒ config resolves None/False, and
# load_dotenv(override=False) won't replace an existing value.
os.environ["ADMIN_TOKEN"] = ""
os.environ["TRUST_PROXY"] = ""
os.environ["NASS_API_KEY"] = ""
os.environ["FAS_API_KEY"] = ""

from fastapi.testclient import TestClient  # noqa: E402

from app import config, db  # noqa: E402  (safe: env is pinned above)
from app.main import app  # noqa: E402


def _assert_isolated():
    """Belt-and-braces: refuse to run against anything but the temp DB."""
    assert config.DB_PATH.startswith(_TMP), (
        f"test DB seam failed — config.DB_PATH={config.DB_PATH!r}; "
        "conftest env must be set before any app import")


_assert_isolated()

_EMAIL_SEQ = {"n": 0}


class ForceClient:
    """ASGI wrapper pinning scope['client'] to a chosen (host, port).

    starlette 0.41's TestClient hardcodes client=('testclient', 50000) with no
    constructor override, but two endpoints care about the peer address: the
    dev-open /api/refresh loopback check and the C6 throttle's ip:/signup:/
    join: scopes. Rewriting the ASGI scope is version-proof and exact — this
    is the same request.client the app would see from a real socket."""

    def __init__(self, inner, host, port=50000):
        self.inner, self.host, self.port = inner, host, port

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            scope = dict(scope, client=(self.host, self.port))
        await self.inner(scope, receive, send)


@pytest.fixture(scope="session")
def client():
    """The app under test. Entering the context runs the real lifespan:
    init_db (schema + migrations) on the temp DB, calendar seed, scheduler
    skipped via GF_DISABLE_SCHEDULER."""
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def loopback_client(client):
    """Same app, but the peer address is 127.0.0.1 — for the dev-open
    /api/refresh path. Depends on `client` so the lifespan/DB exist; no
    second lifespan is run (TestClient only fires it via `with`)."""
    return TestClient(ForceClient(app, "127.0.0.1"))


def client_as(host, port=50000):
    """A TestClient whose requests appear to come from `host` — for throttle
    scopes that key on the client address."""
    return TestClient(ForceClient(app, host, port))


def q(sql, args=()):
    """Direct read/write on the test DB through the app's own connection
    helper (WAL + foreign_keys=ON — ad-hoc sqlite3.connect would silently
    skip the FK pragma). Returns list of sqlite3.Row."""
    with db.connect() as conn:
        return conn.execute(sql, args).fetchall()


def clear_scopes(like):
    with db.connect() as conn:
        try:
            conn.execute("DELETE FROM login_attempts WHERE scope LIKE ?", (like,))
        except sqlite3.OperationalError:
            # The schema only exists once the `client` fixture has entered
            # TestClient and run the lifespan. A subset run holding only pure
            # unit tests (`pytest -k precedence`, `pytest tests/test_config_
            # naming.py`) never creates it, and since this runs from an autouse
            # teardown the failure turned passing tests into ERRORs — noisy in
            # exactly the situation where someone is narrowing down one test.
            # Nothing to clean when there is no table.
            pass


@pytest.fixture(autouse=True, scope="session")
def _no_external_network():
    """Tripwire for the suite's no-network rule. The scheduler gate keeps
    ingestion OFF, but a future test could still reach a connector by
    accident — and base.run would swallow the exception into an 'error'
    ingest row, passing silently while hammering a real upstream. Failing
    name resolution for anything non-local makes that mistake loud. The
    serve.py subprocess tests are separate processes (unaffected) and bind
    loopback only."""
    import socket
    real = socket.getaddrinfo
    allowed = {"127.0.0.1", "::1", "localhost", "testserver", "testclient", None, ""}

    def guarded(host, *args, **kwargs):
        if host not in allowed:
            raise RuntimeError(f"test tried to resolve external host {host!r} — "
                               "the D1 suite must never touch the network")
        return real(host, *args, **kwargs)

    socket.getaddrinfo = guarded
    yield
    socket.getaddrinfo = real


@pytest.fixture(autouse=True)
def _throttle_hygiene():
    """Wipe throttle rows after every test: ~60 tests' worth of signups and
    deliberate 401s would otherwise cross the real 15-minute budgets mid-run.
    Runs AFTER each test, so a test's own seeded rows live exactly as long as
    the test. (The C6 tests prove durability by seeding rows, not by relying
    on leftovers from earlier tests.)"""
    yield
    clear_scopes("%")


def make_user(client, password="hunter2hunter2", pro=False):
    """Fresh account via the real API. Returns {email, password, token}.
    Spends and immediately refunds its signup-throttle budget (see module
    docstring); tests that TEST the signup throttle seed rows instead."""
    _EMAIL_SEQ["n"] += 1
    email = f"d1-user-{_EMAIL_SEQ['n']}@sheaf-tests.local"
    r = client.post("/api/auth/signup", json={"email": email, "password": password})
    assert r.status_code == 201, r.text
    token = r.json()["token"]
    clear_scopes("signup:%")
    if pro:
        r2 = client.post("/api/auth/upgrade", headers=auth(token))
        assert r2.status_code == 200, r2.text
    return {"email": email, "password": password, "token": token}


def auth(token):
    return {"Authorization": f"Bearer {token}"}


# ---- session-scoped personas: READ-ONLY by convention (see module doc) ----

@pytest.fixture(scope="session")
def free_user(client):
    return make_user(client)


@pytest.fixture(scope="session")
def pro_user(client):
    """Trial-pro via the real /upgrade endpoint (A2 path)."""
    return make_user(client, pro=True)


@pytest.fixture(scope="session")
def org_pair(client):
    """(owner, member) of a desk-plan org, built entirely through the API:
    signup → POST /api/orgs (plan lands 'desk' by design) → invite → join.
    Both stay tier='free' personally — their pro is org-derived only."""
    owner = make_user(client)
    r = client.post("/api/orgs", json={"name": "D1 Test Desk"}, headers=auth(owner["token"]))
    assert r.status_code == 201, r.text
    assert r.json()["org"]["plan"] == "desk"
    r = client.post("/api/orgs/invites", json={}, headers=auth(owner["token"]))
    assert r.status_code == 201, r.text
    code = r.json()["invite"]["code"]
    member = make_user(client)
    r = client.post("/api/orgs/join", json={"code": code}, headers=auth(member["token"]))
    assert r.status_code == 200, r.text
    assert r.json()["effectiveTier"] == "pro"
    clear_scopes("join:%")
    return owner, member
