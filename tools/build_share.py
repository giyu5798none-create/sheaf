#!/usr/bin/env python3
"""Bundle the Sheaf vanilla-ESM SPA into ONE self-contained HTML file that
works over file:// (double-click), for sending to someone. No Node/bundler on
this machine, so we do a tiny CommonJS-style transform: each ES module becomes
a lazily-evaluated factory keyed by its canonical path, imports become
__require() destructures, exports become assignments. Original project is never
touched — this only reads it."""

import os, re, sys, json

# tools/ -> repo root -> frontend/. Derived, not hardcoded: the checkout
# directory is still named "grainflow" here but need not be anywhere else.
ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "frontend")
OUT = sys.argv[1]
SNAPSHOT = "--snapshot" in sys.argv[2:]  # embed REAL data from the running backend
# COT/S&D/curve are Pro-gated server-side (A1) — a full snapshot needs a Pro
# session's bearer. Without one, those paths 401 and get skipped (the build
# still works, radar factors just read "Pro feature" in the bundle).
TOKEN = next((a.split("=", 1)[1] for a in sys.argv[2:] if a.startswith("--token=")),
             os.environ.get("SHEAF_SNAPSHOT_TOKEN"))
# Tier the bundle's own demo sign-in starts at. A review build (--snapshot) is a
# hand-delivered evaluation artifact, so it opens at Pro — the reader sees the
# gated pages over data already embedded in the file, granting nothing extra. A
# plain bundle stays free, so the paywall and its unlock path are what a demo
# shows. Stated here at build time rather than sniffed at runtime by auth.js.
DEMO_TIER = next((a.split("=", 1)[1] for a in sys.argv[2:] if a.startswith("--demo-tier=")),
                 "pro" if SNAPSHOT else "free")
if DEMO_TIER not in ("pro", "free"):
    sys.exit("build_share: --demo-tier must be 'pro' or 'free'")


def fetch_snapshot(api="http://127.0.0.1:8000", token=None):
    """Fetch REAL API responses from the running backend and return
    {path: parsed_json} keyed EXACTLY on the paths the frontend's getJSON()
    requests, plus an export timestamp. PUBLIC data only — never .env/secrets
    (the bearer authenticates the fetch; it is never written to the bundle)."""
    import urllib.request, datetime
    roots = ["ZC", "ZW", "KE", "ZS", "ZM", "ZL", "ZO", "ZR"]
    commodities = ["corn", "wheat", "soybeans"]
    snap = {}

    def add(path):
        try:
            req = urllib.request.Request(api + path)
            if token:
                req.add_header("Authorization", "Bearer " + token)
            with urllib.request.urlopen(req, timeout=15) as r:
                snap[path] = json.load(r)
        except Exception as e:
            print(f"  snapshot skip {path}: {e}")

    # Keys must match the getJSON paths EXACTLY — live.js resolves the snapshot
    # by string, so "?days=30" here has to be the same literal radar.js sends.
    for p in ["/api/quotes", "/api/regions", "/api/news?limit=30", "/api/cot", "/api/health",
              "/api/meta", "/api/radar/flips?days=30"]:
        add(p)
    for root in roots:
        add(f"/api/cot/{root}")
        add(f"/api/curve/{root}")
        # Locked-root band read (F3) — "days=14" must stay in step with
        # BAND_DAYS in frontend/src/radar.js, same exact-literal rule as flips.
        add(f"/api/radar/history?root={root}&days=14")
    for c in commodities:
        add(f"/api/snd/{c}")
    # Daily bars for every live (real, delayed) symbol → real charts everywhere.
    for row in snap.get("/api/quotes", []):
        if row.get("mode") == "delayed":
            add(f"/api/bars/{row['symbol']}?days=260")
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    return snap, ts

def canon(importer_key, spec):
    # importer_key like "src/pages/home.js"; spec like "../data.js"
    base = os.path.dirname(importer_key)
    return os.path.normpath(os.path.join(base, spec)).replace("\\", "/")

IMPORT_RE = re.compile(r'^\s*import\s*\{([^}]*)\}\s*from\s*["\']([^"\']+)["\']\s*;?\s*$')
# Side-effect import (`import "./errwatch.js";`) — evaluate the module, bind nothing.
BARE_IMPORT_RE = re.compile(r'^\s*import\s*["\']([^"\']+)["\']\s*;?\s*$')
# Named re-export barrel line (`export { a, b } from "./x.js";`) — require the
# source module, bind the names locally, and export them (E1: data.js barrel).
# Destructure-at-require semantics match the import transform: fine for const
# objects/functions (everything this codebase exports), NOT for live bindings.
REEXPORT_RE = re.compile(r'^\s*export\s*\{([^}]*)\}\s*from\s*["\']([^"\']+)["\']\s*;?\s*$')
EXPORT_DECL_RE = re.compile(r'^(\s*)export\s+((?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*))')

