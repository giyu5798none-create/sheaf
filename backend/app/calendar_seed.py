"""Report-calendar seed rows. Data only — no imports, no side effects.

This lives in app/ because the RUNTIME reads it: main.py's lifespan fills an
empty report_calendar on first boot. It used to live in scripts/init_db.py,
which made a running backend depend on the scripts/ package being importable —
that is, on the process's cwd / sys.path layout (DEBT-7). The dependency now
points the right way: scripts/init_db.py imports this module, never the reverse.

Mirrors the report set in frontend/src/fixtures.js reportCalendar(); `rule` is a
human-readable cadence string (computing a real next_at is a calendar-roll job's
business, not this table's).
"""

CALENDAR_SEED = [
    ("WASDE",                 "USDA OCE",       "monthly:12@12:00ET"),
    ("Export Sales",          "USDA FAS",       "weekly:Thu@08:30ET"),
    ("Crop Progress",         "USDA NASS",      "weekly:Mon@16:00ET"),
    ("Grain Transportation",  "USDA AMS",       "weekly:Thu@14:00ET"),
    ("FranceAgriMer balance", "FranceAgriMer",  "weekly:Fri@11:00CET"),
    ("Grain Stocks",          "USDA NASS",      "quarterly"),
]
