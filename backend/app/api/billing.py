"""Stripe billing (prompt F4) — hosted Checkout, the webhook, and the portal.

Endpoints (prefix /api/billing): POST /checkout, POST /webhook, POST /portal.

Three rules shape this module:

1. **No card data ever reaches Sheaf.** Checkout and the billing portal are
   Stripe-hosted pages; the frontend does a full redirect to them and Stripe
   redirects back. Nothing here handles a PAN, and the C3 CSP stays intact
   because no Stripe JS is loaded either.

2. **The webhook is the only writer of billing state, and it never writes
   users.tier.** It records `stripe_customer_id`, `subscription_status` and
   `subscription_current_period_end`; `auth._effective_tier` turns those into an
   answer at READ time. Storing a resolved tier would mean a lost or
   out-of-order webhook could strand an account in the wrong plan — this way the
   period end is self-limiting and the worst case is access ending on time
   without a cancel event ever arriving. Same discipline as the A2 trial.

3. **Keyless is a supported mode, not a broken one.** With Stripe unconfigured
   every route here 503s with an honest message and the rest of the app behaves
   exactly as it did pre-F4 (one no-card 14-day trial per account). This mirrors
   NASS/FAS: a missing key degrades a feature, never the process.

Test seam: `stripe` is used through module-level calls and `config` is read at
call time, so tests monkeypatch `billing.stripe.*` and `config.STRIPE_*`
without any network (backend/tests/test_billing.py).
"""
import logging
from datetime import datetime, timezone

import stripe
from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

from .. import config, db
from ..auth import _bearer, _user_for_token

router = APIRouter(prefix="/api/billing", tags=["billing"])
log = logging.getLogger("sheaf.billing")

# Subscription events that carry the same payload shape and are applied
# identically. `created` is included even though checkout.session.completed
# usually lands first: whichever arrives first writes the state, the other is a
# no-op re-write, and neither depends on ordering.
_SUB_EVENTS = ("customer.subscription.created", "customer.subscription.updated",
               "customer.subscription.deleted")


class CheckoutIn(BaseModel):
    plan: str  # "monthly" | "annual"


def _require_configured():
    """503 rather than 500 when billing is off: it is a deployment state, not a
    bug, and the frontend uses /api/meta's billingConfigured flag to avoid
    offering checkout at all. This is the belt to that suspenders — a stale page
    or a direct POST still gets a truthful answer."""
    if not config.STRIPE_CONFIGURED:
        raise HTTPException(503, "billing is not configured on this deployment")
    stripe.api_key = config.STRIPE_SECRET_KEY


def _stripe_call(what, fn, *args, **kwargs):
    """Run a Stripe API call, turning its failures into an honest 502.

    Without this, a bad key, a rate limit or a Stripe outage surfaces as an
    unhandled 500 with a stack trace — and the upgrade page would show a generic
    error where it could say "checkout is temporarily unavailable". The detail
    sent to the client is deliberately generic: Stripe's messages can name
    internal configuration (which price id, which key) and belong in the log."""
    try:
        return fn(*args, **kwargs)
    except stripe.StripeError as exc:
        log.error("stripe %s failed: %s", what, exc)
        raise HTTPException(502, "billing is temporarily unavailable — please try again")


