// Generic message toast — reuses the alert trigger-toast stack (#toasts) and
// the .toast CSS so transient notices (watchlist caps, failed writes) match
// the house pattern: bottom-right, role="status", click-dismiss + 6s timeout,
// timers never animationend (reduced motion). Zero imports on purpose — any
// module can use it without risking an import cycle.
// Named single-line imports/exports only — the share bundler requires it.

const TOAST_MAX = 4;

export function notice(msg) {
  const stack = document.getElementById("toasts");
  if (!stack) return;
  while (stack.children.length >= TOAST_MAX) stack.firstElementChild.remove();
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  const body = document.createElement("div");
  body.textContent = msg; // plain text — callers pass copy, not markup
  el.appendChild(body);
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    el.classList.add("out");
    setTimeout(() => el.remove(), 200);
  };
  el.addEventListener("click", dismiss);
  setTimeout(dismiss, 6000);
  stack.appendChild(el);
}
