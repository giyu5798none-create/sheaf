// Organization console (#/org) — create/join, members, invites, shared
// watchlist, desk templates, SSO note. Live-backend only: in demo/file:// mode
// the page renders an honest note and fires ZERO fetches. Role-adaptive —
// admin-only sections are ABSENT (never disabled) for members; owner-only
// controls (mint admin invites, ownership transfer) appear only for owners.
//
// Error contract mirrored from the backend: 429 rate limit · 404 uniform
// bad-invite · 409 conflicts (in-org, seats, caps, last-owner, dup) · 422
// validation · 401 dead session. Every listener hangs on pageSignal() so
// subscriptions don't pile up across navigations.
// Named single-line imports/exports only — the share bundler requires it.

import { pageSignal } from "../router.js";
import { authMode, org, refreshOrg, authedCall, displayName, currentUser, logout } from "../auth.js";
import { orgStarredSymbols, toggleOrgStar } from "../watchlist.js";
import { contracts } from "../data.js";

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const RANK = { member: 0, admin: 1, owner: 2 };

const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleDateString() : "—");

/* ---------- shared form helpers (mirror account.js) ---------- */

function setErr(input, errEl, msg) {
  if (msg) { input.setAttribute("aria-invalid", "true"); errEl.textContent = msg; }
  else { input.removeAttribute("aria-invalid"); errEl.textContent = ""; }
}

function flash(el, msg, sig) {
  el.textContent = msg;
  const t = setTimeout(() => { el.textContent = ""; }, 4000);
  sig.addEventListener("abort", () => clearTimeout(t), { once: true });
}

function handle401(e) {
  if (e.status === 401) logout(); // gf:auth → guard bounces to #/home
}

function failMsg(e) {
  if (e.status === 429) return "Too many attempts — wait about 15 minutes, then try again.";
  if (e.status === 401) return "Session expired — sign in again.";
  return e.status ? (e.message || `Error ${e.status}`) : "Backend unreachable — try again.";
}

// Copy an invite code: clipboard API first, DOM text-selection fallback so the
// user can press ⌘/Ctrl+C when clipboard access is blocked (file://, no perms).
async function copyCode(code, btn, sig) {
  const orig = btn.textContent;
  const done = (msg) => {
    btn.textContent = msg;
    const t = setTimeout(() => { btn.textContent = orig; }, 2000);
    sig.addEventListener("abort", () => clearTimeout(t), { once: true });
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(code);
      done("Copied");
      return;
    }
  } catch { /* fall through to selection */ }
  const codeEl = document.getElementById(`org-code-${code}`);
  if (codeEl && window.getSelection) {
    const range = document.createRange();
    range.selectNodeContents(codeEl);
    const selc = window.getSelection();
    selc.removeAllRanges();
    selc.addRange(range);
    done("Press ⌘/Ctrl+C");
  } else {
    done("Copy failed");
  }
}

/* ==================== entry ==================== */

export function render(el) {
  const sig = pageSignal();
  if (!currentUser()) return; // router guard bounces logged-out visitors first
  if (authMode() !== "live") return renderDemo(el);
  const o = org();
  if (!o) return renderNoOrg(el, sig);
  return renderConsole(el, sig, o);
}

/* ---------- demo / offline: honest note, zero fetches ---------- */

function renderDemo(el) {
  el.innerHTML = `
    <header class="term-head">
      <div><h1>Organization</h1>
        <span class="microlabel">OFFLINE DEMO</span></div>
    </header>
    <div class="acct-page">
      <section class="acct-sec">
        <h2>Organizations need the live backend</h2>
        <p class="sec-sub">You're in the offline demo, so there's no server to hold an organization, its members, or a shared desk. Sign in to a live Sheaf account to create or join an org.</p>
        <p class="org-note" role="status">No network calls are made from this page in demo mode.</p>
      </section>
    </div>`;
}

/* ---------- no org: create + join ---------- */

