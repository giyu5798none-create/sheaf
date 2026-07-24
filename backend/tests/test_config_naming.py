"""E3: the grainflow → sheaf naming migration on the backend side.

Two shims are under test, both pure functions so they can be exercised
without re-importing config (its module-level resolution already ran):
  _env             — SHEAF_* wins, GRAINFLOW_* is a deprecated fallback
  _default_db_path — sheaf.db is the default, an existing grainflow.db is
                     adopted (never moved) with a rename suggestion

REMOVE the legacy-arm tests with the shims themselves (2026-10-23).
"""
from app import config


def test_env_prefers_the_sheaf_spelling():
    notes = []
    env = {"SHEAF_DB": "/tmp/new.db", "GRAINFLOW_DB": "/tmp/old.db"}
    assert config._env("SHEAF_DB", "GRAINFLOW_DB", env=env, notes=notes) == "/tmp/new.db"
    assert notes == []  # no deprecation warning when the current name is set


def test_env_falls_back_to_legacy_and_warns_once():
    notes = []
    env = {"GRAINFLOW_DB": "/tmp/old.db"}
    assert config._env("SHEAF_DB", "GRAINFLOW_DB", env=env, notes=notes) == "/tmp/old.db"
    assert len(notes) == 1
    assert "GRAINFLOW_DB" in notes[0] and "SHEAF_DB" in notes[0]


def test_env_returns_default_when_unset_or_blank():
    notes = []
    assert config._env("SHEAF_PORT", "GRAINFLOW_PORT", "8000", env={}, notes=notes) == "8000"
    # whitespace-only counts as unset, on both spellings
    blank = {"SHEAF_PORT": "  ", "GRAINFLOW_PORT": "\t"}
    assert config._env("SHEAF_PORT", "GRAINFLOW_PORT", "8000", env=blank, notes=notes) == "8000"
    assert notes == []


def test_default_db_path_is_sheaf_db_on_a_fresh_install(tmp_path):
    notes = []
    got = config._default_db_path(tmp_path, notes)
    assert got == str((tmp_path / "sheaf.db").resolve())
    assert notes == []


def test_default_db_path_adopts_an_existing_legacy_file(tmp_path):
    legacy = tmp_path / "grainflow.db"
    legacy.write_bytes(b"")
    notes = []

    got = config._default_db_path(tmp_path, notes)

    assert got == str(legacy.resolve())
    assert len(notes) == 1 and "rename" in notes[0]
    # the point of the shim: suggest, never move
    assert legacy.exists() and not (tmp_path / "sheaf.db").exists()


def test_default_db_path_prefers_sheaf_db_when_both_exist(tmp_path):
    (tmp_path / "grainflow.db").write_bytes(b"")
    (tmp_path / "sheaf.db").write_bytes(b"")
    notes = []

    assert config._default_db_path(tmp_path, notes) == str((tmp_path / "sheaf.db").resolve())
    assert notes == []


def test_startup_notes_is_a_list_the_lifespan_can_drain():
    # main.py's lifespan logs each entry; the suite pins both env spellings so
    # the live resolution stays quiet.
    assert isinstance(config.STARTUP_NOTES, list)
