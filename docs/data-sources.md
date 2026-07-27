# Data source catalog

Every feed the platform ingests, with access method, cost, latency, and licensing
notes. Connectors live in `backend/app/ingestion/connectors/`.

> **Update (2026-07-19).** News is real: `gdelt.py` polls the GDELT DOC 2.0 ArtList
> endpoint (keyless, index updates ~15 min) every 30 min into `news_items`, served at
> `GET /api/news`. Commodity tags are honest title-keyword matches; directional impact
> is never fabricated — real items carry `impact: null` and the UI renders no bull/bear
> tag (the feed badge reads LIVE · GDELT). Euronext, NDVI, freight, USDA S&D, news NLP,
> and licensed market keys remain the roadmap below.
>
> **Update (2026-07-21).** Universe now **52 instruments** — 10 real Yahoo `=F` futures
> added (palladium PA, aluminum ALI, steel HRC, lumber LBS, and the CME dairy complex:
> Class IV milk GDK, cheese CSC, butter CB, nonfat dry milk GNF, dry whey DY, plus pork
> cutout PRK), all delayed/unofficial; 48 live / 4 sim (canola + Euronext EBM/ECO/EMA
> stay sim — no free feed; spring wheat/robusta/ethanol also have none, so were NOT faked).
>
> **Update (2026-07-18).** Phase 2 "Professional Platform" is live: universe expanded to
> **42 instruments** (energies/metals/softs/livestock/dairy/indices via Yahoo `=F`,
> spot FX via `=X`, DX via `DX-Y.NYB`; canola + Euronext remain sim), real **account
> auth** (`/api/auth/*`, SQLite users/sessions, pbkdf2), pre-login landing + login modal,
> Pro tier (My Space) with labeled simulated micro-tick preview, terminal-neutral default
> theme, and a search-first topbar.
>
> **Implementation status (2026-07-17).** Phase 1 is live: the `backend/` FastAPI
> service ingests **real** CBOT futures (Yahoo, ~10-min delayed, unofficial),
> **real** weather (Open-Meteo) and agro-climate (NASA POWER), and optional USDA
> NASS crop condition. Euronext, NDVI, freight, USDA S&D, GDELT news, and licensed
> market keys remain the roadmap below. The frontend hydrates its fixtures from
> these feeds and labels provenance (SIMULATED / DELAYED·UNOFFICIAL / MIXED). See
> `backend/README.md` for the status matrix and setup.

---

## 1. Commodity futures (the core market data)

Grain futures trade primarily on **CBOT** (Chicago Board of Trade, owned by CME Group)
and **Euronext** (Paris — MATIF contracts). Neither exchange sells cheap direct API
access to individuals; the practical route is a licensed redistributor.

### Exchanges

| Exchange | Key contracts | Direct access |
|---|---|---|
| CME / CBOT | Corn (ZC), Wheat SRW (ZW), Wheat HRW (KE), Soybeans (ZS), Soybean meal (ZM), Soybean oil (ZL), Oats (ZO), Rough rice (ZR) | CME Market Data / DataMine — enterprise pricing, real-time license fees per exchange. Delayed (10-min) data shown free on cmegroup.com but scraping violates ToS. |
| Euronext | Milling wheat (EBM/MATIF), Rapeseed (ECO), Corn (EMA) | Euronext Market Data — enterprise. Delayed quotes on euronext.com. |
| Others worth tracking later | ICE (canola via ICE Futures Canada legacy), DCE/ZCE (China — corn, soymeal), MOEX (suspended), NCDEX (India) | Varies |

### Redistributors (recommended starting points)

