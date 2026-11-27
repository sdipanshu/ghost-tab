import { PRESETS } from "./policies.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const time = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u ?? ""; } };
const ask = (m) => chrome.runtime.sendMessage(m);
const ALL = "all";

const KINDS = {
  "session-start": ["Started", ""],
  "session-end": ["Ended", ""],
  "tab-ghosted": ["Tab added", ""],
  "tab-released": ["Tab released", ""],
  "opened-from": ["Tab opened", ""],
  "handoff-out": ["Handed off", "k-hand"],
  "handoff-in": ["Received", "k-hand"],
  "page": ["Visited", ""],
  "click": ["Clicked", ""],
  "typed": ["Typed", ""],
  "submit": ["Submitted", ""],
  "blocked-request": ["Blocked", "k-blocked"],
  "blocked-click": ["Blocked", "k-blocked"],
  "blocked-submit": ["Blocked", "k-blocked"],
  "history-erased": ["Erased", "k-erased"],
  "injection-warning": ["Warning", "k-warn"],
  "lockdown-on": ["Lockdown", "k-hand"],
  "lockdown-off": ["Unlocked", "k-hand"],
  "extension-activity": ["Extension", "k-blocked"],
};

const byScript = (e) => (e.input === "script" ? " · made by a script, not real input" : "");
function describe(e) {
  switch (e.type) {
    case "session-start": return `${e.agent ?? "Agent"} started a ghost session with "${e.preset}"`;
    case "session-end": return "Session ended; all its tabs released";
    case "tab-ghosted": return `Tab ${e.tabId} became a ghost (${e.why}${e.fromTab != null ? ` ${e.fromTab}` : ""})${e.url && e.url !== "about:blank" ? ": " + host(e.url) : ""}`;
    case "tab-released": return `Tab ${e.tabId} released (${e.why})`;
    case "opened-from": return `Tab ${e.tabId} was opened from tab ${e.fromTab}`;
    case "handoff-out": return `Tab ${e.tabId} handed over to ${e.to}`;
    case "handoff-in": return `Tab ${e.tabId} received from ${e.from}; what happens in it now is on this receipt`;
    case "page": return e.url;
    case "click": return `"${e.label}"${e.href ? " → " + e.href : ""}${byScript(e)}`;
    case "typed": return `${e.chars} characters into "${e.field}" (${e.kind})${e.sensitive ? ", a sensitive field" : ""}. The text itself isn't recorded.${byScript(e)}`;
    case "submit": return `A form (${e.method.toUpperCase()}) to ${host(e.action)}`;
    case "blocked-request": return `A request: ${e.why}`;
    case "blocked-click": return `Click on "${e.label}": ${e.why ?? "risky action not allowed"}${byScript(e)}`;
    case "blocked-submit": return `Form submission (${e.method.toUpperCase()}) to ${host(e.action)}: read-only session`;
    case "history-erased": return `${e.count} browser history ${e.count === 1 ? "entry" : "entries"}: ${e.url}`;
    case "injection-warning": return `Page text addressed to AI agents: "${e.snippet}"`;
    case "lockdown-on": return `Lockdown: ${e.count} other extensions switched off${e.skipped?.length ? ` (couldn't switch off ${e.skipped.join(", ")})` : ""}`;
    case "lockdown-off": return `Lockdown ended (${e.why}): ${e.restored} extensions back on`;
    case "extension-activity": return e.kind === "messaged-extension"
      ? `Another extension, ${e.name || e.by}, sent a command to ${e.targetName || e.target || "an extension"} through ${e.host}: how ClaudeBleed hijacked agents`
      : `Another extension, ${e.name || e.by}, clicked "${e.label}" with a script on ${e.host}`;
    default: return JSON.stringify(e);
  }
}

// Repeated blocked requests (e.g. dozens of tracking pings) collapse into one line.
function compact(events) {
  const out = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (last && e.type === "blocked-request" && last.type === "blocked-request" && last.why === e.why && last.sid === e.sid && e.t - last.tEnd < 60_000) {
      last.times++;
      last.tEnd = e.t;
      continue;
    }
    out.push({ ...e, times: 1, tEnd: e.t });
  }
  return out;
}

