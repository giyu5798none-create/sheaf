#!/usr/bin/env python3
"""Sheaf frontend guardrails — lint-in-CI shape, stdlib only (D2).

The frontend is deliberately no-build/no-Node, so conventional JS lint/test
tooling is out. Three regression classes are still mechanically checkable
with a small Python scanner, and this repo already carries the small-python-
tool pattern (frontend/serve.py, tools/build_share.py):

CHECK 1 — XSS DISCIPLINE (heuristic).
    Markup is built with template literals all over this codebase (at the
    innerHTML/outerHTML/insertAdjacentHTML sinks, but mostly in little local
    helpers and variables that sinks then compose).  XSS enters at the LEAF:
    the `${...}` where a data value lands in a markup string.  So the scanner
    checks EVERY markup-shaped template literal in frontend/src (any template
    whose text contains "<letter"), not just the ones sitting at a sink, and
    requires each interpolation to be provably inert:
      * wrapped in a KNOWN-SAFE formatter (SAFE_FORMATTERS below), or
      * a string/number literal, ternary / || / && of safe pieces, nested
        template of safe pieces, top-level arithmetic (- * / % coerce to
        Number), + concat of safe pieces, .toFixed()/.length/Math.*() and
        friends, case/trim transforms of safe strings, or
      * LOCAL COMPOSITION, verified recursively: a bare identifier whose
        every assignment in the file has a safe right-hand side; a local
        function call whose every `return` is safe; rows.map(fn).join("")
        where fn is such a function or the chain's templates are all safe.
    Anything else — object members (`${c.name}`), function params, imported
    data — must go through esc()/a formatter or carry a reviewed
    suppression.  SAFE_FORMATTERS bodies live in src, so their own templates
    are re-audited by the same pass on every run.

CHECK 2 — MODULE HYGIENE.
    Exactly the shapes tools/build_share.py can transform (single-line
    `import { a, b } from "./x.js";`, single-line bare `import "./x.js";`,
    declaration-form `export function|const|let|var|class`, single-line
    named re-export `export { a, b } from "./x.js";` — the E1 barrel
    shape) — no default exports, no `export {...}` lists WITHOUT `from`,
    no `export *`, no dynamic import(), no multi-line imports.
    Specifiers (import AND re-export) must be relative, resolve INSIDE
    frontend/src, and exist on disk (catches CDN/URL imports, which C3's
    CSP would block at runtime anyway).  index.html: every <script> must be
    type="module" with a src (C3 blocks inline), and no on*= attribute
    handlers (silently dead under CSP).

CHECK 3 — gf: LISTENER LIFECYCLE (the B1 leak class).
    An addEventListener("gf:...") inside an EXPORTED function must have an
    AbortController / signal in the same function body, or carry a reviewed
    suppression.  Module-scope singletons (bound once at boot) are out of
    scope by design.

SUPPRESSIONS (each records a reason; --verbose lists them all):
  * `/* safe: <reason> */` as the FIRST thing inside an interpolation:
        `${/* safe: static icon */ p.icon}`
    (JS comments are legal inside ${}; a // comment is not — it would
    swallow the rest of the template line.)
  * `// safe: <reason>` on a template's OPENING line or the line above —
    suppresses that whole template (used for numeric SVG-geometry templates
    in candles.js/chartdraw.js/sparkline.js where every value is a number).
  * `// safe: <reason>` on a sink's line or the line above — suppresses the
    sink's whole right-hand side (opaque, audited-by-hand markup).
  * `// safe: <reason>` on an addEventListener("gf:...) line or the line
    above (check 3 — reviewed singletons).

KNOWN LIMITS (heuristic, not a parser — C3's CSP is the runtime backstop):
  * Cross-file composition is opaque: an IMPORTED helper must either be in
    SAFE_FORMATTERS or get a suppression at the call site.
  * Local-variable verification follows assignments (`=`, `+=`) textually;
    exotic mutation (destructuring writes, aliasing through objects) is
    invisible — those read as unassigned and get flagged, not blessed.
  * A blessed local function vouches for its `return` expressions; a
    function that builds markup by other means (DOM APIs, argument
    mutation) is out of scope for check 1.

USAGE
  python3 tools/check_frontend.py            # scan, report, exit 1 on findings
  python3 tools/check_frontend.py --verbose  # also enumerate suppressed sites
  python3 tools/check_frontend.py --install-hook   # optional .git/hooks gate
Pre-commit gate for the repo = this script + backend pytest (see README
"Checks"; --install-hook wires both, pytest only when backend/ is staged).
"""

import os
import re
import sys
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND = os.path.join(REPO, "frontend")
SRC = os.path.join(FRONTEND, "src")
INDEX_HTML = os.path.join(FRONTEND, "index.html")

# ---------------------------------------------------------------------------
# CHECK 1 allowlist: functions whose RESULT is safe to drop into markup.
#   * escapers/formatters returning text with markup chars neutralized or
#     impossible (esc, formatPrice, ...), and
#   * audited helpers returning markup they control.
# All of them are defined in frontend/src, so their own template literals
# are scanned by the same pass — adding a name here is a review act, and the
# scanner keeps re-auditing the body afterwards.  Names are repo-global.
# ---------------------------------------------------------------------------
SAFE_FORMATTERS = {
    # format.js — text formatters (escape, or emit only numeric/fixed text)
    "esc", "formatPrice", "formatChange", "formatPct", "formatVolume",
    "eighths", "monthTag", "newsAgo", "arrowSvg", "direction",
    "agoLabel", "untilLabel",
    # stamps.js — attribute fragments; both coerce through Number(), so the
    # only characters they can emit are digits, "-", "." and the fixed quotes.
    "tsAttr", "untilAttr",
    # components.js — audited markup helpers
    "starBtnHtml", "asOfLine", "tpanelHead", "sessionInfo",
    # radar.js — audited markup helpers (posture UI)
    "tiltMeter", "dimChip", "leanStrip", "sparkline", "bandFor",
    # paywall.js — audited markup helpers (iconFor returns fixed in-repo SVG)
    "proBadge", "proLockCard", "iconFor",
    # nav.js — icon() returns fixed in-repo SVG picked by key
    "icon",
}

