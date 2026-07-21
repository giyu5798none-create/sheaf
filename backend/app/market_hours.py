"""Server-side port of the exchange-session logic in frontend/src/data.js.
Each exchange is evaluated in its own IANA timezone (zoneinfo, stdlib in 3.9),
so open/closed is correct regardless of server locale. Used by the scheduler to
poll quotes more often while CBOT is open. Regular sessions plus a minimal US
holiday calendar (below); a real licensed feed brings the full official one."""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

_CT = ZoneInfo("America/Chicago")
_PARIS = ZoneInfo("Europe/Paris")

# Minimal US exchange-holiday calendar: the days CME/CBOT publishes as fully
# closed. Fixed-date holidays by (month, day); the moving ones are precomputed
# literals for 2026–2027 (Good Friday = Easter−2; Memorial Day = last Mon May;
# Labor Day = 1st Mon Sep; Thanksgiving = 4th Thu Nov). Deliberately NOT
# modeled: observed-date shifts when a fixed holiday lands on a weekend
# (e.g. Jul 4 2026 is a Saturday — the Fri 3rd early close is missed), and
# half-day sessions. Honest floor, not a full calendar.
_US_HOLIDAYS_FIXED = {
    (1, 1),    # New Year's Day
    (6, 19),   # Juneteenth
    (7, 4),    # Independence Day
    (12, 25),  # Christmas
}
_US_HOLIDAYS_MOVING = {
    (2026, 4, 3), (2027, 3, 26),     # Good Friday
    (2026, 5, 25), (2027, 5, 31),    # Memorial Day
    (2026, 9, 7), (2027, 9, 6),      # Labor Day
    (2026, 11, 26), (2027, 11, 25),  # Thanksgiving
}


def _us_holiday(dt):
    """True when the (already exchange-local) datetime falls on a US holiday."""
    return ((dt.month, dt.day) in _US_HOLIDAYS_FIXED
            or (dt.year, dt.month, dt.day) in _US_HOLIDAYS_MOVING)


def _mins(dt):
    return dt.hour * 60 + dt.minute


def cbot_open(now=None):
    """CBOT Globex grains, Central time. Day session 08:30–13:20, overnight
    19:00→next 07:45, Sunday reopen 19:00, no Friday-night session."""
    dt = (now or datetime.now(timezone.utc)).astimezone(_CT)
    if _us_holiday(dt):
        return False
    day = dt.strftime("%a")   # Mon..Sun
    m = _mins(dt)
    if day == "Sun":
        return m >= 19 * 60
    if day == "Sat":
        return False
    # Mon–Fri
    if m < 7 * 60 + 45 or m >= 19 * 60:
        # overnight (pre-07:45) always; evening reopen every day except Friday night
        return day != "Fri" or m < 7 * 60 + 45
    if 8 * 60 + 30 <= m < 13 * 60 + 20:
        return True
    return False


def euronext_open(now=None):
    """Euronext MATIF grains, Paris time. Single continuous session
    10:45–18:30, Mon–Fri. No EU holiday calendar yet — Paris' list (Easter
    Monday, May 1, Boxing Day…) differs from the US one above; do not reuse it."""
    dt = (now or datetime.now(timezone.utc)).astimezone(_PARIS)
    if dt.strftime("%a") in ("Sat", "Sun"):
        return False
    m = _mins(dt)
    return 10 * 60 + 45 <= m < 18 * 60 + 30
