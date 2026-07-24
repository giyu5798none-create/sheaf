// My Space — the trader's whiteboard. Free-form draggable/resizable widgets on
// a dotted drafting canvas, persisted to localStorage and — for live sessions —
// mirrored to the account via /api/prefs (server wins on conflict; demo and
// file:// sessions stay purely local, zero fetches). Below 760px the canvas
// yields to a read-only stacked feed of the same widgets. Widget types live in
// widgets.js; this file owns state, pointer mechanics, sync, and page chrome.

import { WIDGETS } from "../widgets.js";
import { pageSignal } from "../router.js";
import { bySymbol, categories, microTicksOn } from "../data.js";
import { authMode, authedCall, org } from "../auth.js";
import { esc } from "../format.js";
import { migrateKey } from "../storage.js";

const KEY = migrateKey(localStorage, "myspace-v1");
const DESK_PREF = "myspace.desk"; // /api/prefs key for the synced desk blob
const SNAP = 8;
const snap = (v) => Math.round(v / SNAP) * SNAP;

/* ---------- state ---------- */

function starter(seqStart = 0) {
  let seq = seqStart;
  const mk = (type, config, x, y, w, h) => ({ id: `w${++seq}`, type, config, x, y, w, h, z: seq });
  const widgets = [
    mk("chart", { symbol: "ZC", days: 64 }, 0, 0, 600, 400),
    mk("board", { exchange: "All" }, 616, 0, 560, 320),
    mk("heatmap", {}, 616, 336, 272, 264),
    mk("note", { text: "This desk is yours.\n\nDrag panels by their title bar, resize from the corner, and add more with ⊕ Add widget. Everything saves as you go." }, 904, 336, 272, 264),
    mk("wire", {}, 0, 416, 600, 304),
  ];
  return { v: 1, seq, widgets };
}

// Shared shape-sanitizer for persisted desks — localStorage AND the server
// copy both flow through here (never trust stored JSON). Returns a repaired
// state object, or null when the blob is unusable and the caller must fall
// back (starter for local loads; keep-local for server pulls).
function sanitize(s) {
  if (!s || s.v !== 1 || !Array.isArray(s.widgets) || !Number.isFinite(s.seq)) return null;
  s.widgets = s.widgets.filter((w) =>
    w && typeof w.id === "string" && WIDGETS[w.type] &&
    [w.x, w.y, w.w, w.h, w.z].every(Number.isFinite)
  ).map((w) => {
    const def = WIDGETS[w.type];
    // merge persisted config over defaults, then sanitize per type — persisted
    // state outlives the contract fixture set
    const config = { ...def.defaults(), ...(typeof w.config === "object" && w.config ? w.config : {}) };
    if (w.type === "chart") {
      if (!bySymbol(config.symbol)) config.symbol = "ZC";
      if (!Number.isFinite(+config.days) || +config.days < 2) config.days = 64;
      config.days = +config.days;
    }
    if (w.type === "board" && !["All", ...categories].includes(config.exchange)) config.exchange = "All"; // stale CBOT/Euronext configs fall back
    if (w.type === "note" && typeof config.text !== "string") config.text = "";
    return {
      ...w,
      x: Math.max(0, snap(w.x)),
      y: Math.max(0, snap(w.y)),
      w: Math.max(def.minW, Math.min(1400, snap(w.w))),
      h: Math.max(def.minH, Math.min(1000, snap(w.h))),
      config,
    };
  });
  // reconcile seq with surviving ids/z so new ids can never collide
  const maxRef = Math.max(0, ...s.widgets.map((w) => w.z),
    ...s.widgets.map((w) => +String(w.id).replace(/^w/, "") || 0));
  s.seq = Math.max(s.seq, maxRef);
  return s;
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    const s = raw ? sanitize(JSON.parse(raw)) : null;
    return s || starter();
  } catch {
    return starter();
  }
}

/* ---------- page ---------- */

