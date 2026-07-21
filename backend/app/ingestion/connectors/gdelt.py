"""GDELT DOC 2.0 connector — real grain/oilseed headlines, no API key.

Feeds news_items (bitemporal-lite: seendate = observation, fetched_at =
learned). Honest by construction: commodity tags are plain title keyword
matches, and directional (bull/bear) impact is NEVER fabricated — the API
layer serves impact=null for every real item.

GDELT quirks this module codes for:
- The index updates every ~15 min; polling faster is pointless (we run 30 min).
- Malformed queries and throttling return **HTTP 200 with a plain-text error
  body** — r.json() is wrapped in try/except ValueError and a non-JSON body is
  logged as an 'error' run instead of raising past base.run().
- Default/empty User-Agents get blocked; send a real one (_HEADERS).
- `seendate` arrives as YYYYMMDDTHHMMSSZ → stored as ISO UTC; parse failures
  store NULL rather than guessing.
- OR-lists in the query MUST be parenthesized or the API rejects it.
"""
import hashlib
import re
from datetime import datetime, timedelta, timezone

import httpx

from ... import db

_URL = "https://api.gdeltproject.org/api/v2/doc/doc"
# Two ANDed OR-groups + language filter (single tunable constant; recall vs
# precision is adjusted here). The second group cuts recipe / corn-syrup noise
# from bare "corn". httpx params= handles the URL-encoding.
_QUERY = ('(wheat OR corn OR soybeans OR barley OR canola OR rapeseed OR '
          '"grain exports" OR "grain harvest" OR "crop conditions" OR USDA) '
          '(crop OR harvest OR export OR futures OR prices OR acreage OR '
          'bushels OR tonnes) sourcelang:english')
_HEADERS = {"User-Agent": "Grainflow/0.1 (demo grain dashboard)", "Accept": "application/json"}
_MAX_PER_DOMAIN = 3      # per-batch cap so one wire service can't flood the feed
_MAX_TITLE = 300
_RETENTION_DAYS = 14
_MAX_ROWS = 400

# Commodity tag from title keywords — ordered, first match wins, else None.
# Labels reuse the fixture vocabulary so existing frontend filters keep working.
# "Grains" is a deliberate catch-all LAST so corridor/logistics stories tag.
_COMMODITIES = [
    ("Milling wheat", r"\bmilling wheat\b"),
    ("Wheat", r"\bwheat\b"),
    ("Corn", r"\b(corn|maize)\b"),
    ("Soybean meal", r"\bsoy(bean)? ?meal\b"),
    ("Soybeans", r"\bsoy(a|bean|beans)?\b"),
    ("Rapeseed", r"\b(rapeseed|canola)\b"),
    ("Rough rice", r"\brice\b"),
    ("Barley", r"\bbarley\b"),
    ("Oats", r"\boats?\b"),
    ("Grains", r"\bgrains?\b"),
]

# Relevance gate: a kept title must BOTH name a commodity above AND carry a
# market-context word. Kills the lifestyle/AI-policy/sweepstakes tail that the
# broad query lets through (observed live: holiday parks, ration depots).
_MARKET = re.compile(
    r"\b(futures?|prices?|exports?|imports?|tenders?|cargo(?:es)?|shipments?|"
    r"harvest|acreage|bushels?|tonnes?|USDA|WASDE|crush|basis|crops?|"
    r"conditions?|ratings?|yields?|drought|frost|rains?|planting|sowing|"
    r"stocks|supply|demand|sales|purchases?|bookings?|corridor|mills?)\b", re.I)

# GDELT pads punctuation with spaces ("Rs 6 , 1 / 8 of an acre , 40, 000 tonnes").
_TIDY = [
    (re.compile(r"\s+([,.:;!?%)\]])"), r"\1"),
    (re.compile(r"([(\[#$])\s+"), r"\1"),
    (re.compile(r"(\d)\s*/\s*(\d)"), r"\1/\2"),
    (re.compile(r"(\d),\s+(\d{3})\b"), r"\1,\2"),   # 40, 000 → 40,000
    (re.compile(r"(\d)\.\s+(\d)"), r"\1.\2"),        # 2. 11m → 2.11m
    (re.compile(r"\.\s+(com|net|org|co|gov|edu)\b"), r".\1"),  # SaskAgToday. com
    (re.compile(r"\s{2,}"), " "),
]


def _tidy_title(title):
    for pat, rep in _TIDY:
        title = pat.sub(rep, title)
    return title.strip()


def _commodity(title):
    for label, pat in _COMMODITIES:
        if re.search(pat, title, re.I):
            return label
    return None


def _iso_seendate(s):
    try:
        return (datetime.strptime(s, "%Y%m%dT%H%M%SZ")
                .replace(tzinfo=timezone.utc).isoformat(timespec="seconds"))
    except (TypeError, ValueError):
        return None


def fetch(conn):
    """Pull ~3 days of matching articles; dedupe, tag, upsert, prune.
    Returns (status, detail, rows) for ingestion.base.run()."""
    with httpx.Client(timeout=15.0, follow_redirects=True) as client:
        r = client.get(_URL, params={
            "query": _QUERY, "mode": "ArtList", "format": "json",
            "maxrecords": 250, "timespan": "3d", "sort": "DateDesc",
        }, headers=_HEADERS)
        if r.status_code != 200:  # incl. 429 throttle — log cleanly, keep existing rows
            return ("error", f"HTTP {r.status_code} from GDELT", 0)
        try:
            payload = r.json()
        except ValueError:  # GDELT's 200-with-plain-text error/throttle body
            return ("error", f"non-JSON response: {r.text[:120]!r}", 0)

    articles = payload.get("articles", []) or []
    fetched = db.now_iso()
    kept, seen_titles, per_domain = 0, set(), {}
    for a in articles:
        url = (a.get("url") or "").strip()
        title = _tidy_title((a.get("title") or ""))[:_MAX_TITLE]
        if not title or not url.startswith("http"):
            continue
        commodity = _commodity(title)
        if commodity is None or not _MARKET.search(title):
            continue  # relevance gate: must name a commodity AND a market context
        tkey = re.sub(r"[^a-z0-9]+", " ", title.lower()).strip()
        if tkey in seen_titles:  # syndication repeats the same headline everywhere
            continue
        seen_titles.add(tkey)
        domain = a.get("domain") or None
        if domain:
            per_domain[domain] = per_domain.get(domain, 0) + 1
            if per_domain[domain] > _MAX_PER_DOMAIN:
                continue
        db.upsert(conn, "news_items", {
            "url_hash": hashlib.sha256(url.encode()).hexdigest()[:16],
            "url": url,
            "title": title,
            "domain": domain,
            "seendate": _iso_seendate(a.get("seendate")),
            "sourcecountry": a.get("sourcecountry") or None,
            "commodity": commodity,
            "source": "gdelt",
            "fetched_at": fetched,
        }, ["url_hash"])
        kept += 1

    # Retention: drop stale rows, then cap total size (newest seendate survive).
    cutoff = (datetime.now(timezone.utc)
              - timedelta(days=_RETENTION_DAYS)).isoformat(timespec="seconds")
    conn.execute("DELETE FROM news_items WHERE fetched_at < ?", (cutoff,))
    conn.execute(
        "DELETE FROM news_items WHERE url_hash IN (SELECT url_hash FROM news_items "
        "ORDER BY COALESCE(seendate,'') DESC LIMIT -1 OFFSET ?)", (_MAX_ROWS,))
    return ("ok", f"{kept}/{len(articles)} articles kept", kept)
