#!/usr/bin/env python3
"""Zero-dependency static server for the Sheaf frontend.

Usage: python3 serve.py [port]                              (default 4173)
       SHEAF_API=https://api.example.com python3 serve.py   (deployed API)

Security headers (review prompt C3)
-----------------------------------
Every response carries the headers in SECURITY_HEADERS. The CSP is the
structural backstop for this app's threat model: bearer tokens live in
localStorage and the UI renders through ~137 innerHTML sites behind esc() —
one future missed esc() would be an XSS, and `script-src 'self'` turns that
from token exfiltration into inert markup (no inline <script>, no on*=
handler attributes, no javascript: URLs execute).

Policy notes — the minimum the audited app needs, no more:
- style-src keeps 'unsafe-inline': the no-build UI sets style= attributes in
  template strings; nonces/hashes would need a build step and don't cover
  style attributes anyway, so tightening buys nothing here.
- fonts.googleapis.com (stylesheet) + fonts.gstatic.com (woff2) are the only
  external origins in the app — the Google Fonts pair in index.html.
- img-src has blob: for the chart PNG export (SVG serialized to a Blob and
  loaded into an <img> for canvas rasterization — contract.js) and data: for
  inline-URI icons.
- connect-src is 'self' plus the backend origin(s): set SHEAF_API in the
  environment (same convention the app reads as window.SHEAF_API) so a
  deployed copy points at its real API without editing code.

Telling the PAGE where the API is (G3)
--------------------------------------
index.html carries `<meta name="sheaf-api" content="">` — empty meaning "same
origin as this page", which is how the documented deployment runs (one proxy
serving the static files and proxying /api). That default is wrong for dev,
where the frontend is on 4173 and the backend on 8000, so this server fills
the tag in as it serves index.html, from the SAME api_origins() value that
feeds connect-src above. One source, so the dev server can never point the
page at an origin its own CSP forbids.

The tag exists because an inline <script> setting a global is blocked by the
CSP above; a <meta> is not a script, costs no extra request, and is readable
before any module runs. src/config.js reads it.

ANY future deploy that serves the frontend some other way (nginx, Caddy, a
PaaS) must replicate these headers — they are part of the app's security
model, not a quirk of this dev server. docs/deploy.md ports them into a Caddy
config verbatim; see also backend/README.md.
"""
import io
import os
import re
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)
INDEX = os.path.join(ROOT, "index.html")


def api_origins():
    """Backend origin(s) allowed by connect-src.

    SHEAF_API (full URL) overrides; default is the local dev backend under
    either loopback spelling. GRAINFLOW_API is the pre-rebrand spelling —
    deprecated fallback, REMOVE AFTER 2026-10-23 (see src/storage.js).
    """
    raw = (os.environ.get("SHEAF_API", "").strip()
           or os.environ.get("GRAINFLOW_API", "").strip())
    if not raw:
        return ["http://127.0.0.1:8000", "http://localhost:8000"]
    parts = urlsplit(raw if "//" in raw else "//" + raw, scheme="http")
    return [f"{parts.scheme}://{parts.netloc}"] if parts.netloc else [raw]


CSP = "; ".join(
    [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        "connect-src 'self' " + " ".join(api_origins()),
        "base-uri 'none'",
        "frame-ancestors 'none'",
    ]
)

SECURITY_HEADERS = (
    ("Content-Security-Policy", CSP),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
)


META_RE = re.compile(r'(<meta\s+name="sheaf-api"\s+content=")([^"]*)(")')


def index_html(host_header=""):
    """index.html with the API-origin meta tag filled in for local dev.

    Prefers the api_origins() entry whose hostname matches however the browser
    reached us, so opening the app as localhost:4173 talks to localhost:8000
    and 127.0.0.1:4173 talks to 127.0.0.1:8000. They are different origins to
    a browser, and matching them keeps dev off whichever spelling the backend
    happened to leave out of SHEAF_CORS.
    """
    origins = api_origins()
    host = urlsplit("//" + host_header).hostname if host_header else None
    api = next((o for o in origins if urlsplit(o).hostname == host), origins[0])
    with open(INDEX, encoding="utf-8") as fh:
        html = fh.read()
    if META_RE.search(html):
        html = META_RE.sub(lambda m: m.group(1) + api + m.group(3), html, count=1)
    else:
        # The tag is how a deployment configures this; if someone removed it,
        # say so rather than silently serving a page that calls its own origin.
        print(f"WARNING: no <meta name=\"sheaf-api\"> in {INDEX} — the app will "
              f"assume the API is same-origin, not {api}", file=sys.stderr)
    return html.encode("utf-8")


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
    }

    def send_head(self):
        if urlsplit(self.path).path in ("/", "/index.html"):
            body = index_html(self.headers.get("Host", ""))
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return io.BytesIO(body)
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        for name, value in SECURITY_HEADERS:
            self.send_header(name, value)
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4173
    server = ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=ROOT))
    print(f"Sheaf frontend on http://127.0.0.1:{port}")
    print(f"CSP connect-src: {' '.join(api_origins())}")
    server.serve_forever()
