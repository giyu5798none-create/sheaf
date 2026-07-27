"""HTTPS transport policy (review prompt G3).

The app never terminates TLS itself. In the deployment docs/deploy.md
describes, Caddy holds the certificate and forwards cleartext to uvicorn on
loopback — so `request.url.scheme` is "http" on every request, forever, and
the only evidence that the *browser* connection was secure is the header the
proxy adds.

That header is also trivially forgeable by anyone who can reach uvicorn
directly, which is why it is read ONLY when TRUST_PROXY says a proxy we
control sits in front. Same convention, same flag, and the same reasoning as
auth._client_ip — see .env.example for both failure modes.

Getting this wrong in the permissive direction is not a small mistake: a
forged X-Forwarded-Proto would let an attacker who can hit the origin
directly pin a year of HSTS onto the domain. Hence: off by default.
"""
from . import config

# One year, subdomains included — the value HSTS is normally deployed with,
# and the one browsers expect before honouring a preload submission.
#
# NOTE the commitment before go-live: includeSubDomains tells the browser that
# EVERY subdomain of the host answering this request is HTTPS-only for a year.
# On a same-origin deployment (Caddy serving the app and proxying /api on one
# host) that covers the whole domain — a staging.<domain> still on plain http
# becomes unreachable in any browser that has seen this header. Drop the
# directive here if that is not true yet; docs/deploy.md's checklist asks.
HSTS_VALUE = "max-age=31536000; includeSubDomains"


def request_is_https(request):
    """True when the BROWSER's connection to us was TLS.

    Direct TLS (uvicorn with a certificate — not how we deploy, but not worth
    being wrong about) shows up in the request scheme. Behind a proxy the
    scheme is always http, so X-Forwarded-Proto carries the answer, and it is
    believed only under TRUST_PROXY. The header can name a chain of hops
    ("https, http"); the FIRST is the client-facing one.
    """
    if request.url.scheme == "https":
        return True
    if config.TRUST_PROXY:
        proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        return proto == "https"
    return False


async def hsts_middleware(request, call_next):
    """Emit HSTS on responses to secure requests, and only those.

    Sending it over plain http is meaningless (the spec says a browser must
    ignore it there — an attacker who can rewrite the response can strip it
    anyway), and on a dev box it would be an outright hazard: one stray header
    from http://localhost:8000 pins *every* localhost project to HTTPS in that
    browser profile, with nothing but chrome://net-internals to undo it.
    """
    response = await call_next(request)
    if request_is_https(request):
        response.headers["Strict-Transport-Security"] = HSTS_VALUE
    return response
