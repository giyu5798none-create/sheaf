"""TIERS: server-side pro gating (A1), the trial lifecycle (A2) and the
pinned-grain carve-out (F3).

The pro data routes read an empty test DB, so a pass is a 200 with an empty
payload — what these tests pin is the AUTHORIZATION layer (401 without a
bearer, 403 for free, 200 for effective-pro), which is exactly the surface
the review called decorative before A1. Trial expiry is resolved at read
time from users.trial_ends_at (no cron), so tests move time by UPDATE-ing
the stamp — see conftest's determinism note.

Since F3 the free answer is per-ROOT: an account reads COT/curve for its
pinned grain and the PSD sheet behind it (default ZC → corn), and 403s
elsewhere. So "the free matrix" below always means pinned-vs-not, never a
blanket refusal."""
from datetime import datetime, timedelta, timezone

from tests.conftest import auth, make_user, q

PRO_ROUTES = ["/api/cot", "/api/cot/ZC", "/api/snd/corn", "/api/curve/ZC"]
# What a free account may NOT read while pinned to the default ZC.
LOCKED_ROUTES = ["/api/cot/ZW", "/api/cot/ZS", "/api/snd/wheat", "/api/snd/soybeans",
                 "/api/curve/ZW", "/api/curve/KE"]
PIN_DETAIL = "pro required — or pin this grain"


def _past():
    return (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="seconds")


def _set_pin(client, user, value):
    """Write the pin through the same generic KV route the client uses."""
    r = client.put("/api/prefs/radar.pin", json={"value": value}, headers=auth(user["token"]))
    assert r.status_code == 200
    return r


def test_pro_routes_401_without_bearer(client):
    for route in PRO_ROUTES + LOCKED_ROUTES:
        assert client.get(route).status_code == 401, route


def test_free_tier_reads_its_pinned_root_and_nothing_else(client, free_user):
    # No pin on record → ZC, so the ZC family answers and the rest 403s.
    for route in PRO_ROUTES:
        r = client.get(route, headers=auth(free_user["token"]))
        assert r.status_code == 200, route
    for route in LOCKED_ROUTES:
        r = client.get(route, headers=auth(free_user["token"]))
        assert r.status_code == 403, route
        assert r.json()["detail"] == PIN_DETAIL, route


def test_free_tier_path_params_normalize_before_the_pin_check(client, free_user):
    assert client.get("/api/cot/zc", headers=auth(free_user["token"])).status_code == 200
    assert client.get("/api/curve/zc", headers=auth(free_user["token"])).status_code == 200
    assert client.get("/api/snd/CORN", headers=auth(free_user["token"])).status_code == 200


def test_free_tier_cannot_probe_the_universe_below_the_paywall(client, free_user):
    # 403 BEFORE the 404: an unknown root must not answer differently from a
    # known-but-unpinned one, or the paywall leaks the covered universe.
    for route in ["/api/cot/XX", "/api/curve/XX", "/api/snd/caviar"]:
        r = client.get(route, headers=auth(free_user["token"]))
        assert r.status_code == 403, route
        assert r.json()["detail"] == PIN_DETAIL, route


def test_free_tier_bare_cot_returns_only_the_pinned_root(client):
    u = make_user(client)
    q("INSERT OR REPLACE INTO cot_reports (root, report_date, mm_long, mm_short, mm_net, "
      "open_interest, fetched_at) VALUES "
      "('ZC','2026-07-14',1,1,0,10,'2026-07-17T00:00:00+00:00'), "
      "('ZW','2026-07-14',2,2,0,20,'2026-07-17T00:00:00+00:00')")
    body = client.get("/api/cot", headers=auth(u["token"])).json()
    assert [r["root"] for r in body] == ["ZC"]
    _set_pin(client, u, {"root": "ZW"})
    body = client.get("/api/cot", headers=auth(u["token"])).json()
    assert [r["root"] for r in body] == ["ZW"]
    q("DELETE FROM cot_reports WHERE report_date = '2026-07-14'")


