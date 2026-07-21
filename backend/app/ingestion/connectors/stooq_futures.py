"""Stooq connector — DISABLED. Stooq's CSV endpoints (stooq.com/q/l/, /q/d/l/)
sit behind a JavaScript proof-of-work anti-bot challenge (observed 2026-07-17),
so they can't be fetched server-side without a headless browser. Kept as a
documented stub so the option is visible; Yahoo is the active unofficial feed.
"""
from .. import base


class StooqFutures(base.Connector):
    source = "stooq"
    disabled = True
    disabled_reason = "anti-bot proof-of-work challenge on CSV endpoints (2026-07-17)"