SINK_RE = re.compile(
    r"""(?:\.\s*(?:innerHTML|outerHTML)\s*(?:=|\+=)(?!=))|"""
    r"""(?:\.\s*insertAdjacentHTML\s*\()""",
    re.X,
)

SUPPRESS_LINE_RE = re.compile(r"//\s*safe:\s*(?P<reason>.*?)\s*$")
SUPPRESS_INLINE_RE = re.compile(r"^\s*/\*\s*safe:\s*(?P<reason>.*?)\s*\*/", re.S)
MARKUP_HINT_RE = re.compile(r"<[a-zA-Z!/]")


# ---------------------------------------------------------------------------
# Tokenizer.  Classifies every character AND records exact span pairs for
# template literals and their interpolations while it walks (correct by
# construction — no re-scanning guesswork later).
#   classes:  c = code   s = string   t = template text/punctuation
#             x = code inside ${}     / = comment     r = regex literal
#   templates: {open_backtick_pos: close_backtick_pos}
#   interps:   {dollar_pos: close_brace_pos}  (expression = src[d+2:close])
# ---------------------------------------------------------------------------
class Scan:
    __slots__ = ("cls", "templates", "interps")

    def __init__(self, cls, templates, interps):
        self.cls = cls
        self.templates = templates
        self.interps = interps


def classify(src):
    n = len(src)
    cls = ["c"] * n
    templates = {}
    interps = {}
    # stack frames: ["tpl", open_pos] | ["interp", open_dollar_pos, brace_depth]
    stack = []
    prev_sig = ""
    i = 0
    while i < n:
        ch = src[i]
        mode = "c" if not stack else ("t" if stack[-1][0] == "tpl" else "x")

        if mode == "t":
            if ch == "\\":
                cls[i] = "t"
                if i + 1 < n:
                    cls[i + 1] = "t"
                i += 2
                continue
            if ch == "`":
                cls[i] = "t"
                templates[stack[-1][1]] = i
                stack.pop()
                prev_sig = "`"
                i += 1
                continue
            if ch == "$" and i + 1 < n and src[i + 1] == "{":
                cls[i] = "t"
                cls[i + 1] = "t"
                stack.append(["interp", i, 0])
                i += 2
                prev_sig = "{"
                continue
            cls[i] = "t"
            i += 1
            continue

        # mode is c or x — real code
        if ch == "/" and i + 1 < n and src[i + 1] == "/":
            j = src.find("\n", i)
            j = n if j == -1 else j
            for k in range(i, j):
                cls[k] = "/"
            i = j
            continue
        if ch == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            j = n - 2 if j == -1 else j
            for k in range(i, min(j + 2, n)):
                cls[k] = "/"
            i = j + 2
            continue
        if ch in "'\"":
            q = ch
            cls[i] = "s"
            j = i + 1
            while j < n and src[j] != q and src[j] != "\n":
                cls[j] = "s"
                if src[j] == "\\" and j + 1 < n:
                    cls[j + 1] = "s"
                    j += 1
                j += 1
            if j < n and src[j] == q:
                cls[j] = "s"
            i = j + 1
            prev_sig = q
            continue
        if ch == "`":
            cls[i] = "t"
            stack.append(["tpl", i])
            i += 1
            continue
        if ch == "/" and (
            prev_sig in "=(,[!&|?:;{}%^*+-~<>" or prev_sig == "" or
            re.search(r"(?:^|[^\w$])(?:return|typeof|case|in|of|instanceof|new|do|else|yield|await)$",
                      src[max(0, i - 12):i])
        ):
            # regex literal — walk to unescaped closing /, honoring [...]
            cls[i] = "r"
            j = i + 1
            in_class = False
            while j < n:
                cj = src[j]
                if cj == "\\":
                    cls[j] = "r"
                    if j + 1 < n:
                        cls[j + 1] = "r"
                    j += 2
                    continue
                if cj == "\n":
                    break  # unterminated — treat as division, stop coloring
                cls[j] = "r"
                if cj == "[":
                    in_class = True
                elif cj == "]":
                    in_class = False
                elif cj == "/" and not in_class:
                    break
                j += 1
            i = j + 1
            prev_sig = "/"
            continue
        cls[i] = "x" if mode == "x" else "c"
        if mode == "x":
            if ch == "{":
                stack[-1][2] += 1
            elif ch == "}":
                if stack[-1][2] == 0:
                    interps[stack[-1][1]] = i
                    stack.pop()
                    cls[i] = "t"  # both ${ and } are template punctuation
                else:
                    stack[-1][2] -= 1
        if not ch.isspace():
            prev_sig = ch
        i += 1
    return Scan("".join(cls), templates, interps)


def line_of(src, pos):
    return src.count("\n", 0, pos) + 1


def line_text(src, pos):
    a = src.rfind("\n", 0, pos) + 1
    b = src.find("\n", pos)
    return src[a:b if b != -1 else len(src)]


