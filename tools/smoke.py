#!/usr/bin/env python3
"""Post-deploy smoke test (review prompt G3). Standard library only.

Run it immediately after every deploy and every update — it is the difference
between "the process started" and "the product works":

    python3 tools/smoke.py https://sheaf.example            # same-origin deploy
    python3 tools/smoke.py http://127.0.0.1:4173 \\
            --api http://127.0.0.1:8000                     # split origins (dev)

Exit status is 0 only if every check passed, so it drops straight into a
deploy script. WARN lines never fail the run: they flag things that are true
of a healthy deployment on a quiet day too (an upstream that last errored, a
weekend with no new CFTC report).

What it deliberately does NOT do: sign in, write anything, or send an
Authorization header. It has to be safe to point at production, so the only
authenticated behaviour it checks is that the paywall REFUSES it.
"""
import argparse
import json
import sys
import urllib.error
import urllib.request

TIMEOUT = 15
UA = "sheaf-smoke/1.0"

results = []  # (level, message) — level in {"PASS", "FAIL", "WARN"}


def record(level, message):
    results.append((level, message))
    print(f"{level:4}  {message}", flush=True)


def excerpt(text, limit=120):
    """One line, always — an error body is often an HTML page, and a raw
    slice of it would break the one-result-per-line output this script is
    read (and grepped) as."""
    return " ".join(text.split())[:limit]


