"""The 8 growing-region centroids (join key = exact name in frontend/src/data.js
`regions`), each with a crop-district-center lat/lon and, where applicable, a
NASS state+commodity mapping for crop-condition. Non-US regions have no NASS
mapping (nass=None) and simply carry weather/agro-climate only.
"""

REGIONS = [
    {"id": "us-cb-west",     "name": "US Corn Belt (West)",       "lat": 42.0,  "lon": -93.6,
     "nass": {"state": "IA", "commodity": "CORN"}},
    {"id": "us-cb-east",     "name": "US Corn Belt (East)",       "lat": 40.5,  "lon": -88.2,
     "nass": {"state": "IL", "commodity": "CORN"}},
    {"id": "us-s-plains",    "name": "US Southern Plains",        "lat": 38.4,  "lon": -98.8,
     "nass": {"state": "KS", "commodity": "WINTER WHEAT"}},
    {"id": "paris-basin",    "name": "Paris Basin",               "lat": 48.4,  "lon": 1.5,  "nass": None},
    {"id": "ua-central",     "name": "Ukraine (Central)",         "lat": 49.3,  "lon": 32.1, "nass": None},
    {"id": "ar-pampas",      "name": "Argentine Pampas",          "lat": -33.9, "lon": -60.6, "nass": None},
    {"id": "br-mato-grosso", "name": "Mato Grosso",               "lat": -12.5, "lon": -55.7, "nass": None},
    {"id": "au-wheatbelt-w", "name": "Australian Wheat Belt (W)", "lat": -31.5, "lon": 118.3, "nass": None},
]

BY_ID = {r["id"]: r for r in REGIONS}
BY_NAME = {r["name"]: r for r in REGIONS}
