# FIXLOG

Running log of the review-driven fixes (prompt IDs from the July 2026 review doc).
One prompt per session; every entry lands verified.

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
