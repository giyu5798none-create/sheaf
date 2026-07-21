# Design system notes

Direction: **cinematic terminal** — a single **Chrome** theme: grey monochrome on
near-black, its ramp modeled on the login modal (#121212 card / #333 inputs /
white dot-matrix). The presentation layer borrows from the award-site references
(canvas hero, giant light-weight grotesk, scroll reveals, count-up stats,
outlined-type strips); the functional layer follows the Sitagri terminal
blueprint (dense multi-panel board, filled change cells, side panels for
FX/cash/spreads/wire).
Tokens live in `frontend/styles/tokens.css`; components reference roles, never raw hex.

## Foundations

- **Type:** Space Grotesk (display — heroes at weight 300, panel titles) + Fira Sans
  (UI) + Fira Code (numeric columns and uppercase micro-labels, 0.10–0.14em tracking).
  `font-variant-numeric: tabular-nums` on all price columns.
- **Surfaces:** page `#050505`, panel `#0c0c0d`, raised surfaces `#121214` /
  `#1a1a1d` (never pure #000). Fixed ambient silver glows behind the page.
- **Accent:** chrome silver — `--accent #c7ccd6` (text tint) / `--accent-strong
  #e8eaf0` (fills, canvas) / `--accent-ink #14161a` (ink on silver fills).
  `--field-rgb: 200, 205, 214` feeds the canvas hero and gate animations.
- **Canvas hero** (`src/fieldpulse.js`): isometric field of glowing columns pulsing
  radially — data-as-landscape. 30fps cap, pauses offscreen/hidden, static frame
  under reduced-motion.
- **Opening gate** (`src/gate.js` — "SESSION OPEN"): once per browser session, a
  full-screen pre-open terminal — feed-handshake boot log (real CT timestamps,
  randomized latencies, dated session ID), ghost PRE-OPEN type, indicative quotes
  with IND pills, and an OPEN SESSION ⏎ keycap that arms after ~1.1s. Pressing
  early prints "ENTRY QUEUED FOR OPEN" and auto-fires on arm (Globex pre-open
  behavior). Exit: soft synthesized bell (gesture-gated), radial bell-wave through
  the column field (`fieldpulse.burst()`), IND→LIVE flip, staggered chrome
  departure into the app. Esc/SKIP always live; role=dialog + focus trap + inert
  app; reduced-motion gets a static instant-armed variant with a 200ms fade;
  "Replay intro" link in the footer. Chose the terminal-boot concept over a
  camera-dolly and a hold-to-charge medallion (judged on trader credibility,
  feasibility, a11y).
- **Scroll choreography** (home): staggered line-mask headline reveal, scroll-progress
  hairline, outlined-type strips drifting with scroll, IntersectionObserver section
  reveals, count-up stats (setTimeout settle fallback for hidden tabs).
- **Glowing desk cards** (home, `src/glow.js`): Aceternity's React "GlowingEffect"
  ported to vanilla JS/CSS — pointer-chasing conic border glow (inactive-zone +
  proximity math, shortest-path angle tween, masked border ring via
  `mask-clip: padding-box, border-box` + `mask-composite: intersect`), monochrome
  silver ramp, disabled under reduced-motion. Mounted on the
  four "Pick your desk" cards, which now include a My Space card with a live
  panel count.
- **Terminal** (markets): 11-column board (Last/Chg/Chg%/Bid/Ask/High/Low/Vol/OI/Settle),
  Sitagri-style filled change chips (`--fill-up/down` with white ink), mono panel
  headers with window-control garnish, FX/cash/spreads/wire side panels.
- **Spacing:** 4pt rhythm. Radius 16px cards / 11px terminal panels.
  Motion: 150–420ms `cubic-bezier(0.16,1,0.3,1)`, all gated by `prefers-reduced-motion`.
- **Price notation:** CBOT grains in cents-and-eighths (`448'4` = 448.5¢), Euronext in €/t
  decimals — see `frontend/src/format.js`.

## Pages (hash-routed SPA)

`#/home` (default — cinematic hero) · `#/markets` (Sitagri terminal) ·
`#/contract/:sym` (candlestick chart with 7D–1Y ranges, crosshair tooltip, quote
hero, specs, related headlines, prev/next pager) · `#/news` (tagged feed + report
calendar with live countdowns) · `#/weather` (growing-region anomaly cards) ·
`#/myspace` (the trader whiteboard — see below).
**Top nav at all widths** (sidebar removed 2026-07-17): sticky `.topbar` with
brand, nav, quick-find, session chips ≥1360px; icon-only nav <900px.

## My Space (`#/myspace`) — the platform centerpiece

A free-form trader whiteboard: widgets drag anywhere (8px snap, overlap allowed,
click brings to front), resize from the SE corner, duplicate/remove from the
header, arrow-keys nudge a focused header. Layout persists to localStorage
(`grainflow-myspace-v1`, debounced 250ms with a 1s max-wait + `pagehide` flush;
corrupt state falls back to the starter desk). First visit seeds a starter layout;
"Reset desk" reseeds it. Widget registry in `src/widgets.js` wraps existing
renderers only: price chart (any contract, 7D–1Y), quote board (exchange filter,
live tick flashes), heatmap, movers, FX, cash, spreads, news wire, report
calendar, sticky notes (textarea). Page mechanics in `src/pages/myspace.js`:
delegated pointer events (3px drag threshold protects clicks, best-effort pointer
capture, window-level move/up listeners, primary-button only), per-widget
AbortControllers chained to the router's `pageSignal`, one shared `gf:tick`
dispatcher. Canvas is a dotted graph-paper surface that auto-grows.
Adversarially reviewed (3-lens workflow): confirmed findings fixed — save flush
on pagehide + max-wait, per-type config sanitize on load, seq reconciliation
against surviving ids/z.

## Micro-interactions

- **Ticker tape** under the nav on every page — 48s marquee, pauses on hover,
  static scroll under `prefers-reduced-motion`, items click through to contracts.
- **Simulated live ticks** (`startTicks` in `data.js`): every ~4s a contract moves
  a tick or two; board cells, stat tiles, heroes, and tape flash green/red
  (`.flash-up/.flash-down`). Pages subscribe via `gf:tick` with the router's
  `pageSignal()` so listeners die on navigation.
- **Session clocks**: status chips and the home brief show "closes in 5h 24m" /
  "opens in 1h 24m", computed by scanning each exchange's calendar in its own timezone.
- **Quick find**: press `/` anywhere → search contracts by symbol/name/exchange,
  arrow keys + Enter to jump. In the top bar on narrow layouts.
- Sparkline draw-in on first paint (SVG `pathLength` trick), card hover lift,
  press scale 0.97, desk-card arrow nudge. All gated by `prefers-reduced-motion`.

## Direction colors (up/down) — validated, not eyeballed

Checked with the dataviz palette validator (lightness band, chroma floor,
CVD separation, WCAG contrast) against the actual panel surfaces:

| Token | Dark | Light | Role |
|---|---|---|---|
| `--up` / `--down` | `#4ade80` / `#f97066` | `#15803d` / `#b42318` | delta **text** (≥4.5:1 on panel) |
| `--up-mark` / `--down-mark` | `#16a34a` / `#ef4444` | same as text | sparkline **marks** (dark lightness band, CVD ΔE 13.6, ≥3:1) |
| `--pole-up` / `--pole-down` | `#15803d` / `#b91c1c` | same | heatmap diverging poles |

Text and mark tokens are split on purpose: the bright pair passes text contrast but
sits outside the dark-mode mark lightness band; the deep pair is band-compliant for lines.

Red/green is the finance convention but the classic colorblind trap, so **direction is
never color-alone**: every delta has an arrow glyph, every heatmap tile a signed %,
and the futures board is the table view of the same data.

## Heatmap fill algorithm

Tile fill = mix(panel surface → pole) with strength stepped by |% change| bands
(0.25 / 0.5 / 1 / 2+), neutral gray under 0.05%. Tile text picks white or ink by the
mixed fill's luminance. 2px surface gaps between tiles, no strokes.

## Conventions for future pages

- Sparklines/lines: 2px, round joins; end-dot r3 with a 2px surface ring.
- One primary hue per chart; categorical series only with a validated palette.
- Never dual-axis; two scales → two charts or indexed series.
- Status colors (session open/closed) are separate tokens from series/direction colors.