def _plain(obj):
    """Stripe SDK object → plain nested dicts/lists.

    The SDK's StripeObject is NOT a dict subclass: it has no .get(), and a
    missing key raises KeyError rather than returning None. Converting once at
    the boundary means everything below this line is ordinary Python with
    ordinary .get() defaults — the alternative (defensive accessors at every
    field read) is where optional-field bugs hide. to_dict() is shallow, hence
    the recursion."""
    if hasattr(obj, "to_dict"):
        obj = obj.to_dict()
    if isinstance(obj, dict):
        return {k: _plain(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_plain(v) for v in obj]
    return obj


def _iso(epoch):
    """Stripe's unix seconds → the ISO-UTC strings the rest of the schema uses
    (compared lexicographically everywhere, so the format must match exactly)."""
    if epoch is None:
        return None
    return datetime.fromtimestamp(int(epoch), timezone.utc).isoformat(timespec="seconds")


def _sub_period_end(sub):
    """Current period end, tolerating both SDK shapes.

    Stripe moved this field to the subscription item in 2025 API versions while
    older versions keep it on the subscription. Reading both means the account's
    access does not silently expire the moment the dashboard's API version
    changes — and a missing value is treated as no entitlement by
    _subscription_pro, so this failing closed is safe but wrong-feeling, hence
    the log line."""
    end = sub.get("current_period_end")
    if end is None:
        items = (sub.get("items") or {}).get("data") or []
        if items:
            end = items[0].get("current_period_end")
    if end is None:
        log.warning("subscription %s has no current_period_end", sub.get("id"))
    return end


def _price_id(plan):
    if plan == "monthly":
        return config.STRIPE_PRICE_MONTHLY
    if plan == "annual":
        return config.STRIPE_PRICE_ANNUAL
    raise HTTPException(400, "plan must be 'monthly' or 'annual'")


def _customer_for(row):
    """The account's Stripe customer id, creating it once and reusing it after.

    Reuse matters beyond tidiness: a second customer for the same person splits
    their billing history and makes the portal show only half of it. The write
    takes its own short connection because the caller is mid-request with no
    transaction of its own to join."""
    if row["stripe_customer_id"]:
        return row["stripe_customer_id"]
    customer = _stripe_call(
        "Customer.create", stripe.Customer.create,
        email=row["email"],
        # Lets a human in the Stripe dashboard map a payment back to an account
        # without a lookup, and lets the webhook resolve the user even if the
        # local write below is lost.
        metadata={"sheaf_user_id": str(row["id"])},
    )
    with db.connect() as conn:
        conn.execute("UPDATE users SET stripe_customer_id = ? WHERE id = ?",
                     (customer["id"], row["id"]))
    return customer["id"]


@router.post("/checkout")
def create_checkout(body: CheckoutIn, authorization: str = Header(default=None)):
    """Start a subscription purchase; returns {url} for a full-page redirect."""
    _require_configured()
    price = _price_id(body.plan)
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
    customer_id = _customer_for(row)
    session = _stripe_call(
        "checkout.Session.create", stripe.checkout.Session.create,
        mode="subscription",
        customer=customer_id,
        line_items=[{"price": price, "quantity": 1}],
        # The launch-lock coupon capability: Checkout shows a promo-code field
        # and validates codes against whatever coupons exist in the dashboard.
        # No code is hardcoded here, so pricing promotions never need a deploy.
        allow_promotion_codes=True,
        # Two independent ways back to the account, because webhook delivery
        # order is not guaranteed: subscription events carry the metadata even
        # when they arrive before the customer id has been written locally.
        client_reference_id=str(row["id"]),
        subscription_data={"metadata": {"sheaf_user_id": str(row["id"])}},
        # Query BEFORE the fragment: a URL fragment is client-side only and
        # never reaches the server, so the app reads location.search for the
        # result and the hash still routes to #/upgrade. (The F4 sketch wrote
        # "#/upgrade?checkout=success", where the query is part of the fragment
        # — the SPA's own parseHash strips it, and Stripe's URL validation is
        # happier with a conventional query.)
        success_url=f"{config.APP_ORIGIN}/?checkout=success#/upgrade",
        cancel_url=f"{config.APP_ORIGIN}/?checkout=cancelled#/upgrade",
    )
    return {"url": session["url"]}


@router.post("/portal")
def create_portal(authorization: str = Header(default=None)):
    """Stripe-hosted billing portal: card changes, invoices, cancellation.

    Deliberately no custom cancel UI — Stripe's portal is already correct about
    proration, dunning and invoice history, and any local copy of it would be a
    second source of truth about the customer's money."""
    _require_configured()
    token = _bearer(authorization)
    with db.connect() as conn:
        row = _user_for_token(conn, token)
    if not row["stripe_customer_id"]:
        # Never been through checkout — there is nothing to manage. 409 rather
        # than creating a customer on the spot: the portal would open on an
        # empty account and look broken.
        raise HTTPException(409, "no billing account on file")
    session = _stripe_call(
        "billing_portal.Session.create", stripe.billing_portal.Session.create,
        customer=row["stripe_customer_id"],
        return_url=f"{config.APP_ORIGIN}/#/account",
    )
    return {"url": session["url"]}


def _apply_subscription(conn, sub):
    """Write one subscription's state onto its account. Returns True if matched.

    Resolution order mirrors how reliable each link is: the metadata stamped at
    checkout is exact and travels with the event, while the customer id depends
    on a local write that may not have happened yet.
    """
    user_id = (sub.get("metadata") or {}).get("sheaf_user_id")
    row = None
    if user_id:
        row = conn.execute("SELECT id FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None and sub.get("customer"):
        row = conn.execute("SELECT id FROM users WHERE stripe_customer_id = ?",
                           (sub["customer"],)).fetchone()
    if row is None:
        # Not an error: test-mode noise, a subscription created directly in the
        # dashboard, or an account deleted since. Logged and acknowledged, never
        # retried — a 500 here would make Stripe redeliver forever.
        log.warning("subscription %s matched no account", sub.get("id"))
        return False
    conn.execute(
        "UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, ?), "
        "subscription_status = ?, subscription_current_period_end = ? WHERE id = ?",
        (sub.get("customer"), sub.get("status"), _iso(_sub_period_end(sub)), row["id"]),
    )
    return True


@router.post("/webhook")
async def webhook(request: Request, stripe_signature: str = Header(default=None)):
    """Stripe → Sheaf. Signature-verified; no auth dependency by design.

    This route is deliberately outside every auth dependency (Stripe has no
    session), so the SIGNATURE is the entire authentication story — an unsigned
    or mis-signed POST is rejected before its body is parsed as anything
    meaningful. Rejecting unsigned requests is mandatory: without it this
    endpoint would be an unauthenticated "make me Pro" button.

    FOOTGUN, deliberately explicit: signature verification runs over the RAW
    request body. `await request.body()` must happen before any parsing, and the
    raw bytes — not a re-serialized dict — go to construct_event; re-encoding
    JSON changes whitespace and key order, and the HMAC then fails on a
    perfectly valid event.
    """
    _require_configured()
    raw = await request.body()
    if not stripe_signature:
        raise HTTPException(400, "missing stripe signature")
    try:
        event = _plain(stripe.Webhook.construct_event(
            raw, stripe_signature, config.STRIPE_WEBHOOK_SECRET))
    except ValueError:
        raise HTTPException(400, "malformed webhook payload")
    except stripe.SignatureVerificationError:
        raise HTTPException(400, "invalid webhook signature")

    etype, eid = event["type"], event["id"]
    obj = (event.get("data") or {}).get("object") or {}

    # Idempotency and the state write share ONE transaction. db.connect() commits
    # only on a clean exit, so if applying raises, the event id is not recorded
    # either and Stripe's retry does real work. Recording first in its own
    # transaction would turn a transient failure into permanent data loss.
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, ?, ?)",
            (eid, etype, db.now_iso()))
        if cur.rowcount == 0:
            log.info("webhook %s (%s) already applied — acknowledged", eid, etype)
            return {"ok": True, "duplicate": True}

        if etype == "checkout.session.completed":
            # The session names the customer; the subscription carries the state.
            # Fetching it here means access starts at redirect time rather than
            # whenever the subscription event happens to arrive.
            user_id = obj.get("client_reference_id")
            if user_id and obj.get("customer"):
                conn.execute("UPDATE users SET stripe_customer_id = ? WHERE id = ?",
                             (obj["customer"], user_id))
            sub_id = obj.get("subscription")
            if sub_id:
                sub = _plain(_stripe_call("Subscription.retrieve",
                                          stripe.Subscription.retrieve, sub_id))
                if not (sub.get("metadata") or {}).get("sheaf_user_id") and user_id:
                    # Older sessions / dashboard-made subscriptions may lack the
                    # stamp; the session's own reference still identifies them.
                    sub["metadata"] = {"sheaf_user_id": user_id}
                _apply_subscription(conn, sub)
        elif etype in _SUB_EVENTS:
            _apply_subscription(conn, obj)
        else:
            # Unhandled types are recorded and acknowledged: Stripe sends
            # whatever the endpoint is subscribed to, and 4xx-ing on an event
            # this app simply does not care about would trigger pointless
            # retries and dashboard alarms.
            log.debug("webhook %s: no handler for %s", eid, etype)

    return {"ok": True}