function tally(events) {
  const count = (types) => events.filter((e) => types.includes(e.type)).length;
  const sites = new Set(events.filter((e) => e.type === "page").map((e) => host(e.url)).filter(Boolean));
  return {
    pages: count(["page"]), sites: sites.size, clicks: count(["click"]), typed: count(["typed"]), submits: count(["submit"]),
    blocked: count(["blocked-request", "blocked-click", "blocked-submit"]),
    erased: events.filter((e) => e.type === "history-erased").reduce((a, e) => a + (e.count ?? 1), 0),
    warnings: count(["injection-warning"]),
    scripted: events.filter((e) => e.input === "script").length,
    handoffs: count(["handoff-out"]),
  };
}
const pl = (k, one, many = one + "s") => `${k} ${k === 1 ? one : many}`;
const sentence = (n) => `Visited ${pl(n.pages, "page")} on ${pl(n.sites, "site")}; ${pl(n.clicks, "click")}, ${pl(n.submits, "submission")}; ${pl(n.blocked, "action")} blocked; ${pl(n.erased, "history entry", "history entries")} erased; ${pl(n.warnings, "injection warning")}${n.scripted ? `; ${pl(n.scripted, "action")} made by scripts` : ""}${n.handoffs ? `; ${pl(n.handoffs, "handoff")}` : ""}.`;
const statRow = (n) => el("div", { className: "stats" }, ...[[n.pages, "pages"], [n.clicks, "clicks"], [n.typed, "fields typed"], [n.blocked, "blocked"], [n.erased, "history erased"], [n.warnings, "warnings"], [n.scripted, "by scripts"]]
  .map(([v, l]) => el("div", { className: "stat" + (l === "by scripts" && v ? " hot" : "") }, el("b", { textContent: v }), el("span", { textContent: l }))));

const agentOf = (s) => s?.agent ?? { name: "Agent", color: "#888" };
const dot = (s) => el("i", { className: "dot", style: `background:${agentOf(s).color}` });
const chip = (s) => el("span", { className: "chip", style: `--c:${agentOf(s).color}` }, agentOf(s).name);

let selected = location.hash.slice(1) || null;

async function render() {
  const { sessions = {} } = await chrome.storage.local.get("sessions");
  const list = Object.values(sessions).sort((a, b) => b.started - a.started);
  if (!list.length) {
    $("list").replaceChildren();
    $("main").replaceChildren(el("p", { className: "mut empty", textContent: "No ghost sessions yet. Open the Ghost Tab popup to start one." }));
    return;
  }
  if (!selected || (selected !== ALL && !sessions[selected])) selected = list.length > 1 ? ALL : list[0].id;

  const pick = (id) => { selected = id; history.replaceState(null, "", "#" + id); render(); };
  $("list").replaceChildren(
    ...(list.length > 1 ? [Object.assign(el("button", { className: selected === ALL ? "on" : "" }, "All agents", el("small", { textContent: `${list.length} sessions, one timeline` })), { onclick: () => pick(ALL) })] : []),
    ...list.map((s) => Object.assign(
      el("button", { className: s.id === selected ? "on" : "" }, dot(s), agentOf(s).name,
        el("small", { textContent: `${PRESETS[s.policy.preset]?.name ?? "Custom"} · ${new Date(s.started).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}${s.ended ? "" : " · active"}` })),
      { onclick: () => pick(s.id) })));

  if (selected === ALL) return renderAll(list);

  const s = sessions[selected];
  const events = (await chrome.storage.local.get({ ["log:" + selected]: [] }))["log:" + selected].sort((a, b) => a.t - b.t || a.seq - b.seq);
  const n = tally(events);
  const verifyOut = el("span", { className: "small", id: "verifyOut" });
  $("main").replaceChildren(
    el("div", { className: "row", style: "justify-content: space-between; align-items: center;" },
      el("h1", {}, dot(s), agentOf(s).name),
      el("div", { className: "row" },
        Object.assign(el("button", { textContent: "Verify receipt" }), { onclick: () => verifyInto(s.id, verifyOut) }),
        ...(s.ended
          ? [Object.assign(el("button", { className: "danger", textContent: "Delete receipt" }), { onclick: async (ev) => {
              // Two clicks, so a receipt isn't lost by accident.
              if (!ev.target.dataset.sure) { ev.target.dataset.sure = "1"; ev.target.textContent = "Click again to delete"; return; }
              await ask({ type: "delete-session", sessionId: s.id });
              selected = null; history.replaceState(null, "", location.pathname); render();
            } })]
          : [Object.assign(el("button", { className: "danger", textContent: "End session" }), { onclick: async () => { await ask({ type: "end-session", sessionId: s.id }); render(); } })]),
        Object.assign(el("button", { textContent: "Export JSON" }), { onclick: () => exportJson({ session: s }, events, s.id) }))),
    el("p", { className: "mut small", textContent: `${PRESETS[s.policy.preset]?.name ?? "Custom"} · ${new Date(s.started).toLocaleString()}${s.ended ? " – " + new Date(s.ended).toLocaleTimeString() : " · still active"}${s.policy.sites?.length ? " · only " + s.policy.sites.join(", ") : ""}` }),
    verifyOut,
    el("p", { className: "summary", textContent: sentence(n) }),
    statRow(n),
    timeline(events.map((e) => ({ ...e, sid: s.id })), sessions, false),
  );
}

