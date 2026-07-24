"""C7: SQL identifier allowlist — the guards that keep table/column NAMES
(which sqlite can't parameterize) from ever reaching an f-string SQL site
unvalidated, plus the KNOWN_TABLES ↔ schema.sql parity contract."""
import re
from pathlib import Path

import pytest

from app import db, scheduler


def test_check_ident_accepts_safe_names(client):
    assert db._check_ident("email") == "email"
    assert db._check_ident("users", table=True) == "users"
    assert db._check_ident("login_attempts", table=True) == "login_attempts"


@pytest.mark.parametrize("bad", [
    "users; DROP TABLE users", "users--", "Users", "1col", "", "col name",
    'x"y', None, 42,
])
def test_check_ident_rejects_unsafe_identifiers(bad):
    with pytest.raises(ValueError):
        db._check_ident(bad)


def test_check_ident_rejects_unknown_tables(client):
    # well-formed but not in schema.sql → refused as a TABLE…
    with pytest.raises(ValueError):
        db._check_ident("bogus_table", table=True)
    # …while still fine as a mere column identifier
    assert db._check_ident("bogus_table") == "bogus_table"


def test_upsert_validates_table_and_row_keys(client):
    with db.connect() as conn:
        with pytest.raises(ValueError):
            db.upsert(conn, "bogus_table", {"a": 1}, ("a",))
        with pytest.raises(ValueError):
            db.upsert(conn, "users", {"email; --": "x"}, ("email; --",))
    # the happy path still works (round-trip on a real table)
    with db.connect() as conn:
        db.upsert(conn, "latest_quotes",
                  {"symbol": "TEST", "last": 1.0, "source": "sim",
                   "fetched_at": db.now_iso()}, ("symbol",))
        row = conn.execute("SELECT last FROM latest_quotes WHERE symbol='TEST'").fetchone()
        assert row["last"] == 1.0
        conn.execute("DELETE FROM latest_quotes WHERE symbol='TEST'")


def test_scheduler_table_empty_rides_the_same_guard(client):
    assert scheduler._table_empty("curve_quotes") is True  # empty test DB
    with pytest.raises(ValueError):
        scheduler._table_empty("bogus_table")


def test_known_tables_matches_schema_sql(client):
    """The reciprocal keep-in-sync comment in db.py/schema.sql, made
    mechanical: every CREATE TABLE in schema.sql is allowlisted, and nothing
    is allowlisted that the schema doesn't create."""
    schema = (Path(db.__file__).resolve().parent / "schema.sql").read_text()
    created = set(re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", schema))
    assert created == set(db.KNOWN_TABLES)