def transform(key, src):
    out_lines = []
    exported = []
    for line in src.split("\n"):
        mb = BARE_IMPORT_RE.match(line)
        if mb:
            out_lines.append(f'  __require("{canon(key, mb.group(1))}");')
            continue
        m = IMPORT_RE.match(line)
        if m:
            names_raw, spec = m.group(1), m.group(2)
            target = canon(key, spec)
            parts = []
            for n in names_raw.split(","):
                n = n.strip()
                if not n:
                    continue
                if " as " in n:
                    orig, alias = [x.strip() for x in n.split(" as ")]
                    parts.append(f"{orig}: {alias}")
                else:
                    parts.append(n)
            out_lines.append(f'  const {{ {", ".join(parts)} }} = __require("{target}");')
            continue
        mr = REEXPORT_RE.match(line)
        if mr:
            names_raw, spec = mr.group(1), mr.group(2)
            target = canon(key, spec)
            parts = []
            for n in names_raw.split(","):
                n = n.strip()
                if not n:
                    continue
                if " as " in n:
                    orig, alias = [x.strip() for x in n.split(" as ")]
                    parts.append(f"{orig}: {alias}")
                    exported.append(alias)
                else:
                    parts.append(n)
                    exported.append(n)
            out_lines.append(f'  const {{ {", ".join(parts)} }} = __require("{target}");')
            continue
        me = EXPORT_DECL_RE.match(line)
        if me:
            # strip only the `export ` keyword — keep the ENTIRE rest of the line
            out_lines.append(re.sub(r'^(\s*)export\s+', r'\1', line, count=1))
            exported.append(me.group(3))
            continue
        out_lines.append(line)
    if exported:
        out_lines.append("")
        for name in exported:
            out_lines.append(f"  exports.{name} = {name};")
    return "\n".join(out_lines)

# Collect all JS modules under src/
modules = {}
for dirpath, _, files in os.walk(os.path.join(ROOT, "src")):
    for f in files:
        if f.endswith(".js"):
            full = os.path.join(dirpath, f)
            key = os.path.relpath(full, ROOT).replace("\\", "/")
            with open(full, encoding="utf-8") as fh:
                modules[key] = fh.read()

# Build the bundle
chunks = []
chunks.append("""(function(){
"use strict";
var __modules = {}, __cache = {};
function __define(id, factory){ __modules[id] = factory; }
function __require(id){
  if (__cache[id]) return __cache[id].exports;
  var module = { exports: {} };
  __cache[id] = module;
  var f = __modules[id];
  if (!f) throw new Error("Module not found: " + id);
  f(module, module.exports, __require);
  return module.exports;
}""")

for key in sorted(modules):
    body = transform(key, modules[key])
    chunks.append(f'__define("{key}", function(module, exports, __require){{\n{body}\n}});')

chunks.append('__require("src/main.js");')
chunks.append("})();")
bundle_js = "\n\n".join(chunks)

# CSS
with open(os.path.join(ROOT, "styles/tokens.css"), encoding="utf-8") as fh:
    tokens = fh.read()
with open(os.path.join(ROOT, "styles/app.css"), encoding="utf-8") as fh:
    app = fh.read()
css = tokens + "\n\n" + app

# HTML shell
with open(os.path.join(ROOT, "index.html"), encoding="utf-8") as fh:
    html = fh.read()

# Drop the two local stylesheet links, keep the Google Fonts links
html = html.replace('  <link rel="stylesheet" href="./styles/tokens.css" />\n', "")
html = html.replace('  <link rel="stylesheet" href="./styles/app.css" />\n',
                    f"  <style>\n{css}\n  </style>\n")

# Optional real-data snapshot: fetch live API responses and embed them so the
# single-file HTML shows REAL frozen data with no backend (window.__SHEAF_SNAPSHOT).
snapshot_script = ""
if SNAPSHOT:
    snap, ts = fetch_snapshot(token=TOKEN)
    snapshot_script = (
        "  <script>window.__SHEAF_SNAPSHOT=" + json.dumps(snap, separators=(",", ":"))
        + ";window.__SHEAF_SNAPSHOT_AT=" + json.dumps(ts) + ";</script>\n"
    )
    print(f"  snapshot: {len(snap)} endpoints, exported {ts}")

# The sandbox tier travels WITH the build, so a file that opens at Pro says so
# in its own source instead of auth.js guessing from what else is on the page.
demo_script = "  <script>window.__SHEAF_DEMO_TIER=" + json.dumps(DEMO_TIER) + ";</script>\n"

# Replace the module script with the (demo tier + optional snapshot +) inlined
# classic-script bundle
html = html.replace(
    '  <script type="module" src="./src/main.js"></script>',
    demo_script + snapshot_script + "  <script>\n" + bundle_js + "\n  </script>")

with open(OUT, "w", encoding="utf-8") as fh:
    fh.write(html)

print("Wrote", OUT)
print("Modules bundled:", len(modules))
print("Output size:", round(os.path.getsize(OUT) / 1024, 1), "KB")
print("Demo sign-in tier:", DEMO_TIER)