function renderNoOrg(el, sig) {
  el.innerHTML = `
    <header class="term-head">
      <div><h1>Organization</h1>
        <span class="microlabel">Not in an organization</span></div>
    </header>
    <div class="acct-page">

      <section class="acct-sec" aria-labelledby="org-h-create">
        <h2 id="org-h-create">Create an organization</h2>
        <p class="sec-sub">Start a shared desk for your team — you'll be the owner. Plan defaults to Desk (trial — billing not wired) with 5 seats.</p>
        <form id="org-create-form" novalidate>
          <div class="af-field">
            <label class="microlabel" for="org-create-name">Organization name</label>
            <input class="af-input" id="org-create-name" maxlength="60" autocomplete="organization"
              aria-describedby="org-create-hint org-create-err">
            <p class="microlabel" id="org-create-hint">1–60 characters. Everyone in the org sees this name.</p>
            <p class="af-err" id="org-create-err"></p>
          </div>
          <button type="submit" class="ms-btn ms-btn-accent" id="org-create-btn">Create organization</button>
          <p class="af-ok" role="status" id="org-create-ok"></p>
        </form>
      </section>

      <section class="acct-sec" aria-labelledby="org-h-join">
        <h2 id="org-h-join">Join with an invite code</h2>
        <p class="sec-sub">Paste the code a teammate shared with you.</p>
        <form id="org-join-form" novalidate>
          <div class="af-field">
            <label class="microlabel" for="org-join-code">Invite code</label>
            <input class="af-input" id="org-join-code" autocomplete="off" spellcheck="false"
              aria-describedby="org-join-err">
            <p class="af-err" id="org-join-err"></p>
          </div>
          <button type="submit" class="ms-btn ms-btn-accent" id="org-join-btn">Join organization</button>
        </form>
      </section>

    </div>`;

  const $ = (id) => el.querySelector(`#${id}`);

  const cName = $("org-create-name"), cErr = $("org-create-err"), cBtn = $("org-create-btn");
  $("org-create-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const v = cName.value.trim();
    if (!v) return setErr(cName, cErr, "Enter a name.");
    if (v.length > 60) return setErr(cName, cErr, "60 characters max.");
    setErr(cName, cErr, "");
    cBtn.disabled = true; cBtn.textContent = "Creating…";
    try {
      await authedCall("/api/orgs", { method: "POST", body: { name: v } });
      await refreshOrg();
      if (sig.aborted) return;
      render(el); // now in-org → re-render into the console
    } catch (e) {
      if (sig.aborted) return;
      cBtn.disabled = false; cBtn.textContent = "Create organization";
      handle401(e);
      setErr(cName, cErr,
        e.status === 422 ? "Name must be 1–60 characters."
        : e.status === 409 ? "You're already in an organization."
        : failMsg(e));
    }
  }, { signal: sig });

  const jCode = $("org-join-code"), jErr = $("org-join-err"), jBtn = $("org-join-btn");
  $("org-join-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const v = jCode.value.trim();
    if (!v) return setErr(jCode, jErr, "Enter an invite code.");
    setErr(jCode, jErr, "");
    jBtn.disabled = true; jBtn.textContent = "Joining…";
    try {
      await authedCall("/api/orgs/join", { method: "POST", body: { code: v } });
      await refreshOrg();
      if (sig.aborted) return;
      render(el);
    } catch (e) {
      if (sig.aborted) return;
      jBtn.disabled = false; jBtn.textContent = "Join organization";
      handle401(e);
      setErr(jCode, jErr,
        e.status === 429 ? "Too many attempts — wait about 15 minutes, then try again."
        : e.status === 404 ? "That invite code is invalid or expired."
        : e.status === 409 ? (e.message || "Couldn't join — you may already be in an org, or it's full.")
        : failMsg(e));
    }
  }, { signal: sig });
}

/* ---------- in org: the console ---------- */

