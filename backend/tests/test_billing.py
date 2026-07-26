"""F4 — Stripe billing: checkout, webhook, portal, tier precedence.

No network, by two independent means: the suite-wide getaddrinfo tripwire
(conftest) and the fact that every Stripe call here is monkeypatched. The
`stripe` SDK is used through module-level entry points precisely so this file
can replace them — nothing in api/billing.py holds a client object that would
have to be injected.

Signatures are REAL. `stripe.Webhook.construct_event` is left unpatched and the
tests sign payloads with the actual HMAC scheme against a test secret, so the
verification path is exercised rather than assumed — an unsigned-request test
that stubbed out verification would prove nothing about the one route with no
auth dependency in front of it.

Time is handled the conftest way: no clock freezing, just ISO stamps written
into the future or the past.
"""
import hashlib
import hmac
import json
import time
from datetime import datetime, timedelta, timezone

import pytest
import stripe

from app import config, db
from app.api import billing
from app.auth import _effective_tier, _subscription_pro
from tests.conftest import auth, make_user, q

WHSEC = "whsec_test_f4_secret"

# A root that is NOT the default pin. Since F3 the bare /api/cot returns 200 to
# free accounts (holding only their pinned root, default ZC), so it cannot prove
# a tier — a non-pinned root is the honest Pro probe: 403 free, 200 Pro.
UNPINNED = "/api/cot/ZW"


# ---------------------------------------------------------------- helpers

