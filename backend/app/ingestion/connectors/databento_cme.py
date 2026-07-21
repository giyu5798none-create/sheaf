"""Databento CME connector — STUB (licensed, later phase).

Best engineering experience for CME/CBOT (clean usage-based API, historical
OHLCV cheap, live requires passed-through CME license fees). No Euronext
coverage — pair with Barchart for MATIF. Drop-in under the same protocol.
"""
from .. import base


class DatabentoCME(base.Connector):
    source = "databento"
    disabled = True
    disabled_reason = "needs DATABENTO_API_KEY (CME license for live) — historical is cheap"

    def fetch_quotes(self, conn):  # pragma: no cover
        raise NotImplementedError("Databento: implement via databento SDK when key exists")

    def fetch_bars(self, conn):  # pragma: no cover
        raise NotImplementedError("Databento: implement OHLCV schema pull")
