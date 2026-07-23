# FIXLOG

Running log of the review-driven fixes (prompt IDs from the July 2026 review doc).
One prompt per session; every entry lands verified.

## 2026-07-23 · A2 — Pro trial is an actual trial (14 days, one per account)

Schema: `users.trial_started_at` / `users.trial_ends_at` (nullable TEXT, ISO
UTC), added in schema.sql for fresh DBs + PRAGMA-guarded ALTERs in db._migrate
(dry-run on a DB copy first, then applied to the real DB at startup).

Backend: POST /api/auth/upgrade now starts the one-per-account trial —
tier='pro' + both stamps, 409 `trial already used` forever after
(trial_started_at is the spent marker; canceling does NOT refund it). Added
guard beyond the prompt: a pre-trial-era 'pro' account (trial columns NULL —
all 3 existing accounts) gets 409 `already pro` instead of silently bolting an
expiry onto permanent access; they stay grandfathered. `_effective_tier`
resolves an expired trial to 'free' at read time (no cron; org-derived pro
checked first, unaffected). /me, login, signup and upgrade all carry
`trialEndsAt`. Stripe TODO block sits on the upgrade endpoint (checkout
session → webhook becomes the only tier writer).

Frontend: auth.js mirrors expiry client-side (`tier()` returns free once
trial_ends_at passes — a stale localStorage session degrades on load without
waiting for /me) and exposes trialActive/trialUsed/trialDaysLeft/trialEndsAt.
Sidebar chip: `PRO · trial · Nd left` during trial, FREE after expiry (chip
follows effective tier now). #/upgrade: countdown state, "Pro active" for
grandfathered accounts, disabled "Free trial already used" + honest
no-billing-yet explanation after; 409 from a stale client handled inline.
Paywall dialog: same used-state; teaser/pricing copy now says "14-day free
trial, one per account" everywhere (no more "flips instantly" implying
forever). Account page Plan section shows countdown/end date. Offline-demo
sandbox stays repeatable by design (labeled simulation, no dead ends).

Verified: 13-step curl matrix (fresh→trial 200 with +14d stamp→/api/cot
200→second upgrade 409→sqlite3-forced expiry→/me effective free→/api/cot
403→409 still→downgrade keeps trial spent; legacy-pro 409 `already pro` with
data access intact; Alex's row untouched pro/NULL/NULL). Browser walk:
signup→trial start→chip `PRO · trial · 14d left`→Radar 5-of-5→forced
expiry→reload→chip FREE, Radar degrades to 2-of-5 with "Pro feature" rows, no
crashes on 403s, upgrade page + paywall dialog both show disabled trial-used
states; zero console errors throughout. Share bundle regen (42 modules) boots
clean. QA throwaways deleted. No pytest yet (workstream D pending) — the
prompt's trial tests go in with D1.

## 2026-07-23 · A1 — Server-side Pro tier enforcement

The paywall now exists on the server. `require_pro` dependency in
`backend/app/auth.py` (reuses `_bearer` / `_user_for_token` / `_effective_tier`,
so desk/enterprise org members qualify) applied to `GET /api/cot`,
`/api/cot/{root}`, `/api/snd/{commodity}`, `/api/curve/{root}`.
Free surface (quotes/bars/news/regions/meta/health) untouched.

Frontend: `getJSON` (live.js) attaches the session bearer (live sessions only);
errors now carry `.status`. Grain Radar degrades honestly for free users —
gated factors read "Pro feature", the composite averages the remaining factors
and the "N of 5 factors" label tracks it (401/403 cached as a GATED sentinel,
flushed on `gf:auth`). Positioning/S&D honor the teaser's `preview` flag and
skip their fetches under the paywall. Contract-page curve/COT panels stay
hidden for free users (existing only-unhide-on-good-data behavior).
`tools/build_share.py --snapshot` accepts `--token=` / `SHEAF_SNAPSHOT_TOKEN`
for full-fidelity snapshots.

Verified: curl matrix — unauth 401 `missing bearer token`, free 403
`pro required`, pro trial 200, free routes 200 unauth; browser walk as free
user (markets fine, radar 2-of-5 with honest "Pro feature" rows, positioning
paywall with zero gated fetches) and as pro trial (radar 5-of-5 with real
CFTC/PSD/curve data, positioning desk, contract panels); zero console errors.
Throwaway QA accounts deleted after verification.