def test_pin_swap_moves_the_carve_out_on_the_next_request(client):
    u = make_user(client)
    assert client.get("/api/cot/ZW", headers=auth(u["token"])).status_code == 403
    _set_pin(client, u, {"root": "ZW"})
    # the new root opens, the old one closes — including its PSD sheet
    assert client.get("/api/cot/ZW", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/curve/ZW", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/snd/wheat", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/cot/ZC", headers=auth(u["token"])).status_code == 403
    assert client.get("/api/snd/corn", headers=auth(u["token"])).status_code == 403


def test_pinning_a_root_with_no_psd_sheet_opens_no_balance_sheet(client):
    # Meal/oil/oats/rice have no PSD series (radar.PSD_FOR), so their
    # fundamentals factor is null for EVERY tier — pinning them must not hand
    # out someone else's sheet.
    u = make_user(client)
    _set_pin(client, u, {"root": "ZM"})
    assert client.get("/api/cot/ZM", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/curve/ZM", headers=auth(u["token"])).status_code == 200
    for commodity in ("corn", "wheat", "soybeans"):
        r = client.get(f"/api/snd/{commodity}", headers=auth(u["token"]))
        assert r.status_code == 403, commodity


def test_malformed_pins_degrade_to_the_default_never_widen_access(client):
    # The pin is validated on READ, so a hostile blob written through the
    # generic KV can only ever cost its owner the default.
    u = make_user(client)
    for junk in [{"root": "QQ"}, {"root": ["ZW", "ZS"]}, "ZW", 42, None, {"pinned": "ZW"}]:
        _set_pin(client, u, junk)
        assert client.get("/api/cot/ZC", headers=auth(u["token"])).status_code == 200, junk
        assert client.get("/api/cot/ZW", headers=auth(u["token"])).status_code == 403, junk
    # even a value that is not JSON at rest (no client writes this — belt and braces)
    q("UPDATE user_prefs SET value = 'not json' WHERE key = 'radar.pin' AND user_id = "
      "(SELECT id FROM users WHERE email = ?)", (u["email"],))
    assert client.get("/api/cot/ZC", headers=auth(u["token"])).status_code == 200
    assert client.get("/api/cot/ZW", headers=auth(u["token"])).status_code == 403


def test_pin_is_dormant_for_pro(client):
    u = make_user(client)
    _set_pin(client, u, {"root": "ZW"})
    client.post("/api/auth/upgrade", headers=auth(u["token"]))
    for route in PRO_ROUTES + LOCKED_ROUTES:
        assert client.get(route, headers=auth(u["token"])).status_code == 200, route


def test_pro_routes_200_for_trial_pro(client, pro_user):
    for route in PRO_ROUTES:
        r = client.get(route, headers=auth(pro_user["token"]))
        assert r.status_code == 200, route


def test_pro_route_validation_still_wins_for_pro(client, pro_user):
    # unknown root/commodity is a 404 (not a tier leak) once authorized
    assert client.get("/api/cot/XX", headers=auth(pro_user["token"])).status_code == 404
    assert client.get("/api/snd/caviar", headers=auth(pro_user["token"])).status_code == 404
    assert client.get("/api/curve/XX", headers=auth(pro_user["token"])).status_code == 404


def test_radar_history_factor_gate_ignores_the_pin(client):
    # The carve-out opens TODAY's factor detail (computed client-side from the
    # live sources) for the pinned grain. Factor HISTORY is a separate Pro
    # thing and stays Pro for every root, pinned or not.
    u = make_user(client)
    body = client.get("/api/radar/history?root=ZC&days=14", headers=auth(u["token"])).json()
    assert body["detail"] == "bands"


# ---------- trial lifecycle (A2) ----------

def test_upgrade_starts_14_day_trial_once(client):
    u = make_user(client)
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 200
    ends = r.json()["trialEndsAt"]
    row = q("SELECT tier, trial_started_at, trial_ends_at FROM users WHERE email = ?",
            (u["email"],))[0]
    assert row["tier"] == "pro" and row["trial_ends_at"] == ends
    # ~14 days out (read-time math, generous half-day tolerance)
    delta = datetime.fromisoformat(ends) - datetime.now(timezone.utc)
    assert timedelta(days=13, hours=12) < delta <= timedelta(days=14)
    # the trial is spent forever: a second upgrade is refused while active…
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


def test_expired_trial_flips_effective_tier_and_gates(client):
    u = make_user(client, pro=True)
    assert client.get("/api/cot", headers=auth(u["token"])).status_code == 200
    q("UPDATE users SET trial_ends_at = ? WHERE email = ?", (_past(), u["email"]))
    r = client.get("/api/auth/me", headers=auth(u["token"]))
    assert r.json()["tier"] == "pro"              # the row keeps its state…
    assert r.json()["effectiveTier"] == "free"    # …expiry resolves at read time
    # a lapsed trial lands on the FREE shape, not a wall: the pinned grain stays
    for route in PRO_ROUTES:
        assert client.get(route, headers=auth(u["token"])).status_code == 200, route
    for route in LOCKED_ROUTES:
        assert client.get(route, headers=auth(u["token"])).status_code == 403, route
    # …and refused again after expiry (one per account, ever)
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


def test_pre_trial_era_pro_account_is_grandfathered(client):
    # Accounts upgraded before A2 existed: tier='pro', NULL trial columns.
    # They keep access forever and /upgrade refuses to bolt an expiry on.
    u = make_user(client)
    q("UPDATE users SET tier = 'pro' WHERE email = ?", (u["email"],))
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "already pro"
    assert client.get("/api/auth/me", headers=auth(u["token"])).json()["effectiveTier"] == "pro"
    assert client.get("/api/cot", headers=auth(u["token"])).status_code == 200


def test_downgrade_cancels_but_never_refunds_the_trial(client):
    u = make_user(client, pro=True)
    r = client.post("/api/auth/downgrade", headers=auth(u["token"]))
    assert r.status_code == 200 and r.json()["tier"] == "free"
    assert client.get("/api/cot/ZW", headers=auth(u["token"])).status_code == 403
    row = q("SELECT trial_started_at FROM users WHERE email = ?", (u["email"],))[0]
    assert row["trial_started_at"] is not None  # spent stays spent
    r = client.post("/api/auth/upgrade", headers=auth(u["token"]))
    assert r.status_code == 409 and r.json()["detail"] == "trial already used"


# ---------- org-derived pro ----------

def test_org_desk_member_is_pro_regardless_of_personal_tier(client, org_pair):
    owner, member = org_pair
    for u in (owner, member):
        me = client.get("/api/auth/me", headers=auth(u["token"])).json()
        assert me["tier"] == "free"             # personal tier untouched
        assert me["effectiveTier"] == "pro"     # org plan carries it
        assert me["org"]["plan"] == "desk"
        for route in PRO_ROUTES:
            assert client.get(route, headers=auth(u["token"])).status_code == 200, route


def test_org_pro_survives_individual_trial_expiry(client, org_pair):
    # Org-derived pro is checked BEFORE trial expiry in _effective_tier: an
    # org member whose personal trial lapsed keeps access through the org.
    _, member = org_pair
    q("UPDATE users SET tier = 'pro', trial_started_at = ?, trial_ends_at = ? WHERE email = ?",
      (_past(), _past(), member["email"]))
    me = client.get("/api/auth/me", headers=auth(member["token"])).json()
    assert me["effectiveTier"] == "pro"
    assert client.get("/api/cot", headers=auth(member["token"])).status_code == 200
    # restore the fixture member's personal state (session-scoped persona)
    q("UPDATE users SET tier = 'free', trial_started_at = NULL, trial_ends_at = NULL "
      "WHERE email = ?", (member["email"],))