Re-researched against live vendor pages on **2026-07-27** (the table before this
date predated Databento's current pricing and the Euronext delayed-data
product, and overstated Barchart's free tier).

| Vendor | What you get | Cost ballpark | Notes |
|---|---|---|---|
| **Databento** | CME/CBOT/NYMEX/COMEX (`GLBX.MDP3`) — full book, OHLCV, trades, historical + live | **Self-serve.** Standard **$199/mo** (raised from $179 on 2026-06-22), Plus $1,750, Unlimited $4,500. $125 signup credits. Historical is pay-as-you-go | **The only self-serve vendor here**, and acts as *vendor of record* — it generates the venue contract itself, with instant approval for some venues/use cases, so a licence may need no sales call. **No Euronext.** |
| **Barchart OnDemand** | CBOT **and** Euronext quotes, historical, **grain cash bids** (`getGrainBids`, `getGrainInstruments`, `getUSDAGrainPrices`) | Sales-quoted only — no online payment. A *limited* trial key comes through the contact form | The only vendor covering both exchanges, and the only source of the cash-basis wedge. Quote → contract → invoice, so start the clock early. |
| **Euronext direct** | The 4 MATIF contracts we simulate (EBM/ECO/EMA + canola) | Contact form / Connect portal; delayed-data product exists | **Trap: delayed data is free for INTERNAL use only.** A customer-facing web app is external distribution and is chargeable. |
| **dxFeed** | CME + Euronext, institutional grade | Sales only | `get.dxfeed.com` is a store for feeding third-party trading platforms, **not** a redistribution licence — not useful for building this. |
| **Polygon.io / Alpaca** | No ag futures | — | Not applicable. |
| **Yahoo/stooq scraping** | Delayed ZC=F etc. | Free | What we run on today. Development only; **not licensable for a real product** — this is the G2 swap. |

**The definition that decides the fee.** Databento's licensing splits
**real-time = within 10 minutes of receipt** from **delayed = at least 10
minutes after receipt**, and calls "displaying quotes on a customer-facing web
app" *distribution* (external + commercial). Sheaf's ~10–15 min sits on that
boundary, so it is the first thing to pin down in writing. Two cheaper shapes
worth pricing at the same time: most datasets are redistributable externally
**after 24 hours**, so a T+1 tier may need no venue licence at all, and the
$125 of signup credits is enough to build and verify a connector against real
responses before committing to anything.

**Ask every vendor this before discussing price:** *"Can I display this to my
own paying subscribers on a web app, and what does that licence cost?"* Their
published pricing answers "can I receive it", which is the cheap half.

**Decision for the foundation:** connector interfaces are written against a canonical
`FuturesBar` model; `barchart.py` and `databento_cme.py` are the two first-class
implementations. Development mode uses recorded fixtures so the whole pipeline runs
without a paid key.

### Licensing reality check

Redistributing real-time exchange data to *your* users makes you a vendor in the
exchange's eyes: display vs. non-display fees, per-user reporting. The common startup
pattern — and the default here — is to show **delayed (10–15 min) data + daily
settlements** publicly and keep real-time internal until exchange agreements exist.

---

## 2. Weather

| Source | Access | Cost | Use |
|---|---|---|---|
| **Open-Meteo** | REST, no key | Free (non-commercial; cheap commercial tier) | Primary for current + forecast + ERA5 historical. Excellent uptime. |
| **NOAA CDO / NWS API** | REST, free token | Free | US station observations, drought-relevant summaries. |
| **NASA POWER** | REST, no key | Free | Agro-climate daily series (temp, precip, solar) for any lat/lon — great for growing-region baselines. |
| **ECMWF / Copernicus CDS** | API, free key | Free (rate-limited) | Seasonal forecasts, reanalysis for model features. |

Strategy: define ~20 fixed **growing-region centroids** (US Corn Belt grid, Paris
Basin, Ukraine oblasts, Argentine Pampas, Australian wheat belt, Black Sea ports…)
in `regions.py` and ingest daily series per region rather than raw gridded data.
Gridded/satellite raster work comes later.

## 3. Satellite crop condition

| Source | Access | Cost | Use |
|---|---|---|---|
| **USDA FAS Crop Explorer / GLAM** | Downloadable NDVI aggregates | Free | Regional NDVI anomalies — already aggregated to crop regions, easiest win. |
| **MODIS (NASA LP DAAC / AppEEARS)** | API, free Earthdata login | Free | 250 m NDVI/EVI 16-day composites. |
| **Sentinel-2 via Copernicus Data Space** | API, free account | Free | 10 m resolution; heavy processing — later phase. |
| **Google Earth Engine** | Python API | Free research / paid commercial | Fastest way to compute regional NDVI z-scores without hosting rasters. |

Foundation stores **regional NDVI anomaly time series** (one number per region per
composite period), not rasters.

## 4. Freight & logistics

| Source | Access | Cost | Use |
|---|---|---|---|
| **Baltic Exchange** (BDI, Panamax/Supramax routes) | Licensed feed | Paid, expensive | The reference for ocean freight. Stub connector. |
| **USDA AMS Grain Transportation Report** | Weekly report + datasets | Free | Barge rates (Mississippi), rail tariffs, ocean rates US Gulf→Japan etc. Genuinely good and free. |
| **IGC Grains Freight Index** | Weekly, semi-open | Free-ish | Cross-check series. |
| **AIS vessel tracking** (MarineTraffic, Kpler, VesselFinder) | API | Paid | Port lineups / export surveillance — later phase, high alpha. |

## 5. USDA & macro reports

| Source | Access | Cost | Use |
|---|---|---|---|
| **NASS QuickStats API** | REST, free key | Free | Acreage, condition ratings, stocks, yields — the backbone of US supply data. |
| **WASDE** (monthly) | PDF/XML release + OCE data | Free | S&D balance sheets; both structured tables and narrative → dual pipeline (see architecture). |
| **FAS PSD API** | REST, free | Free | Global production/supply/distribution by country. |
| **FAS Export Sales (weekly)** | Report/API | Free | Weekly export commitments — moves markets every Thursday. |
| **FRED** | REST, free key | Free | Rates, DXY dollar index, diesel prices — macro overlays. |

Report releases are **scheduled market events**: the calendar (WASDE dates, Export
Sales 8:30 ET Thursdays, Stocks/Acreage reports) is itself a first-class dataset
(`report_calendar` table) so the frontend can annotate price charts with them.

## 6. Geopolitical & news intelligence

| Source | Access | Cost | Use |
|---|---|---|---|
| **GDELT 2.0** | REST/BigQuery, no key | Free | Global event stream, 15-min updates; filter to conflict/trade/export-ban themes in grain geographies. |
| **News APIs** (NewsAPI, Marketaux) | REST | Freemium | Headline ingestion for the NLP pipeline. |
| **Claude API** | — | Usage-based | Entity/impact extraction from headlines & WASDE narrative (see `nlp/`). |
| Black Sea specific | UN grain-initiative trackers, ports RSS | Free | High-signal region; curated feed list. |

---

## Latency & cadence summary (drives scheduler config)

| Feed | Cadence | Typical delay | Revisions? |
|---|---|---|---|
| Futures bars | 1 min–EOD | seconds–15 min | settlement corrections |
| Weather obs | hourly | 1–3 h | yes (station QC) |
| Weather forecast | 4×/day | — | superseded each run |
| NDVI composites | 8–16 days | 2–5 days | reprocessing versions |
| USDA NASS | weekly/monthly | release-scheduled | **yes, heavily** |
| WASDE | monthly | scheduled to the second | next month supersedes |
| Export sales | weekly | scheduled | yes |
| Freight (GTR) | weekly | 1–2 days | rare |
| GDELT | 15 min | ~15 min | no |

The revision-prone sources are why the schema is bitemporal — see
[architecture.md](architecture.md#handling-late-and-revised-data).