def iso_in(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat(timespec="seconds")


def epoch_in(**delta):
    return int((datetime.now(timezone.utc) + timedelta(**delta)).timestamp())


def sign(payload: str, secret=WHSEC, ts=None):
    """Stripe's scheme: HMAC-SHA256 over "<timestamp>.<raw body>"."""
    ts = ts or int(time.time())
    sig = hmac.new(secret.encode(), f"{ts}.{payload}".encode(), hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


def post_event(client, event, secret=WHSEC, header=True):
    # Real deliveries carry a top-level "object": "event" and the SDK reads it
    # (to tell v1 events from v2.core ones), so the envelope has to be faithful
    # or construct_event raises before verification is even reached.
    body = json.dumps({"object": "event", **event})
    headers = {"Content-Type": "application/json"}
    if header:
        headers["Stripe-Signature"] = sign(body, secret)
    return client.post("/api/billing/webhook", content=body, headers=headers)


def sub_event(eid, user_id=None, customer="cus_test", status="active",
              period_end=None, etype="customer.subscription.updated", sub_id="sub_test"):
    return {
        "id": eid, "type": etype,
        "data": {"object": {
            "id": sub_id, "customer": customer, "status": status,
            "current_period_end": period_end if period_end is not None else epoch_in(days=30),
            "metadata": {"sheaf_user_id": str(user_id)} if user_id else {},
        }},
    }


def row_for(email):
    return q("SELECT * FROM users WHERE email = ?", (email,))[0]


def fake_row(**over):
    """A dict shaped like the _account_state row, for pure resolver tests."""
    base = {"org_plan": None, "tier": "free", "trial_ends_at": None,
            "subscription_status": None, "subscription_current_period_end": None}
    base.update(over)
    return base


@pytest.fixture()
def configured(monkeypatch):
    """Billing switched ON with fake credentials. Config is read at call time
    inside billing.py, so patching the module attributes is enough — no reload,
    and the keyless tests get the real (empty) values back automatically."""
    monkeypatch.setattr(config, "STRIPE_CONFIGURED", True)
    monkeypatch.setattr(config, "STRIPE_SECRET_KEY", "sk_test_fake")
    monkeypatch.setattr(config, "STRIPE_WEBHOOK_SECRET", WHSEC)
    monkeypatch.setattr(config, "STRIPE_PRICE_MONTHLY", "price_monthly")
    monkeypatch.setattr(config, "STRIPE_PRICE_ANNUAL", "price_annual")
    monkeypatch.setattr(config, "APP_ORIGIN", "http://localhost:4173")


@pytest.fixture()
def stripe_calls(monkeypatch):
    """Records outbound Stripe calls and returns canned objects."""
    calls = {"customers": [], "sessions": [], "portals": [], "retrieves": []}

    def customer_create(**kw):
        calls["customers"].append(kw)
        # Derived from the account, not a per-test counter: the DB is
        # session-scoped, so a counter would hand "cus_fake1" to a different
        # user in every test and the customer-id lookup would match whichever
        # one got there first.
        return {"id": "cus_fake_" + kw["metadata"]["sheaf_user_id"]}

    def session_create(**kw):
        calls["sessions"].append(kw)
        return {"url": "https://checkout.stripe.com/c/pay/test", "id": "cs_test"}

    def portal_create(**kw):
        calls["portals"].append(kw)
        return {"url": "https://billing.stripe.com/p/session/test"}

    def sub_retrieve(sub_id, **kw):
        calls["retrieves"].append(sub_id)
        return {"id": sub_id, "customer": "cus_test", "status": "active",
                "current_period_end": epoch_in(days=30), "metadata": {}}

    monkeypatch.setattr(stripe.Customer, "create", staticmethod(customer_create))
    monkeypatch.setattr(stripe.checkout.Session, "create", staticmethod(session_create))
    monkeypatch.setattr(stripe.billing_portal.Session, "create", staticmethod(portal_create))
    monkeypatch.setattr(stripe.Subscription, "retrieve", staticmethod(sub_retrieve))
    return calls


# ------------------------------------------------------- keyless degrade

def test_meta_reports_billing_off_when_keyless(client):
    assert client.get("/api/meta").json()["billingConfigured"] is False


def test_meta_reports_billing_on_when_configured(client, configured):
    assert client.get("/api/meta").json()["billingConfigured"] is True


def test_keyless_billing_routes_503(client, free_user):
    """Every route degrades to an honest 503 — never a 500, never a silent
    success — and the answer does not depend on being logged in."""
    for path, hdrs in (("/api/billing/checkout", auth(free_user["token"])),
                       ("/api/billing/portal", auth(free_user["token"])),
                       ("/api/billing/webhook", {})):
        r = client.post(path, json={"plan": "monthly"}, headers=hdrs)
        assert r.status_code == 503, (path, r.text)
        assert "not configured" in r.json()["detail"]


def test_keyless_trial_path_still_works(client):
    """The pre-F4 product is intact without keys: the no-card trial still
    grants Pro and still opens the gated data routes."""
    u = make_user(client)
    assert client.post("/api/auth/upgrade", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"
    assert client.get(UNPINNED, headers=auth(u["token"])).status_code == 200


# ------------------------------------------------------------- checkout

def test_checkout_requires_auth(client, configured, stripe_calls):
    assert client.post("/api/billing/checkout", json={"plan": "monthly"}).status_code == 401


def test_checkout_rejects_unknown_plan(client, configured, stripe_calls, free_user):
    r = client.post("/api/billing/checkout", json={"plan": "lifetime"},
                    headers=auth(free_user["token"]))
    assert r.status_code == 400
    assert not stripe_calls["sessions"], "no Stripe call may happen on a bad plan"


def test_checkout_returns_url_and_correct_session_shape(client, configured, stripe_calls):
    u = make_user(client)
    r = client.post("/api/billing/checkout", json={"plan": "annual"}, headers=auth(u["token"]))
    assert r.status_code == 200
    assert r.json()["url"].startswith("https://checkout.stripe.com/")
    s = stripe_calls["sessions"][-1]
    assert s["mode"] == "subscription"
    assert s["line_items"][0]["price"] == "price_annual"
    # The launch-lock coupon capability rides on this flag.
    assert s["allow_promotion_codes"] is True
    # Both identity routes must be present — the webhook depends on at least
    # one of them surviving whatever order the events arrive in.
    uid = str(row_for(u["email"])["id"])
    assert s["client_reference_id"] == uid
    assert s["subscription_data"]["metadata"]["sheaf_user_id"] == uid
    # Query before the fragment, or the app never sees the result server-side.
    assert s["success_url"] == "http://localhost:4173/?checkout=success#/upgrade"
    assert s["cancel_url"] == "http://localhost:4173/?checkout=cancelled#/upgrade"


def test_checkout_creates_customer_once_then_reuses(client, configured, stripe_calls):
    u = make_user(client)
    client.post("/api/billing/checkout", json={"plan": "monthly"}, headers=auth(u["token"]))
    cus = row_for(u["email"])["stripe_customer_id"]
    assert cus and cus.startswith("cus_fake")
    client.post("/api/billing/checkout", json={"plan": "monthly"}, headers=auth(u["token"]))
    assert len(stripe_calls["customers"]) == 1, "second checkout must reuse the customer"
    assert row_for(u["email"])["stripe_customer_id"] == cus


def test_checkout_does_not_grant_pro(client, configured, stripe_calls):
    """Starting checkout is not paying. Only the webhook moves access."""
    u = make_user(client)
    client.post("/api/billing/checkout", json={"plan": "monthly"}, headers=auth(u["token"]))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "free"
    assert client.get(UNPINNED, headers=auth(u["token"])).status_code == 403


# --------------------------------------------------------------- portal

def test_portal_409_without_billing_history(client, configured, stripe_calls):
    u = make_user(client)
    r = client.post("/api/billing/portal", headers=auth(u["token"]))
    assert r.status_code == 409
    assert not stripe_calls["portals"]


def test_portal_returns_url_after_checkout(client, configured, stripe_calls):
    u = make_user(client)
    client.post("/api/billing/checkout", json={"plan": "monthly"}, headers=auth(u["token"]))
    r = client.post("/api/billing/portal", headers=auth(u["token"]))
    assert r.status_code == 200
    assert r.json()["url"].startswith("https://billing.stripe.com/")
    assert stripe_calls["portals"][-1]["return_url"] == "http://localhost:4173/#/account"


# -------------------------------------------------------------- webhook

def test_webhook_rejects_unsigned(client, configured):
    """The route has no auth dependency — the signature IS the authentication.
    Without this check it would be an anonymous 'make me Pro' endpoint."""
    u = make_user(client)
    ev = sub_event("evt_unsigned", user_id=row_for(u["email"])["id"])
    r = post_event(client, ev, header=False)
    assert r.status_code == 400
    assert row_for(u["email"])["subscription_status"] is None


def test_webhook_rejects_wrong_secret(client, configured):
    u = make_user(client)
    ev = sub_event("evt_badsig", user_id=row_for(u["email"])["id"])
    assert post_event(client, ev, secret="whsec_attacker").status_code == 400
    assert row_for(u["email"])["subscription_status"] is None
    assert not q("SELECT 1 FROM billing_events WHERE id = ?", ("evt_badsig",))


def test_webhook_rejects_malformed_payload(client, configured):
    body = "{not json"
    r = client.post("/api/billing/webhook", content=body,
                    headers={"Stripe-Signature": sign(body)})
    assert r.status_code == 400


def test_checkout_completed_grants_pro(client, configured, stripe_calls):
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    ev = {"id": "evt_done_1", "type": "checkout.session.completed",
          "data": {"object": {"id": "cs_1", "customer": "cus_done1",
                              "client_reference_id": str(uid), "subscription": "sub_done1"}}}
    assert post_event(client, ev).status_code == 200
    me = client.get("/api/auth/me", headers=auth(u["token"])).json()
    assert me["effectiveTier"] == "pro"
    assert me["subscription"]["status"] == "active"
    assert me["subscription"]["currentPeriodEnd"] > datetime.now(timezone.utc).isoformat()
    # Pro access is real, not cosmetic.
    assert client.get(UNPINNED, headers=auth(u["token"])).status_code == 200
    # users.tier is deliberately untouched — billing state is resolved, not stored.
    assert row_for(u["email"])["tier"] == "free"
    assert row_for(u["email"])["stripe_customer_id"] == "cus_done1"


def test_webhook_is_idempotent(client, configured, stripe_calls):
    """Stripe retries until 2xx and can redeliver regardless; a repeat must be
    acknowledged without re-applying."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    ev = sub_event("evt_dup", user_id=uid, period_end=epoch_in(days=30))
    assert post_event(client, ev).json() == {"ok": True}
    first_end = row_for(u["email"])["subscription_current_period_end"]

    # Same event id, different contents: if it were re-applied the stored
    # period end would move, which is exactly what must NOT happen.
    replay = sub_event("evt_dup", user_id=uid, status="canceled", period_end=epoch_in(days=999))
    r = post_event(client, replay)
    assert r.status_code == 200 and r.json()["duplicate"] is True
    after = row_for(u["email"])
    assert after["subscription_current_period_end"] == first_end
    assert after["subscription_status"] == "active"
    assert len(q("SELECT 1 FROM billing_events WHERE id = ?", ("evt_dup",))) == 1


def test_failed_apply_records_no_event_so_retry_works(client, configured):
    """The idempotency row and the state write share one transaction: if
    applying raises, neither is committed and Stripe's retry does real work.
    Recording first would turn a transient failure into permanent loss."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]

    def boom(conn, sub):
        raise RuntimeError("transient")

    # A nested context, NOT monkeypatch.undo(): the `configured` fixture shares
    # this test's function-scoped monkeypatch instance, so undo() would also
    # un-configure billing and the retry below would 503.
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(billing, "_apply_subscription", boom)
        with pytest.raises(RuntimeError):
            post_event(client, sub_event("evt_retry", user_id=uid))
    assert not q("SELECT 1 FROM billing_events WHERE id = ?", ("evt_retry",))

    # The retry lands normally.
    assert post_event(client, sub_event("evt_retry", user_id=uid)).status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"


def test_subscription_resolves_by_customer_id_without_metadata(client, configured, stripe_calls):
    """Subscriptions created in the dashboard carry no metadata; the customer
    id is the fallback link."""
    u = make_user(client)
    client.post("/api/billing/checkout", json={"plan": "monthly"}, headers=auth(u["token"]))
    cus = row_for(u["email"])["stripe_customer_id"]
    ev = sub_event("evt_bycus", user_id=None, customer=cus)
    assert post_event(client, ev).status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"


def test_unmatched_subscription_is_acknowledged_not_retried(client, configured):
    """A subscription belonging to nobody here (test noise, deleted account)
    must 200 — a 5xx would make Stripe redeliver it forever."""
    r = post_event(client, sub_event("evt_orphan", user_id=None, customer="cus_nobody"))
    assert r.status_code == 200


def test_unknown_event_type_acknowledged(client, configured):
    ev = {"id": "evt_unknown", "type": "invoice.payment_succeeded", "data": {"object": {}}}
    assert post_event(client, ev).status_code == 200
    assert q("SELECT 1 FROM billing_events WHERE id = ?", ("evt_unknown",))


def test_portal_cancel_keeps_the_period_then_lapses(client, configured):
    """The real cancellation path. Cancelling in the portal sets
    cancel_at_period_end: Stripe keeps the subscription `active` and only sends
    `deleted` once the paid period is over — so access must survive the cancel
    and end with the period, not with the click."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    post_event(client, sub_event("evt_live", user_id=uid, period_end=epoch_in(days=20)))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"

    # The cancel itself: still active, still inside the window ⇒ still Pro.
    post_event(client, sub_event("evt_will_cancel", user_id=uid, status="active",
                                 period_end=epoch_in(days=20)))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"

    # The period runs out. No cron ran — the read resolves it.
    with db.connect() as conn:
        conn.execute("UPDATE users SET subscription_current_period_end = ? WHERE id = ?",
                     (iso_in(days=-1), uid))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "free"
    assert client.get(UNPINNED, headers=auth(u["token"])).status_code == 403


def test_immediate_deletion_ends_access_now(client, configured):
    """The other cancellation path: `deleted` while time remains means the
    subscription was ended outright (refunded/voided), so access goes with it
    rather than coasting to a period end that no longer means anything."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    post_event(client, sub_event("evt_live2", user_id=uid, period_end=epoch_in(days=20)))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"

    post_event(client, sub_event("evt_gone", user_id=uid, status="canceled",
                                 period_end=epoch_in(days=20),
                                 etype="customer.subscription.deleted"))
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "free"
    assert client.get(UNPINNED, headers=auth(u["token"])).status_code == 403


def test_lost_cancel_event_still_fails_closed(client, configured):
    """The failsafe: if the cancel webhook never arrives, a stale 'active' must
    not grant Pro forever — the period end expires it on its own."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    post_event(client, sub_event("evt_stale", user_id=uid, status="active",
                                 period_end=epoch_in(days=1)))
    with db.connect() as conn:
        conn.execute("UPDATE users SET subscription_current_period_end = ? WHERE id = ?",
                     (iso_in(days=-1), uid))
    assert row_for(u["email"])["subscription_status"] == "active"
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "free"


def test_period_end_read_from_subscription_item(client, configured):
    """2025 API versions moved current_period_end onto the item — reading only
    the legacy location would silently expire every paying customer."""
    u = make_user(client)
    uid = row_for(u["email"])["id"]
    ev = {"id": "evt_item", "type": "customer.subscription.updated",
          "data": {"object": {"id": "sub_i", "customer": "cus_i", "status": "active",
                              "metadata": {"sheaf_user_id": str(uid)},
                              "items": {"data": [{"current_period_end": epoch_in(days=30)}]}}}}
    assert post_event(client, ev).status_code == 200
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"


# ---------------------------------------------- tier resolution precedence

def test_subscription_pro_requires_status_and_date():
    assert _subscription_pro(fake_row(subscription_status="active",
                                      subscription_current_period_end=iso_in(days=5)))
    # Live status but the period ran out — fails closed if a cancel event is lost.
    assert not _subscription_pro(fake_row(subscription_status="active",
                                          subscription_current_period_end=iso_in(days=-1)))
    # Dead status inside the window.
    assert not _subscription_pro(fake_row(subscription_status="incomplete_expired",
                                          subscription_current_period_end=iso_in(days=5)))
    # past_due keeps access while Stripe retries the card.
    assert _subscription_pro(fake_row(subscription_status="past_due",
                                      subscription_current_period_end=iso_in(days=5)))
    assert not _subscription_pro(fake_row())


def test_effective_tier_precedence():
    live = {"subscription_status": "active", "subscription_current_period_end": iso_in(days=5)}
    dead = {"subscription_status": "canceled", "subscription_current_period_end": iso_in(days=-5)}

    # Subscription beats an expired trial (the whole point of ordering it above).
    assert _effective_tier(fake_row(tier="pro", trial_ends_at=iso_in(days=-1), **live)) == "pro"
    assert _effective_tier(fake_row(**live)) == "pro"
    # A lapsed subscription falls through to exactly the pre-F4 trial rules.
    assert _effective_tier(fake_row(tier="pro", trial_ends_at=iso_in(days=3), **dead)) == "pro"
    assert _effective_tier(fake_row(tier="pro", trial_ends_at=iso_in(days=-1), **dead)) == "free"
    assert _effective_tier(fake_row(tier="free", **dead)) == "free"
    # Org seats outrank everything — not the member's to lose.
    assert _effective_tier(fake_row(org_plan="desk", **dead)) == "pro"
    # Grandfathered pro (no trial on record, no subscription) is untouched.
    assert _effective_tier(fake_row(tier="pro")) == "pro"


def test_org_member_unaffected_by_personal_subscription(client, configured, org_pair):
    """Sanity on the live path: an org-derived pro account stays pro no matter
    what its personal billing row says."""
    _, member = org_pair
    me = client.get("/api/auth/me", headers=auth(member["token"])).json()
    assert me["effectiveTier"] == "pro" and me["subscription"] is None


def test_me_exposes_subscription_shape(client, configured):
    u = make_user(client)
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["subscription"] is None
    post_event(client, sub_event("evt_shape", user_id=row_for(u["email"])["id"]))
    sub = client.get("/api/auth/me", headers=auth(u["token"])).json()["subscription"]
    assert set(sub) == {"status", "currentPeriodEnd", "pro"}
    assert sub["pro"] is True


def test_login_payload_carries_subscription(client, configured):
    u = make_user(client)
    post_event(client, sub_event("evt_login", user_id=row_for(u["email"])["id"]))
    r = client.post("/api/auth/login", json={"email": u["email"], "password": u["password"]})
    assert r.status_code == 200
    body = r.json()["user"]
    assert body["effectiveTier"] == "pro"
    assert body["subscription"]["status"] == "active"
