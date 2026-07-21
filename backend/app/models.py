"""Pydantic response models. Kept loose (Optional-heavy) because honest-nulls
are a feature here — Yahoo has no OI, some regions have no crop condition, and
sources degrade independently."""
from typing import List, Optional

from pydantic import BaseModel


class Bar(BaseModel):
    t: int          # epoch ms, midnight — matches frontend dailyBars() shape
    o: float
    h: float
    l: float
    c: float


class Quote(BaseModel):
    symbol: str
    last: Optional[float] = None
    prevSettle: Optional[float] = None
    dayHigh: Optional[float] = None
    dayLow: Optional[float] = None
    volume: Optional[int] = None
    oi: Optional[int] = None            # None → UI shows "—"
    month: Optional[str] = None
    history: List[float] = []
    source: str = "sim"                 # 'yahoo' | 'sim'
    mode: str = "sim"                   # 'delayed' | 'sim'
    fetchedAt: Optional[str] = None


class BarsResponse(BaseModel):
    symbol: str
    source: str
    bars: List[Bar] = []


class RegionCondition(BaseModel):
    pctGE: Optional[int] = None
    week: Optional[str] = None
    state: Optional[str] = None
    commodity: Optional[str] = None


class Region(BaseModel):
    name: str
    tempAnom: Optional[float] = None
    precipAnom: Optional[float] = None
    condition: Optional[RegionCondition] = None
    sources: dict = {}
    fetchedAt: Optional[str] = None


class SourceHealth(BaseModel):
    last_ok: Optional[str] = None
    last_status: Optional[str] = None
    configured: bool = True


class Health(BaseModel):
    ok: bool
    db_path: str
    mode: str
    sources: dict
