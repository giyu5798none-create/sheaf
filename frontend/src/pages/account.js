// Account page — profile, security, sessions, plan, danger zone. Live-backend
// management UI with an honest offline degradation: in demo/file:// mode every
// mutating control is disabled, the page fires zero fetches, and a top notice
// says so (the auth.js helpers also throw as a backstop).
//
// Error contract mirrored from the backend: 403 = wrong password re-entry
// (inline on the password field), 401 = dead session (logout + bounce),
// no-status = network failure ("Backend unreachable").

import { esc } from "../format.js";
import { pageSignal } from "../router.js";
import { currentUser, authMode, tier, baseTier, org, displayName, updateProfile, changePassword, listSessions, revokeSession, revokeOtherSessions, deleteAccount, logout, downgrade, trialActive, trialUsed, trialDaysLeft, trialEndsAt, subscription, subscribed, billingPortal } from "../auth.js";

const PLAN_LABEL = { free: "Free", desk: "Desk", enterprise: "Enterprise" };

const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString() : "—");

// Tiny best-effort UA parser. Order-sensitive: Edg before Chrome (Edge UA
// contains "Chrome"), Chrome before Safari (Chrome UA contains "Safari"),
// iPhone/Android before Mac OS X/Linux (their UAs contain those too).
function deviceLabel(ua) {
  if (!ua) return "Unknown device";
  const browser =
    /Firefox\//.test(ua) ? "Firefox" :
    /Edg\//.test(ua) ? "Edge" :
    /Chrome\//.test(ua) ? "Chrome" :
    /Safari\//.test(ua) ? "Safari" : "Browser";
  const os =
    /iPhone/.test(ua) ? "iPhone" :
    /Android/.test(ua) ? "Android" :
    /Mac OS X/.test(ua) ? "macOS" :
    /Windows/.test(ua) ? "Windows" :
    /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} · ${os}` : browser;
}

function fmtTrialEnd() {
  const t = trialEndsAt();
  return t ? new Date(t).toLocaleDateString(undefined, { month: "long", day: "numeric" }) : "";
}

export function render(el) {
  const sig = pageSignal();
  const u = currentUser();
  if (!u) return; // router guard bounces logged-out visitors before this runs
  const demo = authMode() !== "live";
  const dis = demo ? " disabled" : "";
  const bt = baseTier(); // individual plan — drives the plan chip
  const sub = subscription();       // display only — access is decided server-side
  const paid = subscribed();        // a live paid plan, as opposed to a trial or an org seat
  const subEnds = sub?.currentPeriodEnd
    ? new Date(sub.currentPeriodEnd).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })
    : "";
  const et = esc(tier());     // effective plan — desk membership can lift this to pro
  const o = org();

  el.innerHTML = `
    <header class="term-head">
      <div><h1>Account</h1>
        <span class="microlabel">${esc(u.email)} · ${et.toUpperCase()}${demo ? " · OFFLINE DEMO" : ""}</span></div>
    </header>
    ${demo ? `<p class="acct-demo-note microlabel" role="status">OFFLINE DEMO — account editing needs the live backend</p>` : ""}
    <div class="acct-page">

      <section class="acct-sec" aria-labelledby="ac-h-profile">
        <h2 id="ac-h-profile">Profile</h2>
        <p class="sec-sub">How you appear on this terminal.</p>
        <dl class="af-row"><dt>Email</dt><dd>${esc(u.email)}</dd></dl>
        <form id="ac-profile-form" novalidate>
          <div class="af-field">
            <label class="microlabel" for="ac-name">Display name</label>
            <input class="af-input" id="ac-name" name="name" maxlength="60" autocomplete="name"
              value="${esc(displayName() ?? "")}" aria-describedby="ac-name-hint ac-name-err"${dis}>
            <p class="microlabel" id="ac-name-hint">Shown on your desk and account menu — 60 characters max</p>
            <p class="af-err" id="ac-name-err"></p>
          </div>
          <button type="submit" class="ms-btn ms-btn-accent" id="ac-name-save"${dis}>Save</button>
          <p class="af-ok" role="status" id="ac-profile-ok"></p>
        </form>
      </section>

      <section class="acct-sec" aria-labelledby="ac-h-security">
        <h2 id="ac-h-security">Security</h2>
        <p class="sec-sub">Changing your password signs out your other sessions.</p>
        <form id="ac-pw-form" novalidate>
          <div class="af-field">
            <label class="microlabel" for="ac-pw-cur">Current password</label>
            <input class="af-input" id="ac-pw-cur" name="cur" type="password"
              autocomplete="current-password" aria-describedby="ac-pw-cur-err"${dis}>
            <p class="af-err" id="ac-pw-cur-err"></p>
          </div>
          <div class="af-field">
            <label class="microlabel" for="ac-pw-new">New password</label>
            <input class="af-input" id="ac-pw-new" name="next" type="password" minlength="8"
              autocomplete="new-password" aria-describedby="ac-pw-new-err"${dis}>
            <p class="af-err" id="ac-pw-new-err"></p>
          </div>
          <div class="af-field">
            <label class="microlabel" for="ac-pw-conf">Confirm new password</label>
            <input class="af-input" id="ac-pw-conf" name="conf" type="password"
              autocomplete="new-password" aria-describedby="ac-pw-conf-err"${dis}>
            <p class="af-err" id="ac-pw-conf-err"></p>
          </div>
          <button type="submit" class="ms-btn ms-btn-accent" id="ac-pw-save"${dis}>Change password</button>
          <p class="af-ok" role="status" id="ac-pw-ok"></p>
        </form>
      </section>

      <section class="acct-sec" aria-labelledby="ac-h-sessions">
        <h2 id="ac-h-sessions">Sessions</h2>
        <p class="sec-sub">Devices signed in to this account.</p>
        <div id="ac-sess-box"></div>
        <p class="af-err" id="ac-sess-err" role="status"></p>
        <button type="button" class="ms-btn" id="ac-sess-others" disabled>Sign out other sessions</button>
      </section>

      <section class="acct-sec" aria-labelledby="ac-h-plan">
        <h2 id="ac-h-plan">Plan</h2>
        <div class="plan-row">
          <span class="acct-tier ${et}">${paid ? "PRO" : trialActive() ? "PRO · TRIAL" : et.toUpperCase()}</span>
          <span class="sec-sub plan-copy">${paid
            ? "Pro active — paid subscription"
            : trialActive()
            ? `Pro trial — ${esc(trialDaysLeft())}d left · ends ${esc(fmtTrialEnd())}`
            : et === "pro" && bt === "pro"
              ? "Pro active"
              : "Free terminal — markets, news, and field weather. Pro adds your own desk on a split-second tape."}</span>
        </div>
        ${o && et === "pro" && bt === "free" && !paid ? `<p class="plan-org-note">Pro included with ${esc(o.name)} (Desk)</p>` : ""}
        ${paid ? `<p class="plan-org-note">Paid plan${sub?.status === "canceled" ? " — ends" : " — renews"}${subEnds ? ` ${esc(subEnds)}` : ""}${sub?.status === "past_due" ? " · last payment failed, update your card" : ""}. Billed through Stripe.</p>` : ""}
        ${trialUsed() && !paid ? `<p class="plan-org-note">The one free 14-day trial has been used${trialEndsAt() ? ` (ran until ${esc(fmtTrialEnd())})` : ""} — <a href="#/upgrade">see plans</a> to subscribe.</p>` : ""}
        <div class="plan-actions">
          ${et === "free" ? `<a class="ms-btn ms-btn-accent" href="#/upgrade">Upgrade to Pro</a>` : ""}
          ${paid ? `<button type="button" class="ms-btn" id="ac-manage-billing">Manage billing</button>` : ""}
          ${et === "pro" && bt === "pro" && !paid ? `<button type="button" class="ms-btn" id="ac-cancel-trial">${trialActive() ? "Cancel Pro trial" : "Cancel Pro"}</button>` : ""}
          <a class="ms-btn" href="#/upgrade">View pricing</a>
        </div>
        <p class="af-err" id="ac-bill-err" role="alert"></p>
      </section>

      <section class="acct-sec" aria-labelledby="ac-h-org">
        <h2 id="ac-h-org">Organization</h2>
        ${demo
          ? `<p class="sec-sub" role="status">Organizations need the live backend — unavailable in the offline demo.</p>`
          : o
            ? `<p class="sec-sub">Your team workspace — shared watchlist, desk templates, roles, and invites.</p>
               <div class="plan-row">
                 <span class="org-name">${esc(o.name)}</span>
                 <span class="org-role-chip">${esc(String(o.role).toUpperCase())}</span>
               </div>
               <p class="sec-sub">${esc(PLAN_LABEL[o.plan] ?? o.plan)} plan · up to ${esc(o.seatLimit)} seats · display pricing — billing isn't wired up.</p>
               <div class="plan-actions"><a class="ms-btn" href="#/org">Open organization console</a></div>`
            : `<p class="sec-sub">You're not part of an organization yet — create one for your desk, or join with an invite code.</p>
               <div class="plan-actions"><a class="ms-btn ms-btn-accent" href="#/org">Organization console</a></div>`}
      </section>

      <section class="acct-sec" aria-labelledby="ac-h-privacy">
        <h2 id="ac-h-privacy">Privacy</h2>
        <p class="sec-sub">We log feature-usage events tied to your account to improve Sheaf —
          which pages and features get used. No third parties, no IP addresses, no browser
          fingerprints. Events are kept 90 days, and deleting your account unlinks them.</p>
      </section>

      <section class="acct-sec danger-sec" aria-labelledby="ac-h-danger">
        <h2 id="ac-h-danger">Danger zone</h2>
        <p class="sec-sub">Permanently deletes your account and all sessions. This cannot be undone.</p>
        ${!demo && o && o.role === "owner" ? `<p class="sec-sub">You own ${esc(o.name)}. If other members remain, transfer ownership in the <a href="#/org">Organization console</a> first — otherwise deleting your account also deletes the organization.</p>` : ""}
        <form id="ac-del-form" novalidate>
          <div class="af-field">
            <label class="microlabel" for="ac-del-pw">Confirm with your password</label>
            <input class="af-input" id="ac-del-pw" name="pw" type="password"
              autocomplete="current-password" aria-describedby="ac-del-err"${dis}>
            <p class="af-err" id="ac-del-err"></p>
          </div>
          <button type="submit" class="ms-btn btn-danger" id="ac-del-btn" disabled>Delete account</button>
        </form>
      </section>

    </div>`;

  const $ = (id) => el.querySelector(`#${id}`);

  /* ---------- shared form helpers ---------- */

  function setErr(input, errEl, msg) {
    if (msg) { input.setAttribute("aria-invalid", "true"); errEl.textContent = msg; }
    else { input.removeAttribute("aria-invalid"); errEl.textContent = ""; }
  }

  function flash(okEl, msg) {
    okEl.textContent = msg;
    const timer = setTimeout(() => { okEl.textContent = ""; }, 4000);
    sig.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  // Backend-error mapping shared by every submit path. 403 lands on the given
  // password field; 401 means the session died under us.
  function backendFail(e, pwInput, pwErrEl) {
    if (e.status === 403) { setErr(pwInput, pwErrEl, e.message || "Password is incorrect"); return; }
    if (e.status === 401) {
      setErr(pwInput, pwErrEl, "Session expired — sign in again");
      logout(); // gf:auth → guard → landing
      return;
    }
    setErr(pwInput, pwErrEl, e.status ? (e.message || `Error ${e.status}`) : "Backend unreachable — try again.");
  }

  /* ---------- Plan: cancel an individual Pro trial ---------- */

  $("ac-cancel-trial")?.addEventListener("click", async () => {
    try { await downgrade(); } catch { /* gf:auth repaints the plan on success; a failure leaves the tier as-is */ }
  }, { signal: sig });

  // Cancellation and card changes happen in Stripe's own portal — a full-page
  // redirect, never a local cancel UI (F4). Stripe returns the customer here.
  $("ac-manage-billing")?.addEventListener("click", async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    b.textContent = "Opening…";
    try {
      location.href = await billingPortal();
    } catch (e) {
      b.disabled = false;
      b.textContent = "Manage billing";
      const err = $("ac-bill-err");
      if (err) err.textContent = e.message || "Couldn't open the billing portal. Please try again.";
    }
  }, { signal: sig });

  /* ---------- 1. Profile ---------- */

  const nameIn = $("ac-name"), nameErr = $("ac-name-err"), nameSave = $("ac-name-save");

  nameIn.addEventListener("blur", () => {
    setErr(nameIn, nameErr, nameIn.value.trim().length > 60 ? "60 characters max" : "");
  }, { signal: sig });

  $("ac-profile-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (demo) return;
    const v = nameIn.value.trim();
    if (v.length > 60) return setErr(nameIn, nameErr, "60 characters max");
    setErr(nameIn, nameErr, "");
    nameSave.disabled = true;
    nameSave.textContent = "Saving…";
    try {
      await updateProfile(v); // gf:auth already repaints the topbar chip
      if (sig.aborted) return;
      flash($("ac-profile-ok"), "Saved");
    } catch (e) {
      if (sig.aborted) return;
      backendFail(e, nameIn, nameErr);
    }
    nameSave.disabled = false;
    nameSave.textContent = "Save";
  }, { signal: sig });

  /* ---------- 2. Security ---------- */

  const pwCur = $("ac-pw-cur"), pwCurErr = $("ac-pw-cur-err");
  const pwNew = $("ac-pw-new"), pwNewErr = $("ac-pw-new-err");
  const pwConf = $("ac-pw-conf"), pwConfErr = $("ac-pw-conf-err");
  const pwSave = $("ac-pw-save");

  const newTooShort = () => pwNew.value.length > 0 && pwNew.value.length < 8;
  const confMismatch = () => pwConf.value.length > 0 && pwConf.value !== pwNew.value;

  pwNew.addEventListener("blur", () => {
    setErr(pwNew, pwNewErr, newTooShort() ? "Password must be at least 8 characters." : "");
  }, { signal: sig });
  pwConf.addEventListener("blur", () => {
    setErr(pwConf, pwConfErr, confMismatch() ? "Passwords don't match" : "");
  }, { signal: sig });

  $("ac-pw-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (demo) return;
    let bad = false;
    if (!pwCur.value) { setErr(pwCur, pwCurErr, "Enter your current password"); bad = true; }
    else setErr(pwCur, pwCurErr, "");
    if (pwNew.value.length < 8) { setErr(pwNew, pwNewErr, "Password must be at least 8 characters."); bad = true; }
    else setErr(pwNew, pwNewErr, "");
    if (pwConf.value !== pwNew.value) { setErr(pwConf, pwConfErr, "Passwords don't match"); bad = true; }
    else setErr(pwConf, pwConfErr, "");
    if (bad) return;
    pwSave.disabled = true;
    pwSave.textContent = "Saving…";
    try {
      const r = await changePassword(pwCur.value, pwNew.value);
      if (sig.aborted) return;
      pwCur.value = pwNew.value = pwConf.value = "";
      flash($("ac-pw-ok"), `Password updated — ${r.revokedOthers} other session(s) signed out.`);
      loadSessions(); // counts changed server-side; never patch the list locally
    } catch (e) {
      if (sig.aborted) return;
      backendFail(e, pwCur, pwCurErr);
    }
    pwSave.disabled = false;
    pwSave.textContent = "Change password";
  }, { signal: sig });

  /* ---------- 3. Sessions ---------- */

  const sessBox = $("ac-sess-box"), sessErr = $("ac-sess-err"), sessOthers = $("ac-sess-others");

  function paintSessions(sessions) {
    sessBox.innerHTML = `
      <div class="sess-list" role="list">
        ${sessions.map((s) => `
          <div class="sess-row" role="listitem">
            <div class="sess-meta">
              <div class="sess-dev">${esc(deviceLabel(s.userAgent))}${s.current ? ` <span class="sess-cur">THIS DEVICE</span>` : ""}</div>
              <div class="sess-times">Signed in ${esc(fmtWhen(s.createdAt))} · Last active ${esc(fmtWhen(s.lastSeen))}</div>
            </div>
            ${s.current ? "" : `<button type="button" class="ms-btn" data-sid="${esc(s.sid)}">Revoke</button>`}
          </div>`).join("")}
      </div>`;
    sessOthers.disabled = sessions.length <= 1;
  }

  async function loadSessions() {
    if (demo) return; // zero fetches offline
    sessBox.innerHTML = `<p class="sec-sub">Loading sessions…</p>`;
    sessErr.textContent = "";
    sessOthers.disabled = true;
    try {
      const data = await listSessions();
      if (sig.aborted) return;
      paintSessions(data.sessions);
    } catch (e) {
      if (sig.aborted) return;
      sessBox.innerHTML = `
        <p class="af-err">${e.status === 401 ? "Session expired — sign in again" : "Couldn't load sessions — backend unreachable."}</p>
        <button type="button" class="ms-btn" data-retry>Retry</button>`;
      if (e.status === 401) logout();
    }
  }

  el.querySelector('[aria-labelledby="ac-h-sessions"]').addEventListener("click", async (ev) => {
    const retry = ev.target.closest("[data-retry]");
    if (retry) return loadSessions();
    const btn = ev.target.closest("[data-sid]");
    if (!btn || demo) return;
    btn.disabled = true;
    sessErr.textContent = "";
    try {
      await revokeSession(btn.dataset.sid);
      if (sig.aborted) return;
      loadSessions(); // re-fetch rather than patching locally
    } catch (e) {
      if (sig.aborted) return;
      btn.disabled = false;
      sessErr.textContent = e.status === 404 ? "Session already gone — refreshing."
        : e.status ? (e.message || `Error ${e.status}`) : "Backend unreachable — try again.";
      if (e.status === 404) loadSessions();
    }
  }, { signal: sig });

  sessOthers.addEventListener("click", async () => {
    if (demo) return;
    sessOthers.disabled = true;
    sessErr.textContent = "";
    try {
      await revokeOtherSessions();
      if (sig.aborted) return;
      loadSessions();
    } catch (e) {
      if (sig.aborted) return;
      sessOthers.disabled = false;
      sessErr.textContent = e.status ? (e.message || `Error ${e.status}`) : "Backend unreachable — try again.";
    }
  }, { signal: sig });

  if (demo) {
    sessBox.innerHTML = `<p class="sec-sub">Sessions unavailable in offline demo.</p>`;
    sessOthers.disabled = true;
  } else {
    loadSessions();
  }

  /* ---------- 5. Danger zone ---------- */

  const delPw = $("ac-del-pw"), delErr = $("ac-del-err"), delBtn = $("ac-del-btn");
  let armTimer = 0;

  function disarm() {
    clearTimeout(armTimer);
    armTimer = 0;
    delBtn.classList.remove("armed");
    delBtn.textContent = "Delete account";
  }
  sig.addEventListener("abort", () => clearTimeout(armTimer), { once: true });

  delPw.addEventListener("input", () => {
    delBtn.disabled = demo || !delPw.value;
    if (!delPw.value) disarm();
  }, { signal: sig });

  $("ac-del-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (demo || !delPw.value) return;
    if (!delBtn.classList.contains("armed")) {
      // Two-step arm: first click arms, auto-disarms after 6 s.
      delBtn.classList.add("armed");
      delBtn.textContent = "Click again to permanently delete";
      armTimer = setTimeout(disarm, 6000);
      return;
    }
    clearTimeout(armTimer);
    delBtn.disabled = true;
    delBtn.textContent = "Deleting…";
    setErr(delPw, delErr, "");
    try {
      await deleteAccount(delPw.value);
      // Success needs no navigation — state cleared → gf:auth → guard lands on #/home.
    } catch (e) {
      if (sig.aborted) return;
      disarm();
      delBtn.disabled = false;
      if (e.status === 403) setErr(delPw, delErr, "Password is incorrect");
      else backendFail(e, delPw, delErr);
    }
  }, { signal: sig });
}