def prev_line_text(src, pos):
    a = src.rfind("\n", 0, pos)
    if a <= 0:
        return ""
    return line_text(src, a - 1)


def top_templates(scan, start, end):
    """Template literals opening in [start,end), minus ones nested inside
    another template of the same range (those are reached via recursion)."""
    spans = sorted((a, b) for a, b in scan.templates.items() if start <= a < end)
    out = []
    for a, b in spans:
        if not any(pa < a < pb for pa, pb in out):
            out.append((a, b))
    return out


def tpl_interps(scan, topen, tclose):
    """Top-level ${...} expression spans of the template at topen..tclose:
    interps opening inside the template but not inside a NESTED template."""
    nested = [(a, b) for a, b in scan.templates.items() if topen < a < tclose]
    out = []
    for d, close in sorted(scan.interps.items()):
        if not (topen < d < tclose):
            continue
        if any(a < d < b for a, b in nested):
            continue
        out.append((d + 2, close))
    return out


def code_kind(scan, pos):
    return scan.cls[pos] in "cx"


def nested_tpl_mask(scan, a, b):
    """Spans of template literals lying strictly inside [a, b) — the walkers
    below treat everything in them (text AND interp code) as opaque atoms."""
    return [(ta, tb) for ta, tb in scan.templates.items() if a <= ta and tb < b]


def in_mask(mask, pos):
    return any(ta <= pos <= tb for ta, tb in mask)


class Ctx:
    def __init__(self, path, src):
        self.path = path
        self.rel = os.path.relpath(path, REPO)
        self.src = src
        self.scan = classify(src)
        self.findings = []      # (check, line, msg, snippet)
        self.suppressed = []    # (line, kind, reason, snippet)
        self.bless_cache = {}   # name -> True/False (memoized local verdicts)
        self.visiting = set()   # cycle guard for blessing recursion


# ---------------------------------------------------------------------------
# Safe-expression grammar (recursive, heuristic)
# ---------------------------------------------------------------------------
NUMERIC_RE = re.compile(r"^[0-9][\d_.eE+\-]*$")
LITERAL_WORDS = {"true", "false", "null", "undefined"}
SAFE_TERMINAL_RE = re.compile(
    r"\.\s*(?:toFixed|toPrecision|toExponential|toLocaleString|toLocaleDateString|toLocaleTimeString"
    r"|getDate|getDay|getMonth|getFullYear|getHours|getMinutes|getSeconds|getTime)"
    r"\s*\([^()]*\)\s*$"
    r"|\.\s*(?:length|size|clientWidth|clientHeight|offsetWidth|offsetHeight"
    r"|scrollWidth|scrollHeight|scrollTop|scrollLeft|devicePixelRatio)\s*$")
SAFE_HEAD_RE = re.compile(
    r"^(?:Math\s*\.\s*[A-Za-z]+|Date\s*\.\s*[A-Za-z]+|Number|parseInt|parseFloat"
    r"|String\s*\.\s*fromCharCode|encodeURIComponent)\s*\(")
# String transforms that cannot introduce markup chars into a safe base
CASE_TAIL_RE = re.compile(
    r"\.\s*(?:toLowerCase|toUpperCase|trim|trimStart|trimEnd)\s*\(\s*\)\s*$")
IDENT_RE = re.compile(r"^[A-Za-z_$][\w$]*$")
CALL_HEAD_RE = re.compile(r"^([A-Za-z_$][\w$]*)\s*\(")
ARROW_INIT_RE = re.compile(r"^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>")


def split_top(scan, expr, base, seps):
    """Split expr (absolute file span starting at base) at top-level
    occurrences of the separators, honoring nesting/strings and skipping
    nested template literals wholesale.  Returns the pieces with their
    absolute bases, or None if no separator found."""
    depth = 0
    pieces = []
    last = 0
    found = False
    i = 0
    n = len(expr)
    mask = nested_tpl_mask(scan, base, base + n)
    while i < n:
        if not code_kind(scan, base + i) or in_mask(mask, base + i):
            i += 1
            continue
        c = expr[i]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        elif depth == 0:
            for sep in seps:
                if expr.startswith(sep, i):
                    after = expr[i + len(sep):i + len(sep) + 1]
                    before = expr[i - 1:i] if i else ""
                    if sep == "?" and (after in ".?" or before == "?"):
                        continue
                    if sep == ":" and before == "?":
                        continue
                    if sep == "||" and (before == "|" or after == "|"):
                        continue
                    if sep == "&&" and (before == "&" or after == "&"):
                        continue
                    if sep == "+" and (before == "+" or after == "+"):
                        continue
                    if sep == "-" and (before == "-" or after == "-"):
                        continue
                    if sep == "*" and (before == "*" or after == "*"):
                        continue
                    if sep == "/" and (before == "/" or after == "/"):
                        continue
                    if sep in ("+", "-") and before in "eE" and i >= 2 and expr[i - 2:i - 1].isdigit():
                        continue  # exponent literal 1e-5
                    pieces.append((expr[last:i], base + last))
                    last = i + len(sep)
                    found = True
                    i += len(sep) - 1
                    break
        i += 1
    if not found:
        return None
    pieces.append((expr[last:], base + last))
    return pieces