function renderConsole(el, sig, o) {
  const isOwner = o.role === "owner";
  const isAdmin = RANK[o.role] >= RANK.admin;
  const $ = (id) => el.querySelector(`#${id}`);

  const renameBlock = isAdmin ? `
    <form id="org-rename-form" novalidate>
      <div class="af-field">
        <label class="microlabel" for="org-rename">Rename organization</label>
        <input class="af-input" id="org-rename" maxlength="60" value="${esc(o.name)}"
          aria-describedby="org-rename-hint org-rename-err">
        <p class="microlabel" id="org-rename-hint">1–60 characters. Everyone in the org sees this name.</p>
        <p class="af-err" id="org-rename-err"></p>
      </div>
      <button type="submit" class="ms-btn ms-btn-accent" id="org-rename-save">Save name</button>
      <p class="af-ok" role="status" id="org-rename-ok"></p>
    </form>` : "";

  const invitesSection = isAdmin ? `
    <section class="acct-sec" aria-labelledby="org-h-invites">
      <h2 id="org-h-invites">Invites</h2>
      <p class="sec-sub">No email service — copy the code and share it yourself.</p>
      <form id="org-invite-form" novalidate>
        <div class="af-field">
          <label class="microlabel" for="org-invite-role">Role</label>
          <select class="af-input org-select" id="org-invite-role">
            <option value="member">Member</option>
            ${isOwner ? `<option value="admin">Admin</option>` : ""}
          </select>
        </div>
        <div class="af-field">
          <label class="microlabel" for="org-invite-max">Max uses</label>
          <input class="af-input" id="org-invite-max" type="number" min="1" max="100" value="10"
            inputmode="numeric" aria-describedby="org-invite-max-hint">
          <p class="microlabel" id="org-invite-max-hint">1–100. Default 10.</p>
        </div>
        <div class="af-field">
          <label class="microlabel" for="org-invite-exp">Expires in (days)</label>
          <input class="af-input" id="org-invite-exp" type="number" min="1" max="30" value="14"
            inputmode="numeric" aria-describedby="org-invite-exp-hint">
          <p class="microlabel" id="org-invite-exp-hint">1–30. Default 14.</p>
        </div>
        <button type="submit" class="ms-btn ms-btn-accent" id="org-invite-btn">Create invite</button>
        <p class="af-err" id="org-invite-err"></p>
        <p class="af-ok" role="status" id="org-invite-ok"></p>
      </form>
      <div id="org-invites-box"></div>
    </section>` : "";

  el.innerHTML = `
    <header class="term-head">
      <div><h1>Organization</h1>
        <span class="microlabel">${esc(o.name)} · ${esc(o.role.toUpperCase())}</span></div>
    </header>
    <div class="acct-page">

      <section class="acct-sec" aria-labelledby="org-h-ov">
        <h2 id="org-h-ov">Overview</h2>
        <dl class="af-row"><dt>Organization</dt><dd id="org-ov-name">${esc(o.name)}</dd></dl>
        <dl class="af-row"><dt>Your role</dt><dd><span class="org-role-chip ${esc(o.role)}">${esc(o.role.toUpperCase())}</span></dd></dl>
        <p class="sec-sub">${esc(o.plan.toUpperCase())} · <span id="org-seatline">… of ${esc(o.seatLimit)} seats</span> · display pricing — billing isn't wired up.</p>
        ${renameBlock}
      </section>

      <section class="acct-sec" aria-labelledby="org-h-members">
        <h2 id="org-h-members">Members</h2>
        <p class="sec-sub">${isOwner ? "Change roles or remove members. Making someone owner is a two-step confirm."
          : isAdmin ? "Admins can remove members." : "Everyone in your organization."}</p>
        <div id="org-members-box"></div>
        <div class="org-members-foot">
          ${isOwner
            ? `<button type="button" class="ms-btn" id="org-leave-btn" disabled>Leave organization</button>
               <span class="microlabel">Transfer ownership to another member before you can leave.</span>`
            : `<button type="button" class="ms-btn" id="org-leave-btn">Leave organization</button>`}
        </div>
      </section>

      ${invitesSection}

      <section class="acct-sec" aria-labelledby="org-h-wl">
        <h2 id="org-h-wl">Shared watchlist</h2>
        <div class="af-field">
          <label class="microlabel" for="org-wl-add">Add a contract to the shared list</label>
          <select class="af-input org-select" id="org-wl-add"></select>
          <p class="microlabel">Everyone in the org sees the same shared watchlist. Personal stars stay personal.</p>
        </div>
        <div id="org-wl-box"></div>
      </section>

      <section class="acct-sec" aria-labelledby="org-h-desks">
        <h2 id="org-h-desks">Desk templates</h2>
        <p class="sec-sub">Apply a shared desk layout to your own My Space.</p>
        <div id="org-desks-box"></div>
        <p class="microlabel">Publish your current desk from My Space to add a template here.</p>
      </section>

      <section class="acct-sec" aria-labelledby="org-h-sso">
        <h2 id="org-h-sso">Single sign-on</h2>
        <p class="sec-sub">SSO — available on Enterprise. Contact us at desk@sheaf.app.</p>
      </section>

    </div>`;

  /* ----- 1. Overview: seat count + rename ----- */

  async function loadOverview() {
    try {
      const data = await authedCall("/api/orgs");
      if (sig.aborted) return;
      const info = data.org || {};
      const seat = $("org-seatline");
      if (seat) seat.textContent = `${info.memberCount ?? "—"} of ${info.seatLimit ?? o.seatLimit} seats`;
    } catch (e) {
      if (sig.aborted) return;
      handle401(e);
      const seat = $("org-seatline");
      if (seat) seat.textContent = `— of ${o.seatLimit} seats`;
    }
  }

  if (isAdmin) {
    const rName = $("org-rename"), rErr = $("org-rename-err"), rBtn = $("org-rename-save");
    $("org-rename-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const v = rName.value.trim();
      if (!v) return setErr(rName, rErr, "Enter a name.");
      if (v.length > 60) return setErr(rName, rErr, "60 characters max.");
      setErr(rName, rErr, "");
      rBtn.disabled = true; rBtn.textContent = "Saving…";
      try {
        await authedCall("/api/orgs", { method: "PATCH", body: { name: v } });
        await refreshOrg();
        if (sig.aborted) return;
        const nm = $("org-ov-name"); if (nm) nm.textContent = v;
        flash($("org-rename-ok"), "Saved", sig);
      } catch (e) {
        if (sig.aborted) return;
        handle401(e);
        setErr(rName, rErr, e.status === 422 ? "Name must be 1–60 characters." : failMsg(e));
      }
      rBtn.disabled = false; rBtn.textContent = "Save name";
    }, { signal: sig });
  }

  /* ----- 2. Members ----- */

  const membersBox = $("org-members-box");
  let transferTimer = 0;
  sig.addEventListener("abort", () => clearTimeout(transferTimer), { once: true });

  function paintMembers(members) {
    const myEmail = currentUser()?.email;
    const rows = members.map((m) => {
      const isSelf = m.email === myEmail;
      const name = m.displayName || m.email;
      let ctrl;
      if (isOwner && !isSelf) {
        ctrl = `
          <label class="org-vis-hidden" for="org-role-${m.userId}">Role for ${esc(name)}</label>
          <select class="org-select" id="org-role-${m.userId}" data-role-select data-uid="${m.userId}" data-name="${esc(name)}">
            <option value="member"${m.role === "member" ? " selected" : ""}>Member</option>
            <option value="admin"${m.role === "admin" ? " selected" : ""}>Admin</option>
            <option value="owner">Make owner…</option>
          </select>
          <button type="button" class="ms-btn" data-remove-uid="${m.userId}" data-name="${esc(name)}">Remove</button>`;
      } else if (isAdmin && !isSelf && m.role === "member") {
        ctrl = `<span class="org-role-chip ${esc(m.role)}">${esc(m.role.toUpperCase())}</span>
          <button type="button" class="ms-btn" data-remove-uid="${m.userId}" data-name="${esc(name)}">Remove</button>`;
      } else {
        ctrl = `<span class="org-role-chip ${esc(m.role)}">${esc(m.role.toUpperCase())}</span>`;
      }
      return `<div class="org-row" role="listitem">
        <div class="org-row-main">
          <span class="org-row-name">${esc(name)}${isSelf ? ` <span class="org-you">YOU</span>` : ""}</span>
          <span class="org-row-sub">${esc(m.email)} · joined ${esc(fmtWhen(m.joinedAt))}</span>
        </div>
        <div class="org-row-ctrl">${ctrl}</div>
      </div>`;
    }).join("");
    membersBox.innerHTML = `<div class="org-rows" role="list">${rows}</div>
      <p class="af-err" id="org-members-err" role="status"></p>
      <div id="org-transfer-slot"></div>`;
  }

  async function loadMembers() {
    membersBox.innerHTML = `<p class="sec-sub">Loading members…</p>`;
    try {
      const data = await authedCall("/api/orgs/members");
      if (sig.aborted) return;
      paintMembers(data.members || []);
    } catch (e) {
      if (sig.aborted) return;
      handle401(e);
      membersBox.innerHTML = `<p class="af-err">${e.status === 401 ? "Session expired — sign in again."
        : "Couldn't load members — backend unreachable."}</p>
        <button type="button" class="ms-btn" data-members-retry>Retry</button>`;
    }
  }

  function cancelTransfer() {
    clearTimeout(transferTimer);
    const slot = $("org-transfer-slot");
    if (slot) slot.innerHTML = "";
    loadMembers(); // reset the select that was moved to "owner" to server truth
  }

  function armTransfer(name, uid) {
    clearTimeout(transferTimer);
    const slot = $("org-transfer-slot");
    if (!slot) return;
    slot.innerHTML = `
      <div class="org-transfer" role="group" aria-label="Confirm ownership transfer">
        <p class="org-transfer-msg">Make <strong>${esc(name)}</strong> the owner? You'll become an admin — only the new owner can undo this.</p>
        <div class="org-transfer-actions">
          <button type="button" class="ms-btn btn-danger armed" data-transfer-confirm data-uid="${uid}">Confirm transfer</button>
          <button type="button" class="ms-btn" data-transfer-cancel>Cancel</button>
        </div>
      </div>`;
    transferTimer = setTimeout(cancelTransfer, 8000);
  }

  async function changeRole(uid, role, sel) {
    sel.disabled = true;
    try {
      await authedCall(`/api/orgs/members/${uid}`, { method: "PATCH", body: { role } });
      if (sig.aborted) return;
      loadMembers();
    } catch (e) {
      if (sig.aborted) return;
      handle401(e);
      loadMembers(); // repaint resets selects; then surface the error
      const errEl = $("org-members-err");
      if (errEl) errEl.textContent = failMsg(e);
    }
  }

  async function doTransfer(uid) {
    clearTimeout(transferTimer);
    const btn = el.querySelector("[data-transfer-confirm]");
    if (btn) { btn.disabled = true; btn.textContent = "Transferring…"; }
    try {
      await authedCall(`/api/orgs/members/${uid}`, { method: "PATCH", body: { role: "owner" } });
      await refreshOrg(); // my role owner → admin
      if (sig.aborted) return;
      render(el); // whole console repaints under the new role
    } catch (e) {
      if (sig.aborted) return;
      handle401(e);
      cancelTransfer();
      const errEl = $("org-members-err");
      if (errEl) errEl.textContent = failMsg(e);
    }
  }

  async function removeMember(uid, btn) {
    btn.disabled = true;
    const errEl = $("org-members-err");
    if (errEl) errEl.textContent = "";
    try {
      await authedCall(`/api/orgs/members/${uid}`, { method: "DELETE" });
      if (sig.aborted) return;
      loadMembers();
      loadOverview(); // seat count changed
    } catch (e) {
      if (sig.aborted) return;
      btn.disabled = false;
      handle401(e);
      if (errEl) errEl.textContent = failMsg(e);
    }
  }

  membersBox.addEventListener("change", (ev) => {
    const sel = ev.target.closest("[data-role-select]");
    if (!sel) return;
    if (sel.value === "owner") armTransfer(sel.dataset.name, sel.dataset.uid);
    else changeRole(sel.dataset.uid, sel.value, sel);
  }, { signal: sig });

  membersBox.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-members-retry]")) return loadMembers();
    const conf = ev.target.closest("[data-transfer-confirm]");
    if (conf) return doTransfer(conf.dataset.uid);
    if (ev.target.closest("[data-transfer-cancel]")) return cancelTransfer();
    const rm = ev.target.closest("[data-remove-uid]");
    if (rm) return removeMember(rm.dataset.removeUid, rm);
  }, { signal: sig });

  const leaveBtn = $("org-leave-btn");
  if (leaveBtn && !isOwner) {
    let leaveArmed = false, leaveTimer = 0;
    const disarmLeave = () => {
      clearTimeout(leaveTimer); leaveArmed = false;
      leaveBtn.classList.remove("armed");
      leaveBtn.textContent = "Leave organization";
    };
    sig.addEventListener("abort", () => clearTimeout(leaveTimer), { once: true });
    leaveBtn.addEventListener("click", async () => {
      if (!leaveArmed) {
        leaveArmed = true;
        leaveBtn.classList.add("armed");
        leaveBtn.textContent = "Click again to leave";
        leaveTimer = setTimeout(disarmLeave, 6000);
        return;
      }
      clearTimeout(leaveTimer);
      leaveBtn.disabled = true; leaveBtn.textContent = "Leaving…";
      try {
        await authedCall("/api/orgs/leave", { method: "POST" });
        await refreshOrg();
        if (sig.aborted) return;
        render(el); // now no-org
      } catch (e) {
        if (sig.aborted) return;
        disarmLeave();
        leaveBtn.disabled = false;
        handle401(e);
        const errEl = $("org-members-err");
        if (errEl) errEl.textContent = failMsg(e);
      }
    }, { signal: sig });
  }

  /* ----- 3. Invites (admin+ only) ----- */

  if (isAdmin) {
    const invBox = $("org-invites-box");

    function paintInvites(invites) {
      if (!invites.length) { invBox.innerHTML = `<p class="sec-sub">No invite codes yet.</p>`; return; }
      const rows = invites.map((iv) => {
        const code = iv.code || "";
        const used = `${iv.useCount ?? 0}/${iv.maxUses ?? "—"} uses`;
        const revoked = iv.revoked ? ` · <span class="org-revoked">revoked</span>` : "";
        return `<div class="org-row org-invite-row" role="listitem">
          <div class="org-row-main">
            <code class="org-code" id="org-code-${esc(code)}">${esc(code)}</code>
            <span class="org-row-sub">${esc((iv.role || "member").toUpperCase())} · ${used} · expires ${esc(fmtWhen(iv.expiresAt))}${revoked}</span>
          </div>
          <div class="org-row-ctrl">
            <button type="button" class="ms-btn" data-copy="${esc(code)}">Copy</button>
            ${iv.revoked ? "" : `<button type="button" class="ms-btn" data-revoke="${esc(code)}">Revoke</button>`}
          </div>
        </div>`;
      }).join("");
      invBox.innerHTML = `<div class="org-rows" role="list">${rows}</div>
        <p class="af-err" id="org-invite-list-err" role="status"></p>`;
    }

    async function loadInvites() {
      invBox.innerHTML = `<p class="sec-sub">Loading invites…</p>`;
      try {
        const data = await authedCall("/api/orgs/invites");
        if (sig.aborted) return;
        paintInvites(data.invites || []);
      } catch (e) {
        if (sig.aborted) return;
        handle401(e);
        invBox.innerHTML = `<p class="af-err">Couldn't load invites — backend unreachable.</p>
          <button type="button" class="ms-btn" data-invites-retry>Retry</button>`;
      }
    }

    const invBtn = $("org-invite-btn"), invErr = $("org-invite-err");
    $("org-invite-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const roleEl = $("org-invite-role");
      const body = { role: roleEl ? roleEl.value : "member" };
      const mx = parseInt($("org-invite-max").value, 10);
      const ex = parseInt($("org-invite-exp").value, 10);
      if (Number.isFinite(mx)) body.maxUses = mx;
      if (Number.isFinite(ex)) body.expiresDays = ex;
      invErr.textContent = "";
      invBtn.disabled = true; invBtn.textContent = "Creating…";
      try {
        await authedCall("/api/orgs/invites", { method: "POST", body });
        if (sig.aborted) return;
        flash($("org-invite-ok"), "Invite created — copy the code below.", sig);
        loadInvites();
      } catch (e) {
        if (sig.aborted) return;
        handle401(e);
        invErr.textContent = e.status === 422 ? "Check the values and try again." : failMsg(e);
      }
      invBtn.disabled = false; invBtn.textContent = "Create invite";
    }, { signal: sig });

    invBox.addEventListener("click", async (ev) => {
      if (ev.target.closest("[data-invites-retry]")) return loadInvites();
      const copyBtn = ev.target.closest("[data-copy]");
      if (copyBtn) return copyCode(copyBtn.dataset.copy, copyBtn, sig);
      const rev = ev.target.closest("[data-revoke]");
      if (!rev) return;
      rev.disabled = true;
      try {
        await authedCall(`/api/orgs/invites/${encodeURIComponent(rev.dataset.revoke)}`, { method: "DELETE" });
        if (sig.aborted) return;
        loadInvites();
      } catch (e) {
        if (sig.aborted) return;
        rev.disabled = false;
        handle401(e);
        const errEl = $("org-invite-list-err");
        if (errEl) errEl.textContent = failMsg(e);
      }
    }, { signal: sig });

    loadInvites();
  }

  /* ----- 4. Shared watchlist (via watchlist.js org store) ----- */

  const wlBox = $("org-wl-box"), wlSelect = $("org-wl-add");

  function orgSyms() {
    return typeof orgStarredSymbols === "function" ? orgStarredSymbols() : [];
  }

  function paintWatchlist() {
    const syms = orgSyms();
    const set = new Set(syms);
    if (!syms.length) {
      wlBox.innerHTML = `<p class="sec-sub">No shared symbols yet — add one above.</p>`;
    } else {
      const rows = syms.map((s) => {
        const c = contracts.find((x) => x.symbol === s);
        return `<div class="org-row" role="listitem">
          <div class="org-row-main">
            <span class="org-row-name">${esc(s)}</span>
            <span class="org-row-sub">${esc(c ? c.name : s)}</span>
          </div>
          <div class="org-row-ctrl"><button type="button" class="ms-btn" data-wl-remove="${esc(s)}">Remove</button></div>
        </div>`;
      }).join("");
      wlBox.innerHTML = `<div class="org-rows" role="list">${rows}</div>`;
    }
    const opts = contracts.filter((c) => !set.has(c.symbol))
      .map((c) => `<option value="${esc(c.symbol)}">${esc(c.symbol)} — ${esc(c.name)}</option>`).join("");
    wlSelect.innerHTML = `<option value="">Add a contract…</option>${opts}`;
  }

  wlSelect.addEventListener("change", () => {
    const sym = wlSelect.value;
    wlSelect.value = "";
    if (sym && typeof toggleOrgStar === "function") toggleOrgStar(sym); // gf:watchlist repaints
  }, { signal: sig });

  wlBox.addEventListener("click", (ev) => {
    const rm = ev.target.closest("[data-wl-remove]");
    if (rm && typeof toggleOrgStar === "function") toggleOrgStar(rm.dataset.wlRemove);
  }, { signal: sig });

  window.addEventListener("gf:watchlist", paintWatchlist, { signal: sig });
  paintWatchlist();

  /* ----- 5. Desk templates ----- */

  const desksBox = $("org-desks-box");

  function paintDesks(desks) {
    if (!desks.length) { desksBox.innerHTML = `<p class="sec-sub">No shared templates yet.</p>`; return; }
    const me = displayName();
    const rows = desks.map((d) => {
      const canDelete = isAdmin || (d.createdBy && me && d.createdBy === me);
      const wc = Number.isFinite(d.widgetCount) ? `${d.widgetCount} widget${d.widgetCount === 1 ? "" : "s"}` : "";
      const sub = [wc, d.createdBy ? `by ${esc(d.createdBy)}` : "", `updated ${esc(fmtWhen(d.updatedAt))}`]
        .filter(Boolean).join(" · ");
      return `<div class="org-row" role="listitem">
        <div class="org-row-main">
          <span class="org-row-name">${esc(d.name)}</span>
          <span class="org-row-sub">${sub}</span>
        </div>
        <div class="org-row-ctrl">
          <button type="button" class="ms-btn ms-btn-accent" data-desk-apply="${d.id}">Apply</button>
          ${canDelete ? `<button type="button" class="ms-btn" data-desk-del="${d.id}" data-name="${esc(d.name)}">Delete</button>` : ""}
        </div>
      </div>`;
    }).join("");
    desksBox.innerHTML = `<div class="org-rows" role="list">${rows}</div>
      <p class="af-err" id="org-desks-err" role="status"></p>`;
  }

  async function loadDesks() {
    desksBox.innerHTML = `<p class="sec-sub">Loading templates…</p>`;
    try {
      const data = await authedCall("/api/orgs/desks");
      if (sig.aborted) return;
      paintDesks(data.desks || []);
    } catch (e) {
      if (sig.aborted) return;
      handle401(e);
      desksBox.innerHTML = `<p class="af-err">Couldn't load templates — backend unreachable.</p>
        <button type="button" class="ms-btn" data-desks-retry>Retry</button>`;
    }
  }

  async function applyDesk(id, btn) {
    btn.disabled = true; btn.textContent = "Applying…";
    const errEl = $("org-desks-err"); if (errEl) errEl.textContent = "";
    try {
      const data = await authedCall(`/api/orgs/desks/${id}`);
      await authedCall("/api/prefs/myspace.desk", { method: "PUT", body: { value: data.desk } });
      if (sig.aborted) return;
      location.hash = "#/myspace"; // pullDesk adopts + sanitizes on render
    } catch (e) {
      if (sig.aborted) return;
      btn.disabled = false; btn.textContent = "Apply";
      handle401(e);
      if (errEl) errEl.textContent = failMsg(e);
    }
  }

  async function deleteDesk(id, btn) {
    btn.disabled = true;
    const errEl = $("org-desks-err"); if (errEl) errEl.textContent = "";
    try {
      await authedCall(`/api/orgs/desks/${id}`, { method: "DELETE" });
      if (sig.aborted) return;
      loadDesks();
    } catch (e) {
      if (sig.aborted) return;
      btn.disabled = false;
      handle401(e);
      if (errEl) errEl.textContent = failMsg(e);
    }
  }

  desksBox.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-desks-retry]")) return loadDesks();
    const apply = ev.target.closest("[data-desk-apply]");
    if (apply) return applyDesk(apply.dataset.deskApply, apply);
    const del = ev.target.closest("[data-desk-del]");
    if (del) return deleteDesk(del.dataset.deskDel, del);
  }, { signal: sig });

  /* ----- kick off async loads ----- */
  loadOverview();
  loadMembers();
  loadDesks();
}