async function renderAll(list) {
  const sessions = Object.fromEntries(list.map((s) => [s.id, s]));
  const logs = await chrome.storage.local.get(list.map((s) => "log:" + s.id));
  const events = list.flatMap((s) => (logs["log:" + s.id] ?? []).map((e) => ({ ...e, sid: s.id }))).sort((a, b) => a.t - b.t);
  // Pages more than one agent touched: where their work overlapped.
  const touched = {};
  for (const e of events) if (e.type === "page" && /^https?:/.test(e.url)) (touched[host(e.url)] ??= new Set()).add(e.sid);
  const shared = Object.entries(touched).filter(([, ids]) => ids.size > 1);
  $("main").replaceChildren(
    el("h1", { textContent: "All agents" }),
    el("p", { className: "mut small", textContent: "Every agent's actions on one timeline. Who did what comes from which ghost session the tab belonged to at that moment, which the browser knows, never from what a page or message claims." }),
    el("div", { className: "agents" }, ...list.map((s) => {
      const n = tally((logs["log:" + s.id] ?? []));
      return Object.assign(el("button", { className: "agent" }, chip(s), el("span", { className: "small", textContent: sentence(n) })), { onclick: () => { selected = s.id; history.replaceState(null, "", "#" + s.id); render(); } });
    })),
    ...(shared.length ? [el("p", { className: "small" }, el("b", { textContent: "Shared sites: " }), shared.map(([h, ids]) => `${h} (${[...ids].map((i) => agentOf(sessions[i]).name).join(", ")})`).join(" · "))] : []),
    el("div", { className: "row", style: "margin-top: 10px;" },
      Object.assign(el("button", { textContent: "Verify all receipts" }), { onclick: async (ev) => { const out = ev.target.nextSibling; out.textContent = "Checking…"; const r = await Promise.all(list.map((s) => ask({ type: "verify", sessionId: s.id }))); const bad = r.map((x, i) => [x, list[i]]).filter(([x]) => !x.ok); out.className = "small " + (bad.length ? "bad" : "good"); out.textContent = bad.length ? `✗ Altered: ${bad.map(([x, s]) => `${agentOf(s).name} (from entry ${x.brokenAt + 1})`).join(", ")}` : `✓ All ${r.length} receipts intact (${r.reduce((a, x) => a + x.count, 0)} entries).`; } }),
      el("span", { className: "small" }),
      Object.assign(el("button", { textContent: "Export all (JSON)" }), { onclick: () => exportJson({ sessions: list }, events, "all") })),
    timeline(events, sessions, true),
  );
}

function timeline(events, sessions, withAgent) {
  if (!events.length) return el("p", { className: "mut empty", textContent: "Nothing recorded yet." });
  return el("table", {}, el("tbody", {}, ...compact(events).map((e) => {
    const [kind, cls] = KINDS[e.type] ?? [e.type, ""];
    return el("tr", { className: e.input === "script" ? "scripted" : "" },
      el("td", { className: "t", textContent: time(e.t) }),
      ...(withAgent ? [el("td", { className: "a" }, chip(sessions[e.sid]))] : []),
      el("td", { className: "k " + cls, textContent: kind }),
      el("td", { className: "d", textContent: describe(e) + (e.times > 1 ? ` (×${e.times})` : "") }));
  })));
}

