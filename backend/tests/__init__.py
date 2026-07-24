# Regular package ON PURPOSE: test modules import shared helpers via
# `from tests.conftest import ...`, and without this file that path would
# resolve as an implicit namespace package — a SECOND conftest module object
# whose import-time env bootstrap would run again (and fail its isolation
# assert). With it, pytest and the imports agree on one module.
