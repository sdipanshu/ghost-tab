// Runs in the page's own world on AI-agent sites (claude.ai, chatgpt.com, gemini) and in ghost
// tabs. It watches for other extensions acting through the page, the way ClaudeBleed did:
//   - page-world messages to an extension (how a co-installed extension hijacked Claude in Chrome)
//   - clicks made by a script (how it faked approvals)
// The call stack shows which extension's file made the call. Only the extension's id, the kind of
// action and a button label are reported, never message contents. Best effort: an attacker whose
// script runs before this one, or who hides its code in the page itself, can avoid it.
(() => {
  if (window.__ghostTabWatch) return;
  Object.defineProperty(window, "__ghostTabWatch", { value: true });

  const EXT = /chrome-extension:\/\/([a-p]{32})\//g;
  const own = [...(new Error().stack ?? "").matchAll(EXT)][0]?.[1] ?? "";
  // The first extension file on the call stack that isn't Ghost Tab: the extension that acted.
  const actor = () => [...(new Error().stack ?? "").matchAll(EXT)].map((m) => m[1]).find((id) => id !== own) ?? null;

  let reports = 0;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const report = (kind, details) => {
    if (++reports > 40) return; // enough to know; don't flood
    dispatch.call(document, new CustomEvent("ghosttab:watch", { detail: JSON.stringify({ kind, ...details }) }));
  };
  const labelOf = (el) => String(el?.getAttribute?.("aria-label") || el?.innerText || el?.value || "").replace(/\s+/g, " ").trim().slice(0, 60);

  // 1. Messages from the page to an extension (only possible when an extension lets this site
  //    talk to it, as Claude in Chrome does for claude.ai).
  const rt = window.chrome?.runtime;
  for (const name of ["sendMessage", "connect"]) {
    const orig = rt?.[name];
    if (typeof orig !== "function") continue;
    try {
      rt[name] = function (...args) {
        const by = actor();
        if (by) report("messaged-extension", { by, target: typeof args[0] === "string" ? args[0] : "", via: name,
          keys: args[1] && typeof args[1] === "object" ? Object.keys(args[1]).slice(0, 8) : [] });
        return orig.apply(this, args);
      };
    } catch {}
  }

  // 2. Clicks made by a script.
  const click = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function (...a) {
    const by = actor();
    if (by) report("scripted-click", { by, label: labelOf(this) });
    return click.apply(this, a);
  };
  EventTarget.prototype.dispatchEvent = function (ev) {
    if (ev && (ev.type === "click" || ev.type === "submit")) {
      const by = actor();
      if (by) report("scripted-click", { by, label: labelOf(this) });
    }
    return dispatch.call(this, ev);
  };
})();