def get(url, method="GET", headers=None):
    """-> (status, body_text, headers). Never raises for HTTP status; a
    transport failure comes back as status 0 with the reason as the body."""
    req = urllib.request.Request(url, method=method,
                                 headers={"User-Agent": UA, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, r.read().decode("utf-8", "replace"), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers)
    except Exception as e:                                   # DNS, TLS, refused, timeout
        return 0, f"{type(e).__name__}: {e}", {}


def check_frontend(base):
    status, body, headers = get(base + "/")
    if status != 200:
        record("FAIL", f"GET {base}/ — expected 200, got {status or 'no response'}: {excerpt(body)}")
        return
    if "Sheaf" not in body:
        record("FAIL", f"GET {base}/ — 200 but the page never says \"Sheaf\" "
                       "(wrong document root, or a proxy serving its own placeholder?)")
    else:
        record("PASS", f"GET {base}/ — 200, app shell served")

    # C3's headers are part of the security model, not a quirk of the dev
    # server: in production the reverse proxy has to re-send them, and nothing
    # else notices when it doesn't. See docs/deploy.md.
    csp = headers.get("Content-Security-Policy", "")
    if "script-src 'self'" in csp:
        record("PASS", "frontend CSP — script-src 'self' present (C3)")
    else:
        record("FAIL", "frontend CSP — script-src 'self' MISSING; the proxy is not sending "
                       "C3's headers (docs/deploy.md has the Caddy block)")
    for header, want in (("X-Content-Type-Options", "nosniff"),
                         ("Referrer-Policy", "no-referrer")):
        if headers.get(header, "").lower() == want:
            record("PASS", f"frontend {header}: {want}")
        else:
            record("FAIL", f"frontend {header} — expected {want!r}, got {headers.get(header)!r}")

    if base.startswith("https://"):
        if "max-age" in headers.get("Strict-Transport-Security", ""):
            record("PASS", "frontend HSTS present")
        else:
            record("FAIL", "frontend HSTS missing on an https deployment (docs/deploy.md)")


def check_health(api):
    status, body, _ = get(api + "/api/health")
    if status != 200:
        record("FAIL", f"GET {api}/api/health — expected 200, got {status or 'no response'}: {excerpt(body)}")
        return
    try:
        data = json.loads(body)
    except ValueError:
        record("FAIL", f"GET {api}/api/health — 200 but not JSON: {excerpt(body)}")
        return
    if data.get("ok") is not True:
        record("FAIL", f"/api/health — ok is {data.get('ok')!r}, expected true")
        return
    record("PASS", f"/api/health — ok, mode={data.get('mode')}, db={data.get('db_path')}")

    # Ingestion freshness is a WARN: one upstream erroring is a bad afternoon,
    # not a bad deploy, and the UI already tells users what is stale (E4).
    bad = [name for name, s in (data.get("sources") or {}).items()
           if isinstance(s, dict) and s.get("last_status") not in (None, "ok")]
    if bad:
        record("WARN", f"/api/health — sources not fully ok: {', '.join(sorted(bad))}")


def check_quotes(api):
    status, body, _ = get(api + "/api/quotes")
    if status != 200:
        record("FAIL", f"GET {api}/api/quotes — expected 200, got {status or 'no response'}: {excerpt(body)}")
        return
    try:
        rows = json.loads(body)
    except ValueError:
        record("FAIL", f"GET {api}/api/quotes — 200 but not JSON: {excerpt(body)}")
        return
    if not isinstance(rows, list) or not rows:
        record("FAIL", "/api/quotes — expected a non-empty array of quotes")
        return
    priced = [r for r in rows if isinstance(r, dict) and r.get("last") is not None]
    if not priced:
        record("FAIL", f"/api/quotes — {len(rows)} rows but not one carries a price "
                       "(ingestion has never succeeded against this database)")
        return
    live = sum(1 for r in priced if r.get("mode") == "delayed")
    record("PASS", f"/api/quotes — {len(rows)} instruments, {len(priced)} priced, {live} from the live feed")


def check_paywall(api):
    """A1/F3: the Pro endpoints must refuse an anonymous caller. This is the
    one check that would have caught the review's headline finding — a paywall
    that existed only in the browser."""
    status, body, _ = get(api + "/api/cot")
    if status == 401:
        try:
            detail = json.loads(body).get("detail")
        except ValueError:
            detail = None
        record("PASS", f"/api/cot unauthenticated — 401 ({detail or 'no detail'})")
    elif status == 0:
        record("FAIL", f"GET {api}/api/cot — no response: {excerpt(body)}")
    else:
        record("FAIL", f"/api/cot unauthenticated — expected 401, got {status}. "
                       "The Pro endpoints are serving anonymous callers (A1)")


def check_cors_pinned(api):
    """CORS must name the app's origin, never '*' — config._parse_origins
    refuses a wildcard at boot, so this catches a proxy adding one back."""
    status, body, headers = get(
        api + "/api/quotes", method="OPTIONS",
        headers={"Origin": "https://smoke-test.invalid",
                 "Access-Control-Request-Method": "GET"})
    allow = headers.get("Access-Control-Allow-Origin", "")
    if status == 0:
        # Without this, "nothing answered" reads exactly like "the origin was
        # refused" — the check would pass against a server that is down.
        record("FAIL", f"CORS — no response from {api}: {excerpt(body)}")
    elif allow == "*":
        record("FAIL", "CORS — Access-Control-Allow-Origin is '*'; something in front of the "
                       "app is widening it (the app itself refuses to start with '*')")
    elif allow == "https://smoke-test.invalid":
        record("FAIL", "CORS — an unknown origin was echoed back as allowed; origins are not pinned")
    else:
        record("PASS", "CORS — unknown origin refused")


def main(argv):
    ap = argparse.ArgumentParser(
        description="Smoke-test a deployed Sheaf: is the app served, is the API alive, "
                    "is the paywall real?")
    ap.add_argument("base", help="Base URL the browser app is served from, e.g. https://sheaf.example")
    ap.add_argument("--api", default=None,
                    help="API base URL, when it is NOT the same origin as `base` "
                         "(default: same origin, which is how docs/deploy.md deploys it)")
    args = ap.parse_args(argv)

    base = args.base.rstrip("/")
    api = (args.api or base).rstrip("/")
    if "://" not in base:
        ap.error("base must include a scheme, e.g. https://sheaf.example")

    print(f"Sheaf smoke test\n  app: {base}\n  api: {api}\n")
    check_frontend(base)
    check_health(api)
    check_quotes(api)
    check_paywall(api)
    check_cors_pinned(api)

    failed = sum(1 for level, _ in results if level == "FAIL")
    warned = sum(1 for level, _ in results if level == "WARN")
    passed = sum(1 for level, _ in results if level == "PASS")
    print(f"\n{passed} passed, {failed} failed, {warned} warning(s)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