async function verifyInto(sessionId, out) {
  out.textContent = "Checking…";
  const r = await ask({ type: "verify", sessionId });
  out.className = "small " + (r.ok ? "good" : "bad");
  out.textContent = r.ok
    ? `✓ Intact: all ${r.count} entries are unchanged and in order. Fingerprint ${r.head.slice(0, 16)}… (note it down to check an exported copy later).`
    : `✗ This receipt was altered: entry ${r.brokenAt + 1} of ${r.count} doesn't match the chain.`;
}

function exportJson(head, events, name) {
  const doc = {
    ...head,
    format: "Ghost Tab receipt v2. Each event's hash = SHA-256 of the event without `hash`, as JSON with keys sorted; `prev` is the previous event's hash (the first is \"genesis:<sessionId>\").",
    events,
  };
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `ghost-tab-receipt-${name}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---- Other extensions that could act on the pages your agents use (the ClaudeBleed risk) ----
async function checkExtensions() {
  const out = $("extOut");
  let r = await ask({ type: "extension-risk" });
  if (r.needPermission) {
    const granted = await chrome.permissions.request({ permissions: ["management"] }).catch(() => false);
    if (!granted) { out.textContent = "Ghost Tab needs permission to see your installed extensions to run this check."; return; }
    r = await ask({ type: "extension-risk" });
  }
  if (!r.extensions.length) { out.replaceChildren(el("p", { className: "good small", textContent: "✓ No other extensions are installed." })); return; }
  const locked = !!r.lockdown;
  const LEVEL = { high: "High risk", medium: "Medium", low: "Low" };
  const n = (l) => r.extensions.filter((x) => x.level === l).length;
  out.replaceChildren(
    el("p", { className: "small", textContent: `${r.extensions.length} other extensions: ${n("high")} high risk, ${n("medium")} medium, ${n("low")} low.` }),
    el("p", { className: "small mut", textContent: locked ? `Lockdown on since ${time(r.lockdown.at)}: ${r.lockdown.ids.length} extensions switched off until the last agent session ends.` : "Tick the ones agents need (e.g. the agent itself); lockdown switches the rest off while agents work." }),
    el("ul", { className: "exts" }, ...r.extensions.map((x) => el("li", { className: "lvl-" + x.level },
      el("label", {},
        Object.assign(el("input", { type: "checkbox", value: x.id, checked: x.agentLike && x.level !== "high", disabled: locked || !x.mayDisable })),
        el("b", { textContent: x.name }), " ",
        el("span", { className: "lvl", textContent: LEVEL[x.level] })),
      el("ul", { className: "why" }, ...x.reasons.map((w) => el("li", { className: "w-" + w.level, textContent: w.text }))),
      ...((!x.mayDisable || x.offByUs) ? [el("div", { className: "small mut", textContent: !x.mayDisable ? "Installed by your organisation: can't be switched off" : "Off (lockdown)" })] : []),
    ))),
    locked
      ? Object.assign(el("button", { textContent: "Turn them back on" }), { onclick: async () => { await ask({ type: "lockdown-off" }); checkExtensions(); } })
      : Object.assign(el("button", { className: "primary", textContent: "Lockdown: switch off the unticked ones" }), { onclick: async () => {
          const keepIds = [...out.querySelectorAll("input:checked")].map((i) => i.value);
          const res = await ask({ type: "lockdown-on", keepIds });
          await checkExtensions();
          if (res.skipped?.length) out.append(el("p", { className: "small bad", textContent: `Couldn't switch off: ${res.skipped.join(", ")}` }));
        } }),
    el("p", { className: "small mut", textContent: "Why: Chrome doesn't let one extension see or block another's page scripts, so the only sure way to stop a ClaudeBleed-style attack is for the other extension not to be running." }),
  );
}
$("extCheck").onclick = checkExtensions;
if (new URLSearchParams(location.search).has("check")) checkExtensions(); // from the popup's warning

ask({ type: "flush" }).finally(render);
addEventListener("hashchange", () => { selected = location.hash.slice(1) || null; render(); });
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && (c.sessions || selected === ALL || c["log:" + selected])) render();
});
setInterval(() => ask({ type: "flush" }), 15_000);
