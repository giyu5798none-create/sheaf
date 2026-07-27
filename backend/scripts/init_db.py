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
from app.calendar_seed import CALENDAR_SEED  # noqa: E402

# CALENDAR_SEED lives in app/ so the running backend can seed an empty calendar
# without importing anything from scripts/ (G1 / DEBT-7). Re-exported here
# because this script is its historical home — `from scripts.init_db import
# CALENDAR_SEED` still resolves, it just no longer runs inside the server.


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