export function render(el) {
  const sig = pageSignal();
  const mq = window.matchMedia("(max-width: 759.98px)"); // mobile fallback below 760px
  let hadLocalDesk = false; // captured BEFORE boot persists the starter — drives first-login migration
  try { hadLocalDesk = !!localStorage.getItem(KEY); } catch { /* private mode */ }
  let state = load();
  const ctrls = new Map(); // widget id → AbortController

  el.classList.add("view-wide");
  sig?.addEventListener("abort", () => {
    el.classList.remove("view-wide", "ms-mobile");
    for (const c of ctrls.values()) c.abort();
    saveNow();
    if (pushT) pushNow(); // nav-away mid-debounce: flush the pending desk push
  }, { once: true });

  // Publish-to-org toolbar control — live org members only (never demo/file://).
  // Pushes the CURRENT desk as a named shared template; there is NO apply path
  // here (the org console adopts templates through pullDesk's sanitizer).
  const canPublish = authMode() === "live" && location.protocol !== "file:" && !!org();
  const orgName = canPublish ? esc(org().name) : "";
  const publishHtml = canPublish ? `
        <div class="ms-publish">
          <button type="button" class="ms-btn" id="ms-pub-btn" aria-haspopup="dialog" aria-expanded="false">Publish to ${orgName}</button>
          <span class="microlabel ms-pub-flash" id="ms-pub-flash" role="status" hidden></span>
          <div class="ms-pub-pop" id="ms-pub-pop" role="dialog" aria-label="Publish this desk to ${orgName}" hidden>
            <label for="ms-pub-name">Template name</label>
            <input type="text" id="ms-pub-name" maxlength="60" autocomplete="off" placeholder="e.g. Morning oilseeds" />
            <p class="ms-pub-err" role="alert" hidden></p>
            <div class="ms-pub-actions">
              <button type="button" class="ms-btn" data-pub-cancel>Cancel</button>
              <button type="button" class="ms-btn ms-btn-accent" data-pub-save>Publish</button>
            </div>
          </div>
        </div>` : "";

  el.innerHTML = `
    <header class="term-head ms-toolbar">
      <div>
        <h1>My space</h1>
        <span class="microlabel">Your desk · ${authMode() === "live" ? "synced to your account" : "saved in this browser"}${microTicksOn() ? " · <b>PRO preview tape</b> — split-second micro-ticks are simulated around the real delayed feed" : ""}</span>
        <span class="microlabel ms-mobile-note">Desk editing is desktop-only — widgets are read-only on mobile</span>
      </div>
      <div class="ms-actions-bar">
        <div class="ms-add">
          <button type="button" class="ms-btn ms-btn-accent" id="ms-add-btn" aria-haspopup="menu" aria-expanded="false">⊕ Add widget</button>
          <div class="ms-menu" id="ms-menu" role="menu" hidden>
            ${Object.entries(WIDGETS).map(([k, t]) => `
              <button type="button" role="menuitem" data-add="${esc(k)}">${/* safe: widget-table icon svg */ t.icon}<span>${esc(t.title)}</span></button>`).join("")}
          </div>
        </div>
        ${publishHtml}
        <button type="button" class="ms-btn" id="ms-reset">Reset desk</button>
      </div>
    </header>
    <div class="ms-scroll">
      <div class="ms-canvas" id="ms-canvas">
        <div class="ms-empty" id="ms-empty" hidden>
          <p class="microlabel">Blank tape</p>
          <p>Add your first panel with <b>⊕ Add widget</b> above.</p>
        </div>
      </div>
    </div>
    <div class="ms-feed" id="ms-feed"></div>`;

  const canvas = el.querySelector("#ms-canvas");
  const emptyEl = el.querySelector("#ms-empty");
  const addBtn = el.querySelector("#ms-add-btn");
  const menu = el.querySelector("#ms-menu");
  const feed = el.querySelector("#ms-feed");

  /* ---------- persistence ---------- */

  let saveT = 0, saveArmedAt = 0;
  function saveNow() {
    clearTimeout(saveT);
    saveArmedAt = 0;
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* quota — non-fatal */ }
  }
  function save() {
    // debounce 250ms, but never postpone more than 1s during a continuous burst
    const now = Date.now();
    if (!saveArmedAt) saveArmedAt = now;
    localDirty = true;
    schedulePush(); // live sessions mirror every save to the server (800ms debounce)
    if (now - saveArmedAt > 1000) { saveNow(); return; }
    clearTimeout(saveT);
    saveT = setTimeout(saveNow, 250);
  }
  // the router abort only covers in-app navigation — flush on reload/close too
  // (the server push is best-effort there: a killed tab may drop the fetch,
  // and the next live save re-pushes the full desk)
  window.addEventListener("pagehide", () => { saveNow(); if (pushT) pushNow(); }, { signal: sig });

  /* ---------- server sync (live sessions only) ---------- */

  // Demo/offline sessions and the file:// bundle never fetch — the desk keeps
  // the exact pre-sync localStorage behavior there. Live sessions mirror the
  // desk to /api/prefs/myspace.desk: pull-on-render with server-wins, a
  // debounced full-state PUT on every save, and silent-but-logged failures
  // (the desk keeps working locally; the next save retries).
  let pushT = 0;
  let localDirty = false; // any user edit after render — an in-flight pull must not clobber it
  const isLive = () => authMode() === "live" && location.protocol !== "file:";

  function pushNow() {
    clearTimeout(pushT);
    pushT = 0;
    if (!isLive()) return;
    authedCall(`/api/prefs/${DESK_PREF}`, { method: "PUT", body: { value: state } })
      .catch((e) => console.debug("myspace: desk push failed — retrying on next save", e));
  }
  function schedulePush() {
    if (!isLive()) return;
    clearTimeout(pushT);
    pushT = setTimeout(pushNow, 800);
  }
  function pullDesk() {
    if (!isLive()) return;
    authedCall(`/api/prefs/${DESK_PREF}`)
      .then((res) => {
        if (sig?.aborted || localDirty) return; // page gone / user already editing — their push wins
        const server = sanitize(res && res.value); // same sanitizer as local — never trust stored shape
        if (!server) { console.debug("myspace: server desk unusable — keeping local"); return; }
        if (JSON.stringify(server) === JSON.stringify(state)) return; // already in sync
        state = server; // server wins on conflict
        saveNow();      // mirror the adopted desk into localStorage
        layout();
      })
      .catch((e) => {
        if (e && e.status === 404) {
          if (hadLocalDesk) pushNow(); // first login on this account: migrate the local desk up
          return;
        }
        console.debug("myspace: desk pull failed — using local", e);
      });
  }

  /* ---------- widget lifecycle ---------- */

  function spawn(w) {
    const type = WIDGETS[w.type];
    const art = document.createElement("article");
    art.className = "ms-widget tpanel";
    art.dataset.id = w.id;
    art.setAttribute("aria-label", type.title);
    Object.assign(art.style, { left: `${w.x}px`, top: `${w.y}px`, width: `${w.w}px`, height: `${w.h}px`, zIndex: w.z });
    art.innerHTML = `
      <div class="ms-head tpanel-head" tabindex="0" aria-label="${esc(type.title)} — drag to move, arrow keys to nudge">
        <span class="ms-grip" aria-hidden="true">⋮⋮</span>
        <h2>${esc(type.title)}</h2>
        <span class="ms-tools"></span>
        <span class="ms-actions">
          <button type="button" data-act="dup" title="Duplicate" aria-label="Duplicate ${esc(type.title)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V6a2 2 0 0 1 2-2h10"/></svg>
          </button>
          <button type="button" data-act="rm" title="Remove" aria-label="Remove ${esc(type.title)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m5 5 14 14M19 5 5 19"/></svg>
          </button>
        </span>
      </div>
      <div class="ms-body"></div>
      <div class="ms-resize" aria-hidden="true"></div>`;
    canvas.appendChild(art);
    mountType(art, w);

    art.querySelector('[data-act="rm"]').addEventListener("click", () => removeWidget(w.id));
    art.querySelector('[data-act="dup"]').addEventListener("click", () => duplicateWidget(w.id));

    // keyboard nudge on the focused head
    art.querySelector(".ms-head").addEventListener("keydown", (ev) => {
      const d = { ArrowLeft: [-SNAP, 0], ArrowRight: [SNAP, 0], ArrowUp: [0, -SNAP], ArrowDown: [0, SNAP] }[ev.key];
      if (!d) return;
      ev.preventDefault();
      w.x = Math.max(0, w.x + d[0] * (ev.shiftKey ? 4 : 1));
      w.y = Math.max(0, w.y + d[1] * (ev.shiftKey ? 4 : 1));
      art.style.left = `${w.x}px`;
      art.style.top = `${w.y}px`;
      save();
      growCanvas();
    });
    return art;
  }

  // Mobile feed card — same .ms-head/.ms-tools/.ms-body contract as spawn(),
  // so the registry mount()s are byte-identical; only the desk-edit chrome
  // (drag grip, dup/remove, resize handle, keyboard nudge) is absent. Cards
  // are read-only by construction: the canvas pointer mechanics never see them.
  function spawnCard(w) {
    const type = WIDGETS[w.type];
    const art = document.createElement("article");
    art.className = "ms-widget tpanel";
    art.dataset.id = w.id;
    art.setAttribute("aria-label", type.title);
    art.style.height = `${Math.min(w.h, 460)}px`; // author's height, capped for phone viewports
    art.innerHTML = `
      <div class="ms-head tpanel-head">
        <h2>${esc(type.title)}</h2>
        <span class="ms-tools"></span>
      </div>
      <div class="ms-body"></div>`;
    feed.appendChild(art);
    mountType(art, w);
  }

  function mountType(art, w) {
    ctrls.get(w.id)?.abort();
    const ctrl = new AbortController();
    ctrls.set(w.id, ctrl);
    const ctx = {
      signal: ctrl.signal,
      save,
      remount: () => mountType(art, w),
    };
    WIDGETS[w.type].mount(art, w, ctx);
  }

  function addWidget(typeKey) {
    const type = WIDGETS[typeKey];
    const n = state.widgets.length;
    const w = {
      id: `w${++state.seq}`,
      type: typeKey,
      config: type.defaults(),
      x: snap(24 + (n % 6) * 40),
      y: snap(24 + (n % 6) * 32),
      w: type.w, h: type.h,
      z: ++state.seq,
    };
    state.widgets.push(w);
    const art = spawn(w);
    art.querySelector(".ms-head").focus({ preventScroll: true });
    save();
    growCanvas();
    updateEmpty();
  }

  function removeWidget(id) {
    ctrls.get(id)?.abort();
    ctrls.delete(id);
    canvas.querySelector(`[data-id="${id}"]`)?.remove();
    state.widgets = state.widgets.filter((w) => w.id !== id);
    save();
    growCanvas();
    updateEmpty();
  }

  function duplicateWidget(id) {
    const src = state.widgets.find((w) => w.id === id);
    if (!src) return;
    const w = {
      ...src,
      id: `w${++state.seq}`,
      config: JSON.parse(JSON.stringify(src.config)),
      x: src.x + 24, y: src.y + 24,
      z: ++state.seq,
    };
    state.widgets.push(w);
    spawn(w);
    save();
    growCanvas();
  }

  function updateEmpty() { emptyEl.hidden = state.widgets.length > 0; }

  function growCanvas() {
    const bottom = Math.max(0, ...state.widgets.map((w) => w.y + w.h));
    const right = Math.max(0, ...state.widgets.map((w) => w.x + w.w));
    canvas.style.minHeight = `${Math.max(560, bottom + 160)}px`;
    canvas.style.minWidth = `${Math.max(960, right + 40)}px`;
  }

  // The one place widgets materialize. Desktop (≥760px): the drag canvas,
  // exactly the pre-Phase-4 behavior. Below 760px: the read-only stacked feed —
  // identical registry mounts via mountType(), none of the desk-edit chrome.
  // Called at boot, on viewport flips across 760px, and after adopting a
  // server desk.
  function layout() {
    for (const c of ctrls.values()) c.abort();
    ctrls.clear();
    canvas.querySelectorAll(".ms-widget").forEach((n) => n.remove());
    feed.innerHTML = "";
    const mobile = mq.matches;
    el.classList.toggle("ms-mobile", mobile);
    if (mobile) {
      // y-order (then x) — the desk's own top-to-bottom reading order beats
      // z-order, which is just click recency
      const ordered = [...state.widgets].sort((a, b) => a.y - b.y || a.x - b.x);
      ordered.forEach(spawnCard);
      if (!ordered.length) feed.innerHTML = `<p class="ms-feed-empty microlabel">Blank tape — add panels from a desktop browser.</p>`;
    } else {
      state.widgets.forEach(spawn);
      growCanvas();
    }
    updateEmpty();
  }

  /* ---------- pointer mechanics: drag, resize, bring-to-front ---------- */

  canvas.addEventListener("pointerdown", (ev) => {
    const art = ev.target.closest(".ms-widget");
    if (!art) return;
    const w = state.widgets.find((x) => x.id === art.dataset.id);
    if (!w) return;

    // bring to front on any press
    if (state.widgets.some((o) => o !== w && o.z > w.z)) {
      w.z = ++state.seq;
      art.style.zIndex = w.z;
      save();
    }

    if (ev.button !== 0) return; // primary button only
    const isResize = ev.target.closest(".ms-resize");
    const isDragZone = ev.target.closest(".ms-head") && !ev.target.closest("button, select, input, a, textarea");
    if (!isResize && !isDragZone) return;

    ev.preventDefault();
    const mode = isResize ? "resize" : "drag";
    const startX = ev.clientX, startY = ev.clientY;
    const base = { x: w.x, y: w.y, w: w.w, h: w.h };
    const type = WIDGETS[w.type];
    let started = false;
    const op = new AbortController();

    try { art.setPointerCapture(ev.pointerId); } catch { /* synthetic pointers */ }

    window.addEventListener("pointermove", (mv) => {
      const dx = mv.clientX - startX, dy = mv.clientY - startY;
      if (!started) {
        if (Math.hypot(dx, dy) < 3) return; // protect plain header clicks
        started = true;
        document.body.classList.add("ms-dragging");
        art.classList.add("ms-active");
      }
      if (mode === "drag") {
        w.x = Math.max(0, snap(base.x + dx));
        w.y = Math.max(0, snap(base.y + dy));
        art.style.left = `${w.x}px`;
        art.style.top = `${w.y}px`;
      } else {
        w.w = Math.min(1400, Math.max(type.minW, snap(base.w + dx)));
        w.h = Math.min(1000, Math.max(type.minH, snap(base.h + dy)));
        art.style.width = `${w.w}px`;
        art.style.height = `${w.h}px`;
      }
    }, { signal: op.signal });

    const finish = () => {
      op.abort();
      document.body.classList.remove("ms-dragging");
      art.classList.remove("ms-active");
      if (!started) return;
      save();
      growCanvas();
      if (mode === "resize" && type.resizeRemount) mountType(art, w);
    };
    window.addEventListener("pointerup", finish, { signal: op.signal });
    window.addEventListener("pointercancel", finish, { signal: op.signal });
    sig?.addEventListener("abort", finish, { signal: op.signal }); // nav mid-drag
  }, { signal: sig });

  /* ---------- toolbar ---------- */

  addBtn.addEventListener("click", () => {
    const open = !menu.hidden;
    menu.hidden = open;
    addBtn.setAttribute("aria-expanded", String(!open));
  }, { signal: sig });

  menu.addEventListener("click", (ev) => {
    const item = ev.target.closest("[data-add]");
    if (!item) return;
    menu.hidden = true;
    addBtn.setAttribute("aria-expanded", "false");
    addWidget(item.dataset.add);
  }, { signal: sig });

  document.addEventListener("pointerdown", (ev) => {
    if (!menu.hidden && !ev.target.closest(".ms-add")) {
      menu.hidden = true;
      addBtn.setAttribute("aria-expanded", "false");
    }
  }, { signal: sig });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !menu.hidden) {
      menu.hidden = true;
      addBtn.setAttribute("aria-expanded", "false");
      addBtn.focus();
    }
  }, { signal: sig });

  // Roving focus in the open add-widget menu: Arrow keys cycle, Home/End jump
  // (Esc close is handled just above). Listener sits on the .ms-add wrapper so
  // ArrowDown works from the trigger button too (indexOf -1 → first item).
  el.querySelector(".ms-add").addEventListener("keydown", (ev) => {
    if (menu.hidden) return;
    const items = [...menu.querySelectorAll("[data-add]")];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    let to = null;
    if (ev.key === "ArrowDown") to = items[i < 0 ? 0 : (i + 1) % items.length];
    else if (ev.key === "ArrowUp") to = items[i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length];
    else if (ev.key === "Home") to = items[0];
    else if (ev.key === "End") to = items[items.length - 1];
    if (!to) return;
    ev.preventDefault();
    to.focus();
  }, { signal: sig });

  el.querySelector("#ms-reset").addEventListener("click", () => {
    if (!confirm("Reset your desk to the starter layout?")) return;
    state = starter(state.seq);
    localDirty = true; // a reset outranks an in-flight server pull like any edit
    saveNow();
    schedulePush(); // resets sync to the server like any other desk change
    layout();
  }, { signal: sig });

  /* ---------- publish desk to org (live members only) ---------- */

  if (canPublish) {
    const pubBtn = el.querySelector("#ms-pub-btn");
    const pop = el.querySelector("#ms-pub-pop");
    const nameInput = pop.querySelector("#ms-pub-name");
    const pubErr = pop.querySelector(".ms-pub-err");
    const saveBtn = pop.querySelector("[data-pub-save]");
    const cancelBtn = pop.querySelector("[data-pub-cancel]");
    const flash = el.querySelector("#ms-pub-flash");
    let flashT = 0;

    const showErr = (msg) => { pubErr.textContent = msg; pubErr.hidden = false; };
    const openPop = () => {
      pop.hidden = false;
      pubBtn.setAttribute("aria-expanded", "true");
      pubErr.hidden = true;
      nameInput.focus();
      nameInput.select();
    };
    const closePop = ({ focusBtn = true } = {}) => {
      if (pop.hidden) return;
      pop.hidden = true;
      pubBtn.setAttribute("aria-expanded", "false");
      if (focusBtn) pubBtn.focus();
    };

    pubBtn.addEventListener("click", () => { if (pop.hidden) openPop(); else closePop(); }, { signal: sig });
    cancelBtn.addEventListener("click", () => closePop(), { signal: sig });

    saveBtn.addEventListener("click", () => {
      const name = nameInput.value.trim();
      pubErr.hidden = true;
      if (!name) { showErr("Give the template a name."); nameInput.focus(); return; }
      saveBtn.disabled = true;
      authedCall("/api/orgs/desks", { method: "POST", body: { name, desk: state } })
        .then(() => {
          closePop({ focusBtn: false });
          nameInput.value = "";
          clearTimeout(flashT);
          flash.textContent = `Published to ${org()?.name || "your org"} ✓`;
          flash.hidden = false;
          flashT = setTimeout(() => { flash.hidden = true; }, 2600);
          pubBtn.focus();
        })
        .catch((e) => {
          if (e && e.status === 409) showErr(e.message || "A template with that name already exists.");
          else if (e && e.status === 413) showErr(e.message || "This desk is too large to publish (64KB limit).");
          else if (e && e.status === 422) showErr(e.message || "That name isn't valid (1–60 characters).");
          else showErr((e && e.message) || "Couldn't publish — try again.");
        })
        .then(() => { saveBtn.disabled = false; });
    }, { signal: sig });

    nameInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); saveBtn.click(); }
    }, { signal: sig });

    // Esc closes (focus returns to the trigger); Tab roves within the popover.
    pop.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { ev.stopPropagation(); closePop(); return; }
      if (ev.key !== "Tab") return;
      const order = [nameInput, cancelBtn, saveBtn];
      const i = order.indexOf(document.activeElement);
      if (i === -1) return;
      ev.preventDefault();
      order[(i + (ev.shiftKey ? -1 : 1) + order.length) % order.length].focus();
    }, { signal: sig });

    // Outside-click dismiss (doesn't steal focus back to the trigger).
    document.addEventListener("pointerdown", (ev) => {
      if (!pop.hidden && !ev.target.closest(".ms-publish")) closePop({ focusBtn: false });
    }, { signal: sig });
  }

  /* ---------- live ticks ---------- */

  window.addEventListener("gf:tick", (ev) => {
    const host = mq.matches ? feed : canvas; // widgets live in exactly one of the two
    for (const w of state.widgets) {
      const type = WIDGETS[w.type];
      if (!type.onTick) continue;
      const art = host.querySelector(`[data-id="${w.id}"]`);
      if (art) type.onTick(art, w, ev.detail);
    }
  }, { signal: sig });

  /* ---------- boot ---------- */

  mq.addEventListener("change", layout, { signal: sig }); // crossing 760px rebuilds the widget layer
  layout();
  saveNow(); // persists the starter on first visit (local only — boot never pushes)
  pullDesk(); // live sessions: adopt the server desk (server wins) or migrate local up on 404
}