def find_ternary(scan, e, base):
    """Locate the top-level `cond ? then : else` of e, right-associative.
    Returns [(then_a, then_b), (else_a, else_b)] absolute spans (the
    condition is never emitted so it isn't returned), or None."""
    n = len(e)
    mask = nested_tpl_mask(scan, base, base + n)
    depth = 0
    qpos = -1
    open_q = 0
    i = 0
    while i < n:
        if not code_kind(scan, base + i) or in_mask(mask, base + i):
            i += 1
            continue
        c = e[i]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        elif depth == 0:
            nxt = e[i + 1:i + 2]
            prev = e[i - 1:i] if i else ""
            if c == "?" and nxt not in (".", "?") and prev != "?":
                if qpos == -1:
                    qpos = i
                else:
                    open_q += 1
            elif c == ":" and qpos != -1:
                if open_q:
                    open_q -= 1  # closes a nested ternary inside `then`
                else:
                    return [(base + qpos + 1, base + i),
                            (base + i + 1, base + n)]
        i += 1
    return None


def whole_span_call(scan, e, base):
    """True if e's first open paren's match is its last char — a single
    call expression spanning the whole thing."""
    first = e.find("(")
    if first == -1:
        return False
    depth = 0
    mask = nested_tpl_mask(scan, base, base + len(e))
    for i in range(first, len(e)):
        if not code_kind(scan, base + i) or in_mask(mask, base + i):
            continue
        c = e[i]
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i == len(e) - 1
    return False


def stmt_end(ctx, start):
    """start → position of the terminating `;` at depth 0 (or EOF).  Also
    stops at a top-level `,` so multi-declarator lines (`const w = 640,
    h = 240;`) yield each initializer separately."""
    src, scan = ctx.src, ctx.scan
    depth = 0
    i = start
    n = len(src)
    while i < n:
        if code_kind(scan, i):
            c = src[i]
            if c in "([{":
                depth += 1
            elif c in ")]}":
                if depth == 0:
                    return i
                depth -= 1
            elif c in ";," and depth == 0:
                return i
        i += 1
    return n


# --- local composition: verify variables and functions defined in-file ----
def assignment_sites(ctx, name):
    """Absolute spans of every `name = <rhs>` / `name += <rhs>` right-hand
    side in the file (declarations included, comparisons/arrows excluded)."""
    src, scan = ctx.src, ctx.scan
    out = []
    for m in re.finditer(r"(?<![\w$.])%s\s*(\+?=)(?![=>])" % re.escape(name), src):
        if scan.cls[m.start()] not in "cx":
            continue
        a = m.end()
        out.append((a, stmt_end(ctx, a)))
    return out


def function_def_body(ctx, name):
    """Span of `function name(...) {...}` body, or the arrow/init expression
    span for `const name = ...` — None if not defined in this file."""
    src, scan = ctx.src, ctx.scan
    m = re.search(r"(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+%s\s*\(" % re.escape(name), src)
    if m and scan.cls[m.end() - 1] == "c":
        i = m.end()
        depth = 0
        started = False
        n = len(src)
        while i < n:
            if code_kind(scan, i):
                c = src[i]
                if c == "{":
                    depth += 1
                    started = True
                elif c == "}":
                    depth -= 1
                    if started and depth == 0:
                        return ("block", m.end(), i + 1)
            i += 1
        return ("block", m.end(), n)
    sites = assignment_sites(ctx, name)
    if len(sites) == 1:
        a, b = sites[0]
        init = ctx.src[a:b].strip()
        if ARROW_INIT_RE.match(init):
            arrow = init.find("=>")
            body_a = a + ctx.src[a:b].find("=>") + 2
            return ("arrow", body_a, b)
    return None


def returns_in(ctx, a, b):
    """Spans of every `return <expr>;` expression inside [a, b)."""
    src, scan = ctx.src, ctx.scan
    out = []
    for m in re.finditer(r"\breturn\b", src[a:b]):
        pos = a + m.start()
        if scan.cls[pos] not in "cx":
            continue
        ra = a + m.end()
        rb = stmt_end(ctx, ra)
        if src[ra:rb].strip():
            out.append((ra, rb))
    return out


def blessed_fn(ctx, name):
    """A local function is safe when every value it returns passes the
    grammar (templates in its body recurse through the same checks)."""
    key = "fn:" + name
    if key in ctx.bless_cache:
        return ctx.bless_cache[key]
    if key in ctx.visiting:
        return False
    ctx.visiting.add(key)
    verdict = False
    d = function_def_body(ctx, name)
    if d:
        kind, a, b = d
        if kind == "arrow":
            body = ctx.src[a:b].strip()
            if body.startswith("{"):
                spans = returns_in(ctx, a, b)
                verdict = bool(spans) and all(
                    expr_is_safe(ctx, ra, rb)[0] for ra, rb in spans)
            else:
                aa = a + (len(ctx.src[a:b]) - len(ctx.src[a:b].lstrip()))
                verdict = expr_is_safe(ctx, aa, b)[0]
        else:
            spans = returns_in(ctx, a, b)
            verdict = bool(spans) and all(
                expr_is_safe(ctx, ra, rb)[0] for ra, rb in spans)
    ctx.visiting.discard(key)
    ctx.bless_cache[key] = verdict
    return verdict


def blessed_var(ctx, name):
    """A local variable is safe when every assignment to it in the file has
    a safe right-hand side."""
    key = "var:" + name
    if key in ctx.bless_cache:
        return ctx.bless_cache[key]
    if key in ctx.visiting:
        return False
    ctx.visiting.add(key)
    sites = assignment_sites(ctx, name)
    verdict = bool(sites)
    for a, b in sites:
        init = ctx.src[a:b].strip()
        if ARROW_INIT_RE.match(init):
            verdict = False  # it's a function — bless via blessed_fn instead
            break
        ok, _ = expr_is_safe(ctx, a, b)
        if not ok:
            verdict = False
            break
    ctx.visiting.discard(key)
    ctx.bless_cache[key] = verdict
    return verdict


