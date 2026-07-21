"""Barchart OnDemand connector — STUB (licensed key required, later phase).

Barchart's free personal tier + paid tiers cover BOTH CBOT and Euronext MATIF
(getQuote, getHistory, getGrainBids), making it the strongest single-vendor fit
and the path to REAL Euronext EBM/ECO/EMA quotes. When a key arrives this
becomes a drop-in for yahoo_futures under the same fetch_quotes/fetch_bars
protocol — flip it on in scheduler.py, no architecture change.
"""
from .. import base


class Barchart(base.Connector):
    source = "barchart"
    disabled = True
    disabled_reason = "needs BARCHART_API_KEY (free personal tier) — unlocks real Euronext"

    def fetch_quotes(self, conn):  # pragma: no cover — implemented when key exists
        raise NotImplementedError("Barchart quotes: add BARCHART_API_KEY and implement getQuote")

    def fetch_bars(self, conn):  # pragma: no cover
        raise NotImplementedError("Barchart bars: implement getHistory")
