"""Watchlist CRUD — starred symbols per user, ANY tier.

Watchlists are the free-tier sync feature (price alerts stay the Pro
differentiator), so every endpoint authenticates but never gates on tier.
Mirrors alerts.py style: stdlib + FastAPI, db.connect() context manager,
camelCase-free minimal JSON out.

Endpoints (prefix /api/watchlist):
    GET  ""          -> {"symbols": ["ZC", ...]}   (created_at order)
    PUT  "/{symbol}" -> star   (idempotent; 422 unknown symbol; 409 over cap)
    DELETE "/{symbol}" -> unstar (idempotent; unknown/absent symbols no-op so
                          a symbol later dropped from the universe can still
                          be removed)

PUT also answers POST on the same path: main.py's CORS allow-list (off-limits
to this workstream) carries GET/POST/PATCH/DELETE but no PUT, so the browser
client stars via POST while curl/docs keep the canonical PUT.
"""
from fastapi import APIRouter, Header, HTTPException

from .. import db
from ..auth import _bearer, _user_for_token
from ..symbols import YAHOO

router = APIRouter(prefix="/api/watchlist", tags=["watchlist"])

# Hard sanity cap — not a tier gate. Deliberately ABOVE the full 52-contract
# universe so "star everything" stays legal (plus headroom for new listings);
# anything past it is a client bug or abuse.
MAX_WATCHLIST = 60


def _symbols(conn, user_id):
    rows = conn.execute(
        "SELECT symbol FROM watchlists WHERE user_id = ? ORDER BY created_at, symbol",
        (user_id,),
    ).fetchall()
    return [r["symbol"] for r in rows]


@router.get("")
def list_watchlist(authorization: str = Header(default=None)):
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        return {"symbols": _symbols(conn, user["id"])}


@router.put("/{symbol}")
@router.post("/{symbol}")  # CORS-safe alias for the browser client (see module docstring)
def star_symbol(symbol: str, authorization: str = Header(default=None)):
    sym = symbol.upper()
    if sym not in YAHOO:
        raise HTTPException(422, "unknown symbol")
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        exists = conn.execute(
            "SELECT 1 FROM watchlists WHERE user_id = ? AND symbol = ?",
            (user["id"], sym),
        ).fetchone()
        if not exists:
            n = conn.execute(
                "SELECT COUNT(*) FROM watchlists WHERE user_id = ?", (user["id"],)
            ).fetchone()[0]
            if n >= MAX_WATCHLIST:
                raise HTTPException(409, f"watchlist limit reached ({MAX_WATCHLIST})")
            conn.execute(
                "INSERT INTO watchlists (user_id, symbol, created_at) VALUES (?, ?, ?)",
                (user["id"], sym, db.now_iso()),
            )
        return {"symbols": _symbols(conn, user["id"])}


@router.delete("/{symbol}")
def unstar_symbol(symbol: str, authorization: str = Header(default=None)):
    sym = symbol.upper()
    with db.connect() as conn:
        user = _user_for_token(conn, _bearer(authorization))
        conn.execute(
            "DELETE FROM watchlists WHERE user_id = ? AND symbol = ?",
            (user["id"], sym),
        )
        return {"symbols": _symbols(conn, user["id"])}