MAP_CALLBACK_RE = re.compile(r"\.\s*(?:map|flatMap)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)")
MEMBER_OF_CONST_RE = re.compile(r"^([A-Za-z_$][\w$]*)\s*(?:\.\s*[A-Za-z_$][\w$]*|\[[^\[\]]+\])$")


def blessed_const_table(ctx, name):
    """A const holding an object/array literal whose every value/element is
    safe (the static lookup-table pattern: ICONS, MONTHS, ...).  Member or
    index access on it is then safe regardless of the key used."""
    key = "tbl:" + name
    if key in ctx.bless_cache:
        return ctx.bless_cache[key]
    if key in ctx.visiting:
        return False
    ctx.visiting.add(key)
    verdict = False
    sites = assignment_sites(ctx, name)
    if len(sites) == 1:
        a, b = sites[0]
        init = ctx.src[a:b].strip()
        ia = a + (len(ctx.src[a:b]) - len(ctx.src[a:b].lstrip()))
        if init.startswith("{") and init.endswith("}"):
            entries = split_top(ctx.scan, init[1:-1], ia + 1, [","]) or \
                      [(init[1:-1], ia + 1)]
            verdict = True
            for piece, pbase in entries:
                if not piece.strip():
                    continue
                kv = split_top(ctx.scan, piece, pbase, [":"])
                if not kv or len(kv) < 2:
                    verdict = False
                    break
                va = kv[1][1]
                vtxt = ":".join(p[0] for p in kv[1:])
                if not expr_is_safe(ctx, va, va + len(vtxt))[0]:
                    verdict = False
                    break
        elif init.startswith("[") and init.endswith("]"):
            elems = split_top(ctx.scan, init[1:-1], ia + 1, [","]) or \
                    [(init[1:-1], ia + 1)]
            verdict = all(
                not piece.strip() or expr_is_safe(ctx, pbase, pbase + len(piece))[0]
                for piece, pbase in elems)
    ctx.visiting.discard(key)
    ctx.bless_cache[key] = verdict
    return verdict


def expr_is_safe(ctx, a, b):
    """Safety verdict for the expression at absolute span [a, b)."""
    src, scan = ctx.src, ctx.scan
    e = src[a:b]
    stripped = e.strip()
    if not stripped:
        return True, None
    base = a + (len(e) - len(e.lstrip()))
    e = stripped

    m = SUPPRESS_INLINE_RE.match(e)
    if m:
        ctx.suppressed.append((line_of(src, base), "interp",
                               m.group("reason"), e[:70].replace("\n", " ")))
        return True, None

    # strip redundant wrapping parens
    while e.startswith("(") and e.endswith(")"):
        depth = 0
        whole = False
        mask = nested_tpl_mask(scan, base, base + len(e))
        for i, c in enumerate(e):
            if not code_kind(scan, base + i) or in_mask(mask, base + i):
                continue
            if c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
                if depth == 0:
                    whole = i == len(e) - 1
                    break
        if not whole:
            break
        inner = e[1:-1]
        pad = 1 + (len(inner) - len(inner.lstrip()))
        base += pad
        e = inner.strip()
        if not e:
            return True, None

    # literals
    if len(e) >= 2 and e[0] in "'\"" and e[-1] == e[0]:
        return True, None
    if NUMERIC_RE.match(e) or e in LITERAL_WORDS:
        return True, None

    # template literal spanning the whole expression → recurse
    if e[0] == "`" and base in scan.templates and scan.templates[base] == base + len(e) - 1:
        for (ia, ib) in tpl_interps(scan, base, base + len(e) - 1):
            ok, why = expr_is_safe(ctx, ia, ib)
            if not ok:
                return False, why
        return True, None

    # ternary — the condition is never emitted; both branches must be safe.
    # Right-associative: for `a ? b : c ? d : e` the main `:` is the one
    # matching the FIRST `?` (nested ?-: pairs are balanced while walking).
    tern = find_ternary(scan, e, base)
    if tern:
        for pa, pb in tern:
            ok, why = expr_is_safe(ctx, pa, pb)
            if not ok:
                return False, why
        return True, None

    # || / ?? emit either side; && emits the right (left only when falsy)
    for seps, which in ((["||", "??"], "both"), (["&&"], "right")):
        parts = split_top(scan, e, base, seps)
        if parts:
            check = parts if which == "both" else parts[1:]
            for piece, pbase in check:
                ok, why = expr_is_safe(ctx, pbase, pbase + len(piece))
                if not ok:
                    return False, why
            return True, None

    # top-level `-` `*` `/` `%` coerce to Number — inert whatever the
    # operands were (worst case the string "NaN")
    if split_top(scan, e, base, ["-", "*", "/", "%"]):
        return True, None

    # top-level comparison yields a boolean — inert ("true"/"false")
    if split_top(scan, e, base, ["===", "!==", "==", "!=", ">=", "<="]):
        return True, None

    # top-level `+` is safe iff every piece is (concat of safe is safe)
    plus = split_top(scan, e, base, ["+"])
    if plus:
        for piece, pbase in plus:
            if not piece.strip():
                continue  # unary +
            ok, why = expr_is_safe(ctx, pbase, pbase + len(piece))
            if not ok:
                return False, why
        return True, None

    # case/trim transforms of a safe base are safe
    m = CASE_TAIL_RE.search(e)
    if m:
        return expr_is_safe(ctx, base, base + m.start())

    # numeric-by-construction terminals and heads
    if SAFE_TERMINAL_RE.search(e):
        return True, None
    if SAFE_HEAD_RE.match(e) and whole_span_call(scan, e, base):
        return True, None

    # single call spanning the expression: allowlisted or blessed-local
    m = CALL_HEAD_RE.match(e)
    if m and whole_span_call(scan, e, base):
        if m.group(1) in SAFE_FORMATTERS or blessed_fn(ctx, m.group(1)):
            return True, None

    # bare local identifier — verified through its assignments
    if IDENT_RE.match(e) and e not in LITERAL_WORDS:
        if blessed_var(ctx, e):
            return True, None

    # NAME.prop / NAME[key] on a static all-safe lookup table
    m = MEMBER_OF_CONST_RE.match(e)
    if m and blessed_const_table(ctx, m.group(1)):
        return True, None

    # rows.map(fn).join("") chains: safe when the chain's templates are all
    # safe (≥1 present) or the named map callback is a blessed local fn
    if re.search(r"\.\s*join\s*\(\s*(?:'[^'\n]*'|\"[^\"\n]*\"|`[^`$\n]*`)?\s*\)\s*$", e):
        tpls = top_templates(ctx.scan, base, base + len(e))
        if tpls:
            for (ta, tb) in tpls:
                for (ia, ib) in tpl_interps(scan, ta, tb):
                    ok, why = expr_is_safe(ctx, ia, ib)
                    if not ok:
                        return False, why
            return True, None
        cbs = MAP_CALLBACK_RE.findall(e)
        if cbs and all(n in SAFE_FORMATTERS or blessed_fn(ctx, n) for n in cbs):
            return True, None
        # arrow-expression callback: .map((r) => safeExpr(r)) — check its body
        am = re.search(r"\.\s*(?:map|flatMap)\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*", e)
        if am:
            body_a = base + am.end()
            depth = 0
            i = am.end()
            mask = nested_tpl_mask(scan, base, base + len(e))
            while i < len(e):
                if code_kind(scan, base + i) and not in_mask(mask, base + i):
                    c2 = e[i]
                    if c2 in "([{":
                        depth += 1
                    elif c2 in ")]}":
                        if depth == 0:
                            break
                        depth -= 1
                i += 1
            if e[am.end():i].strip() and not e[am.end():i].lstrip().startswith("{"):
                ok, why = expr_is_safe(ctx, body_a, base + i)
                if ok:
                    return True, None

    return False, e[:90].replace("\n", " ")


