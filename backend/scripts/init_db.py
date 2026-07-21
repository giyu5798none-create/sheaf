#!/usr/bin/env python3
"""Initialize the SQLite store: apply schema.sql (idempotent) and seed the
report_calendar with the same releases the frontend fixture calendar tracks.
Safe to re-run — schema uses IF NOT EXISTS and the calendar is cleared+reseeded.

Run: <venv>/bin/python -m scripts.init_db   (from backend/, or via --app-dir)
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import db  # noqa: E402

# Mirrors the report set in frontend/src/data.js reportCalendar(); rule is a
# human-readable cadence string (real next_at computation lands with the
# calendar-roll scheduler job).
CALENDAR_SEED = [
    ("WASDE",                 "USDA OCE",       "monthly:12@12:00ET"),
    ("Export Sales",          "USDA FAS",       "weekly:Thu@08:30ET"),
    ("Crop Progress",         "USDA NASS",      "weekly:Mon@16:00ET"),
    ("Grain Transportation",  "USDA AMS",       "weekly:Thu@14:00ET"),
    ("FranceAgriMer balance", "FranceAgriMer",  "weekly:Fri@11:00CET"),
    ("Grain Stocks",          "USDA NASS",      "quarterly"),
]


def main():
    db.init_db()
    with db.connect() as conn:
        conn.execute("DELETE FROM report_calendar")
        conn.executemany(
            "INSERT INTO report_calendar (name, src, rule, next_at) VALUES (?, ?, ?, NULL)",
            CALENDAR_SEED,
        )
        n = conn.execute("SELECT COUNT(*) FROM report_calendar").fetchone()[0]
    print(f"DB ready at {db.config.DB_PATH}")
    print(f"Seeded {n} report_calendar rows.")


if __name__ == "__main__":
    main()
