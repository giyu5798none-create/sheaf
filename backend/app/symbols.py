"""Internal ⇄ vendor symbol map + per-contract quote metadata.

This is the single table to roll when contract months expire (a startup check
warns when a mapped contract's newest bar is stale). Yahoo month codes:
F=Jan G=Feb H=Mar J=Apr K=May M=Jun N=Jul Q=Aug U=Sep V=Oct X=Nov Z=Dec.

Units verified against Yahoo live (2026-07-17): CBOT grains arrive in US cents
(USX) = the fixtures' ¢/bu and ¢/lb; ZM in USD ($/ton), ZR in USD ($/cwt).
Zero conversion needed. `quote`/`tick` mirror frontend/src/data.js so the
backend can tick-snap defensively before storing.
"""

# internal -> Yahoo symbol (None = no free source; frontend keeps it simulated).
# Grains use explicit month contracts (roll table); everything else uses
# continuous =F (Yahoo auto-rolls front month) or spot =X. Verified 2026-07-18.
YAHOO = {
    # Grains & Oilseeds
    "ZC": "ZCZ26.CBT",
    "ZW": "ZWU26.CBT",
    "KE": "KEU26.CBT",
    "ZS": "ZSX26.CBT",
    "ZM": "ZMZ26.CBT",
    "ZL": "ZLZ26.CBT",
    "ZO": "ZOU26.CBT",
    "ZR": "ZRU26.CBT",
    "RS": None,    # ICE canola — Yahoo ALTSYMBOL stub, no price data
    # Euronext (MATIF)
    "EBM": None,   # no free feed (EBM=F is Micro Bitcoin!)
    "ECO": None,   # Not Found
    "EMA": None,   # Not Found
    # Energy
    "CL": "CL=F", "NG": "NG=F", "HO": "HO=F", "RB": "RB=F", "BZ": "BZ=F",
    # Metals
    "GC": "GC=F", "SI": "SI=F", "HG": "HG=F", "PL": "PL=F",
    "PA": "PA=F", "ALI": "ALI=F", "HRC": "HRC=F",
    # Softs (ICE)
    "CT": "CT=F", "KC": "KC=F", "SB": "SB=F", "CC": "CC=F", "OJ": "OJ=F", "LBS": "LBS=F",
    # Livestock & Dairy (CME) — incl. the CME dairy complex
    "LE": "LE=F", "GF": "GF=F", "HE": "HE=F", "DC": "DC=F",
    "GDK": "GDK=F", "CSC": "CSC=F", "CB": "CB=F", "GNF": "GNF=F", "DY": "DY=F", "PRK": "PRK=F",
    # Equity Indices
    "ES": "ES=F", "NQ": "NQ=F", "YM": "YM=F", "RTY": "RTY=F",
    # FX & Dollar (spot; BRL=X / UAH=X are the USD→X crosses)
    "EURUSD": "EURUSD=X", "GBPUSD": "GBPUSD=X", "USDJPY": "JPY=X",
    "USDCAD": "CAD=X", "AUDUSD": "AUDUSD=X", "USDBRL": "BRL=X", "USDUAH": "UAH=X",
    "DX": "DX-Y.NYB",  # DX=F is Not Found; the ICE index quote works
}

# Minimal quote metadata for defensive tick-snapping (matches data.js CONTRACTS).
QUOTE_META = {
    "ZC": {"quote": "eighths", "tick": 0.25},
    "ZW": {"quote": "eighths", "tick": 0.25},
    "KE": {"quote": "eighths", "tick": 0.25},
    "ZS": {"quote": "eighths", "tick": 0.25},
    "ZM": {"quote": "usd2", "tick": 0.10},
    "ZL": {"quote": "usd2", "tick": 0.01},
    "ZO": {"quote": "eighths", "tick": 0.25},
    "ZR": {"quote": "usd3", "tick": 0.005},
    "RS": {"quote": "usd2", "tick": 0.10},
    "EBM": {"quote": "eur2", "tick": 0.25},
    "ECO": {"quote": "eur2", "tick": 0.25},
    "EMA": {"quote": "eur2", "tick": 0.25},
    "CL": {"quote": "usd2", "tick": 0.01},
    "NG": {"quote": "usd3", "tick": 0.001},
    "HO": {"quote": "usd4", "tick": 0.0001},
    "RB": {"quote": "usd4", "tick": 0.0001},
    "BZ": {"quote": "usd2", "tick": 0.01},
    "GC": {"quote": "usd1", "tick": 0.10},
    "SI": {"quote": "usd3", "tick": 0.005},
    "HG": {"quote": "usd4", "tick": 0.0005},
    "PL": {"quote": "usd1", "tick": 0.10},
    "CT": {"quote": "usd2", "tick": 0.01},
    "KC": {"quote": "usd2", "tick": 0.05},
    "SB": {"quote": "usd2", "tick": 0.01},
    "CC": {"quote": "usd0", "tick": 1.0},
    "OJ": {"quote": "usd2", "tick": 0.05},
    "LE": {"quote": "usd2", "tick": 0.025},
    "GF": {"quote": "usd2", "tick": 0.025},
    "HE": {"quote": "usd2", "tick": 0.025},
    "DC": {"quote": "usd2", "tick": 0.01},
    "PA": {"quote": "usd2", "tick": 0.05},
    "ALI": {"quote": "usd2", "tick": 0.25},
    "HRC": {"quote": "usd2", "tick": 1.0},
    "LBS": {"quote": "usd1", "tick": 0.5},
    "GDK": {"quote": "usd2", "tick": 0.01},
    "CSC": {"quote": "usd3", "tick": 0.001},
    "CB": {"quote": "usd2", "tick": 0.025},
    "GNF": {"quote": "usd2", "tick": 0.025},
    "DY": {"quote": "usd3", "tick": 0.025},
    "PRK": {"quote": "usd2", "tick": 0.025},
    "ES": {"quote": "usd2", "tick": 0.25},
    "NQ": {"quote": "usd2", "tick": 0.25},
    "YM": {"quote": "usd0", "tick": 1.0},
    "RTY": {"quote": "usd1", "tick": 0.10},
    "EURUSD": {"quote": "usd4", "tick": 0.0001},
    "GBPUSD": {"quote": "usd4", "tick": 0.0001},
    "USDJPY": {"quote": "usd3", "tick": 0.001},
    "USDCAD": {"quote": "usd4", "tick": 0.0001},
    "AUDUSD": {"quote": "usd4", "tick": 0.0001},
    "USDBRL": {"quote": "usd4", "tick": 0.0001},
    "USDUAH": {"quote": "usd3", "tick": 0.01},
    "DX": {"quote": "usd3", "tick": 0.005},
}

# Symbols we actually ingest (have a Yahoo mapping).
LIVE_SYMBOLS = [s for s, y in YAHOO.items() if y]
SIM_SYMBOLS = [s for s, y in YAHOO.items() if not y]


def snap(value, tick):
    """Round to the nearest tick increment (defensive; Yahoo is usually clean)."""
    if value is None or not tick:
        return value
    return round(round(value / tick) * tick, 6)