# ---------------------------------------------------------------------------
# CHECK 1 — every markup-shaped template in the file, plus sink anchors
# ---------------------------------------------------------------------------
def sink_suppressed_spans(ctx):
    """Sinks carrying a `// safe:` on their line (or the line above) —
    their whole RHS span is exempt.  Also flags opaque unsuppressed RHS."""
    src, scan = ctx.src, ctx.scan
    spans = []
    n_sinks = 0
    for m in SINK_RE.finditer(src):
        pos = m.start()
        if scan.cls[pos] != "c":
            continue
        n_sinks += 1
        line_no = line_of(src, pos)
        a = m.end()
        b = stmt_end(ctx, a)
        sup = (SUPPRESS_LINE_RE.search(line_text(src, pos))
               or SUPPRESS_LINE_RE.search(prev_line_text(src, pos)))
        rhs_txt = src[a:b].strip()
        if sup:
            ctx.suppressed.append((line_no, "sink", sup.group("reason"),
                                   rhs_txt[:70].replace("\n", " ")))
            spans.append((a, b))
            continue
        if not top_templates(scan, a, b):
            ok, _ = expr_is_safe(ctx, a, b)
            if not ok:
                ctx.findings.append((1, line_no,
                                     "opaque markup fed to a sink — verify the source, then `// safe: <reason>` on this line (or build it from checked templates)",
                                     rhs_txt[:90].replace("\n", " ")))
    return spans, n_sinks


def check_markup_templates(ctx, exempt):
    src, scan = ctx.src, ctx.scan
    for (ta, tb) in top_templates(scan, 0, len(src)):
        if any(a <= ta and tb <= b for a, b in exempt):
            continue
        if not MARKUP_HINT_RE.search(src[ta:tb + 1]):
            continue
        sup = (SUPPRESS_LINE_RE.search(line_text(src, ta))
               or SUPPRESS_LINE_RE.search(prev_line_text(src, ta)))
        if sup:
            ctx.suppressed.append((line_of(src, ta), "template",
                                   sup.group("reason"),
                                   src[ta:tb + 1][:70].replace("\n", " ")))
            continue
        for (ia, ib) in tpl_interps(scan, ta, tb):
            ok, why = expr_is_safe(ctx, ia, ib)
            if not ok:
                ctx.findings.append((1, line_of(src, ia),
                                     "unsafe interpolation in markup template — wrap in esc()/a formatter, route through a checked local, or suppress with a reason",
                                     "${%s}" % why))


# ---------------------------------------------------------------------------
# CHECK 2 — module hygiene (the bundler contract + CSP)
# ---------------------------------------------------------------------------
IMPORT_NAMED_RE = re.compile(r'^\s*import\s*\{[^}]*\}\s*from\s*["\']([^"\']+)["\']\s*;?\s*$')
IMPORT_BARE_RE = re.compile(r'^\s*import\s*["\']([^"\']+)["\']\s*;?\s*$')
EXPORT_DECL_LINE_RE = re.compile(r"^\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+[A-Za-z_$]")
# Named re-export (the E1 barrel shape) — must stay in lockstep with
# build_share.py's REEXPORT_RE (check 2 IS the bundler contract).
REEXPORT_LINE_RE = re.compile(r'^\s*export\s*\{[^}]*\}\s*from\s*["\']([^"\']+)["\']\s*;?\s*$')


def _check_specifier(ctx, spec, line_no, what):
    """Shared specifier rules for import and re-export lines: relative,
    resolves inside frontend/src, exists on disk."""
    if not spec.startswith("."):
        ctx.findings.append((2, line_no,
                             "non-relative %s (CDN/bare specifiers break the no-build app and violate C3's CSP)" % what,
                             spec))
        return
    target = os.path.normpath(os.path.join(os.path.dirname(ctx.path), spec))
    if not (target.startswith(SRC + os.sep) or target == SRC):
        ctx.findings.append((2, line_no,
                             "%s resolves OUTSIDE frontend/src" % what, spec))
    elif not os.path.isfile(target):
        ctx.findings.append((2, line_no,
                             "%s target does not exist" % what, spec))


def check_modules(ctx):
    src = ctx.src
    offset = 0
    for line_no, line in enumerate(src.split("\n"), 1):
        start = offset
        offset += len(line) + 1
        stripped = line.strip()
        if not stripped:
            continue
        first = start + (len(line) - len(line.lstrip()))
        if first < len(ctx.scan.cls) and ctx.scan.cls[first] not in "c":
            continue
        if stripped.startswith("import"):
            if re.match(r"^\s*import\s*\(", line):
                pass  # reported by the dynamic-import scan below
            else:
                m = IMPORT_NAMED_RE.match(line) or IMPORT_BARE_RE.match(line)
                if not m:
                    ctx.findings.append((2, line_no,
                                         'unsupported import shape — the share bundler transforms only SINGLE-LINE `import { a, b } from "./x.js";` and bare `import "./x.js";`',
                                         stripped[:90]))
                    continue
                _check_specifier(ctx, m.group(1), line_no, "import")
        elif stripped.startswith("export"):
            if re.match(r"^\s*export\s+default\b", line):
                ctx.findings.append((2, line_no,
                                     "default export — the share bundler supports NAMED declaration exports only",
                                     stripped[:90]))
            elif REEXPORT_LINE_RE.match(line):
                _check_specifier(ctx, REEXPORT_LINE_RE.match(line).group(1),
                                 line_no, "re-export")
            elif not EXPORT_DECL_LINE_RE.match(line):
                ctx.findings.append((2, line_no,
                                     'unsupported export shape — bundler handles `export function|const|let|var|class NAME` declarations and single-line `export { a, b } from "./x.js";` re-exports (no bare lists/`export *`)',
                                     stripped[:90]))
    for m in re.finditer(r"\bimport\s*\(", src):
        if ctx.scan.cls[m.start()] == "c":
            ctx.findings.append((2, line_of(src, m.start()),
                                 "dynamic import() — the share bundler cannot rewrite it; use a static single-line import",
                                 line_text(src, m.start()).strip()[:90]))


def check_index_html(findings):
    with open(INDEX_HTML, encoding="utf-8") as fh:
        html = fh.read()
    rel = os.path.relpath(INDEX_HTML, REPO)
    for m in re.finditer(r"<script\b[^>]*>", html):
        tag = m.group(0)
        line_no = html.count("\n", 0, m.start()) + 1
        if 'type="module"' not in tag and "type='module'" not in tag:
            findings.append((rel, 2, line_no,
                             'bare <script> — must be type="module" with src (classic/inline scripts are dead under C3\'s CSP and unsupported by the app shell)',
                             tag[:90]))
        elif "src=" not in tag:
            findings.append((rel, 2, line_no,
                             "inline module script — C3's CSP (script-src 'self') blocks inline bodies; load from a file",
                             tag[:90]))
    for m in re.finditer(r"<[a-zA-Z][^>]*\son[a-z]+\s*=", html):
        line_no = html.count("\n", 0, m.start()) + 1
        findings.append((rel, 2, line_no,
                         "inline on*= handler — silently no-ops under C3's CSP; use addEventListener",
                         m.group(0)[:90].replace("\n", " ")))


# ---------------------------------------------------------------------------
# CHECK 3 — gf: listener lifecycle inside exported functions (B1 class)
# ---------------------------------------------------------------------------
EXPORTED_FN_RE = re.compile(
    r"(?:^|\n)[ \t]*export\s+(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)\s*\(|const\s+([A-Za-z_$][\w$]*)\s*=)")
GF_LISTENER_RE = re.compile(r"""addEventListener\s*\(\s*["']gf:""")
LIFECYCLE_RE = re.compile(r"\bAbortController\b|\bsignal\b")


def fn_body_span(ctx, decl_end):
    src, scan = ctx.src, ctx.scan
    i = decl_end
    depth = 0
    started = False
    n = len(src)
    while i < n:
        if code_kind(scan, i):
            c = src[i]
            if c == "{":
                depth += 1
                started = True
            elif c == "}":
                depth -= 1
                if started and depth == 0:
                    return decl_end, i + 1
            elif c == ";" and depth == 0 and not started:
                return decl_end, i
        i += 1
    return decl_end, n


def check_listeners(ctx):
    src = ctx.src
    for m in EXPORTED_FN_RE.finditer(src):
        name = m.group(1) or m.group(2)
        a, b = fn_body_span(ctx, m.end())
        body = src[a:b]
        for lm in GF_LISTENER_RE.finditer(body):
            pos = a + lm.start()
            if ctx.scan.cls[pos] != "c":
                continue
            sup = (SUPPRESS_LINE_RE.search(line_text(src, pos))
                   or SUPPRESS_LINE_RE.search(prev_line_text(src, pos)))
            if sup:
                ctx.suppressed.append((line_of(src, pos), "listener",
                                       sup.group("reason"),
                                       line_text(src, pos).strip()[:70]))
                continue
            if LIFECYCLE_RE.search(body):
                continue
            ctx.findings.append((3, line_of(src, pos),
                                 "gf: listener inside exported %s() with no AbortController/signal in scope — the B1 leak class (re-renders stack dead listeners)" % name,
                                 line_text(src, pos).strip()[:90]))


# ---------------------------------------------------------------------------
# --install-hook: optional .git/hooks/pre-commit gate (no new deps)
# ---------------------------------------------------------------------------
HOOK_MARKER = "# sheaf-pre-commit-gate"
HOOK_BODY = """#!/bin/sh
%s (installed by tools/check_frontend.py --install-hook)
# Gate 1: frontend guardrails (always — runs in well under 2s).
# Gate 2: backend pytest, only when backend/ files are staged.
set -e
cd "$(git rev-parse --show-toplevel)"
python3 tools/check_frontend.py || exit 1
if git diff --cached --name-only | grep -q "^backend/"; then
  if [ -x backend/.venv/bin/python ]; then
    echo "pre-commit: backend/ staged - running pytest"
    (cd backend && .venv/bin/python -m pytest -q) || exit 1
  else
    echo "pre-commit: backend/ staged but backend/.venv missing - pytest SKIPPED" >&2
  fi
fi
""" % HOOK_MARKER


def install_hook():
    hooks_dir = os.path.join(REPO, ".git", "hooks")
    if not os.path.isdir(hooks_dir):
        print("no .git/hooks directory here — not a git checkout?")
        return 1
    path = os.path.join(hooks_dir, "pre-commit")
    if os.path.exists(path):
        with open(path, encoding="utf-8", errors="replace") as fh:
            existing = fh.read()
        if HOOK_MARKER not in existing:
            print("REFUSING to overwrite an existing, foreign .git/hooks/pre-commit.")
            print("Inspect it, then merge the gate by hand (see HOOK_BODY in this script).")
            return 1
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(HOOK_BODY)
    os.chmod(path, 0o755)
    print("installed %s" % os.path.relpath(path, REPO))
    print("gate: tools/check_frontend.py always; backend pytest when backend/ is staged.")
    return 0


# ---------------------------------------------------------------------------
def main(argv):
    if "--install-hook" in argv:
        return install_hook()
    verbose = "--verbose" in argv or "-v" in argv

    t0 = time.time()
    files = []
    for dirpath, _, names in os.walk(SRC):
        for f in names:
            if f.endswith(".js"):
                files.append(os.path.join(dirpath, f))
    files.sort()

    all_findings = []    # (rel, check, line, msg, snippet)
    all_suppressed = []  # (rel, line, kind, reason, snippet)
    n_sinks = 0
    n_templates = 0
    for path in files:
        with open(path, encoding="utf-8") as fh:
            src = fh.read()
        ctx = Ctx(path, src)
        exempt, sinks = sink_suppressed_spans(ctx)
        n_sinks += sinks
        n_templates += len(top_templates(ctx.scan, 0, len(src)))
        check_markup_templates(ctx, exempt)
        check_modules(ctx)
        check_listeners(ctx)
        all_findings.extend((ctx.rel, c, ln, msg, snip) for (c, ln, msg, snip) in ctx.findings)
        all_suppressed.extend((ctx.rel, ln, kind, reason, snip)
                              for (ln, kind, reason, snip) in ctx.suppressed)
    check_index_html(all_findings)
    dt = time.time() - t0

    all_findings = sorted(set(all_findings), key=lambda f: (f[1], f[0], f[2]))
    names = {1: "XSS discipline", 2: "module hygiene", 3: "gf: listener lifecycle"}
    print("Sheaf frontend guardrails — %d modules + index.html · %d markup sinks · %d templates · %.2fs"
          % (len(files), n_sinks, n_templates, dt))
    for check in (1, 2, 3):
        hits = [f for f in all_findings if f[1] == check]
        sup = [s for s in all_suppressed if (check == 1 and s[2] in ("sink", "interp", "template"))
               or (check == 3 and s[2] == "listener")]
        status = "FAIL %d" % len(hits) if hits else "ok"
        extra = ", %d suppressed" % len(sup) if sup else ""
        print("  check %d — %-22s %s%s" % (check, names[check], status, extra))
        for rel, _, ln, msg, snip in hits:
            print("    %s:%d  %s" % (rel, ln, msg))
            if snip:
                print("        %s" % snip)
    if verbose and all_suppressed:
        print("suppressed sites (reviewed):")
        for rel, ln, kind, reason, snip in sorted(all_suppressed):
            print("    %s:%d  [%s] %s — %s" % (rel, ln, kind, reason, snip))
    if all_findings:
        print("FAIL: %d finding(s), %d suppression(s)." % (len(all_findings), len(all_suppressed)))
        return 1
    print("clean: 0 findings, %d reviewed suppression(s)%s."
          % (len(all_suppressed), "" if verbose else " (--verbose lists them)"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
