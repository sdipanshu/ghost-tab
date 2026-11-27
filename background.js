import { PRESETS, TRACE_PROFILES, READ_ONLY_POST_ALLOW, RISKY_WORDS, INJECTION_PATTERNS, AGENT_SITES } from "./policies.js";

// ---------------------------------------------------------------------------------------------
// State
//   chrome.storage.session  ghostTabs  { [tabId]: sessionId }     (tab ids only live this run)
//                           ghostGroups { [groupId]: sessionId }
//                           ruleMeta   { [ruleId]: { sessionId, why } }
//   chrome.storage.local    sessions   { [sessionId]: { id, preset, policy, started, ended? } }
//                           log:<sessionId>  [ { t, tabId, type, ...details } ]
// ---------------------------------------------------------------------------------------------

const S = chrome.storage.session;
const L = chrome.storage.local;
const get = async (area, key, fallback) => (await area.get({ [key]: fallback }))[key];

// Serialise writes so concurrent events can't overwrite each other.
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.catch(() => {}).then(fn));

// ---------------------------------------------------------------------------------------------
// The receipt is tamper-evident: every event carries the hash of the one before it, so editing,
// deleting or reordering any step afterwards breaks the chain (see verify()).
// ---------------------------------------------------------------------------------------------
const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",")}}`
  : JSON.stringify(v ?? null);
async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Only call inside serial(): appends one event to a session's chain.
async function appendEvent(sessionId, ev) {
  const key = "log:" + sessionId;
  const events = await get(L, key, []);
  const prev = events.length ? events[events.length - 1].hash : "genesis:" + sessionId;
  const e = JSON.parse(JSON.stringify({ seq: events.length, ...ev, prev })); // drop undefined, as storage does
  e.hash = await sha256(canon(e));
  events.push(e);
  await L.set({ [key]: events });
}
async function log(sessionId, tabId, type, details = {}) {
  if (!sessionId) return;
  return serial(() => appendEvent(sessionId, { t: Date.now(), tabId, type, ...details }));
}
async function verify(sessionId) {
  const events = await get(L, "log:" + sessionId, []);
  let prev = "genesis:" + sessionId;
  for (let i = 0; i < events.length; i++) {
    const { hash, ...rest } = events[i];
    if (rest.prev !== prev || rest.seq !== i || (await sha256(canon(rest))) !== hash) return { ok: false, count: events.length, brokenAt: i };
    prev = hash;
  }
  return { ok: true, count: events.length, head: prev };
}

async function sessionOf(tabId) {
  return (await get(S, "ghostTabs", {}))[tabId] ?? null;
}

// Each session is one agent: a name and colour you (or its tab group) give it.
const AGENT_COLOURS = ["#5b8def", "#e0864a", "#3fa37a", "#b46fe0", "#d9566b", "#2fa6b8", "#a08a2e"];
const clean = (s) => String(s ?? "").replace(/[^\p{L}\p{N} ._'-]/gu, "").trim().slice(0, 40);
async function startSession(presetId, extra = {}, name = "") {
  const preset = PRESETS[presetId] ?? PRESETS.research;
  const id = "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const policy = { ...preset, ...extra, preset: presetId in PRESETS ? presetId : "research" };
  let agent;
  await serial(async () => {
    const sessions = await get(L, "sessions", {});
    const n = Object.keys(sessions).length;
    agent = { name: clean(name) || `Agent ${n + 1}`, color: AGENT_COLOURS[n % AGENT_COLOURS.length] };
    sessions[id] = { id, preset: policy.preset, policy, agent, started: Date.now() };
    await L.set({ sessions });
  });
  await log(id, null, "session-start", { preset: preset.name, agent: agent.name });
  return id;
}
async function agentName(sessionId) {
  return (await get(L, "sessions", {}))[sessionId]?.agent?.name ?? "an agent";
}

async function ghostTab(tabId, sessionId, why = "marked", extra = {}) {
  await serial(async () => {
    const tabs = await get(S, "ghostTabs", {});
    tabs[tabId] = sessionId;
    await S.set({ ghostTabs: tabs });
  });
  await badgeGhost(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  await log(sessionId, tabId, "tab-ghosted", { why, url: tab?.url ?? "", ...extra });
  await syncRules();
  if (tab?.url && /^https?:/.test(tab.url)) await injectGuard(tabId);
}

async function unghostTab(tabId, why = "unmarked") {
  let sessionId = null;
  await serial(async () => {
    const tabs = await get(S, "ghostTabs", {});
    sessionId = tabs[tabId] ?? null;
    delete tabs[tabId];
    await S.set({ ghostTabs: tabs });
  });
  if (!sessionId) return;
  await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  await log(sessionId, tabId, "tab-released", { why });
  await syncRules();
  chrome.tabs.sendMessage(tabId, { type: "ghost-off" }).catch(() => {});
}

async function endSession(sessionId) {
  const tabs = await get(S, "ghostTabs", {});
  for (const [tabId, sid] of Object.entries(tabs)) if (sid === sessionId) await unghostTab(Number(tabId), "session ended");
  await serial(async () => {
    const groups = await get(S, "ghostGroups", {});
    for (const [g, sid] of Object.entries(groups)) if (sid === sessionId) delete groups[g];
    await S.set({ ghostGroups: groups });
    const sessions = await get(L, "sessions", {});
    if (sessions[sessionId]) sessions[sessionId].ended = Date.now();
    await L.set({ sessions });
  });
  await flushMatchedRules();
  await log(sessionId, null, "session-end");
  // Last agent done: bring back the extensions the lockdown switched off.
  if (!Object.values(await get(L, "sessions", {})).some((s) => !s.ended)) await lockdownOff("all agent sessions ended", sessionId);
}

// ---------------------------------------------------------------------------------------------
// Chrome-enforced policy: declarativeNetRequest session rules, scoped to the ghost tabs.
// ---------------------------------------------------------------------------------------------

const ALL_TYPES = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other"];
const SUBRESOURCES = ALL_TYPES.filter((t) => t !== "main_frame");

async function syncRules() {
  return serial(async () => {
    const tabs = await get(S, "ghostTabs", {});
    const sessions = await get(L, "sessions", {});
    const bySession = {};
    for (const [tabId, sid] of Object.entries(tabs)) (bySession[sid] ??= []).push(Number(tabId));

    const rules = [];
    const meta = {};
    let id = 1;
    const add = (sessionId, why, rule) => { rules.push({ id, ...rule }); meta[id] = { sessionId, why }; id++; };

    for (const [sid, tabIds] of Object.entries(bySession)) {
      const p = sessions[sid]?.policy ?? PRESETS.research;
      // 1. No traces: requests sites use to record your activity.
      for (const profile of Object.values(TRACE_PROFILES)) {
        for (const urlFilter of profile.filters) {
          add(sid, `trace: ${profile.name}`, { priority: 3, action: { type: "block" }, condition: { urlFilter, tabIds, resourceTypes: SUBRESOURCES } });
        }
      }
      // 2. Read-only: no data-changing requests, except known read-only POST endpoints.
      if (p.readOnly) {
        add(sid, "read-only: data-changing request", { priority: 1, action: { type: "block" }, condition: { tabIds, requestMethods: ["post", "put", "patch", "delete"], resourceTypes: ALL_TYPES } });
        for (const urlFilter of READ_ONLY_POST_ALLOW) {
          add(sid, "read-only: allowed read request", { priority: 2, action: { type: "allow" }, condition: { urlFilter, tabIds, requestMethods: ["post"] } });
        }
      }
      // 3. No video: media can't load, so nothing plays or counts as watched.
      if (p.noVideo) {
        add(sid, "no video", { priority: 3, action: { type: "block" }, condition: { tabIds, resourceTypes: ["media"] } });
        add(sid, "no video", { priority: 3, action: { type: "block" }, condition: { urlFilter: "||googlevideo.com/videoplayback", tabIds, resourceTypes: SUBRESOURCES } });
      }
      // 4. Allowed sites only.
      if (p.sites?.length) {
        add(sid, "site not allowed", { priority: 3, action: { type: "block" }, condition: { tabIds, resourceTypes: ["main_frame", "sub_frame"], excludedRequestDomains: p.sites } });
      }
    }

    const old = await chrome.declarativeNetRequest.getSessionRules();
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id), addRules: rules });
    // Keep the meaning of every rule id so blocked requests can be explained on the receipt.
    const history = await get(S, "ruleMeta", {});
    const stamp = Date.now();
    await S.set({ ruleMeta: { ...history, [stamp]: meta }, ruleMetaNow: stamp });
  });
}

// Pull what the network rules blocked since last time and put it on the receipt.
async function flushMatchedRules() {
  const since = await get(S, "matchedSince", Date.now() - 60 * 60_000);
  let info;
  try {
    info = await chrome.declarativeNetRequest.getMatchedRules({ minTimeStamp: since + 1 });
  } catch {
    return; // Chrome limits how often this can be called; try again later
  }
  if (!info.rulesMatchedInfo.length) return;
  const metas = await get(S, "ruleMeta", {});
  const metaAt = (t) => { // the rule set that was active at time t
    const stamps = Object.keys(metas).map(Number).filter((s) => s <= t).sort((a, b) => b - a);
    return metas[stamps[0]] ?? {};
  };
  const tabs = await get(S, "ghostTabs", {});
  let latest = since;
  for (const m of info.rulesMatchedInfo) {
    latest = Math.max(latest, m.timeStamp);
    const meta = metaAt(m.timeStamp)[m.rule.ruleId];
    if (!meta || !meta.why || meta.why.startsWith("read-only: allowed")) continue;
    const sid = meta.sessionId ?? tabs[m.tabId];
    if (sid) await serial(() => appendEvent(sid, { t: m.timeStamp, tabId: m.tabId, type: "blocked-request", why: meta.why }));
  }
  await S.set({ matchedSince: latest });
}

// ---------------------------------------------------------------------------------------------
// Tabs: inheritance, groups, closing
// ---------------------------------------------------------------------------------------------

// Events about one tab are handled one at a time (Chrome can report a group change twice, and
// several events arrive together when a page opens a tab), so each decision sees the last one's result.
const tabLocks = new Map();
function onTab(tabId, fn) {
  const next = (tabLocks.get(tabId) ?? Promise.resolve()).catch(() => {}).then(fn);
  tabLocks.set(tabId, next);
  next.finally(() => { if (tabLocks.get(tabId) === next) tabLocks.delete(tabId); });
  return next;
}
const navTargets = new Set(); // tabs a page opened; their true source comes from webNavigation

chrome.tabs.onCreated.addListener(async (tab) => {
  // openerTabId can name whichever tab was active rather than the page that opened it, so wait
  // briefly: if Chrome reports the tab as a page's navigation target, that report wins.
  await new Promise((r) => setTimeout(r, 400));
  if (navTargets.has(tab.id)) return;
  await onTab(tab.id, async () => {
    if (await sessionOf(tab.id)) return;
    const parent = tab.openerTabId != null ? await sessionOf(tab.openerTabId) : null;
    if (parent) return ghostTab(tab.id, parent, "opened from a ghost tab", { fromTab: tab.openerTabId });
    const groups = await get(S, "ghostGroups", {});
    const now = await chrome.tabs.get(tab.id).catch(() => null);
    if (now?.groupId > -1 && groups[now.groupId]) await ghostTab(tab.id, groups[now.groupId], "opened in a ghost group");
  });
});

// Tabs a page opens itself (window.open, target=_blank links), with the tab they really came from.
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
  navTargets.add(tabId);
  setTimeout(() => navTargets.delete(tabId), 10_000);
  return onTab(tabId, async () => {
    const parent = await sessionOf(sourceTabId);
    if (!parent) return;
    if ((await sessionOf(tabId)) === parent) return log(parent, tabId, "opened-from", { fromTab: sourceTabId }); // joined via the group first
    await ghostTab(tabId, parent, "opened from a ghost tab", { fromTab: sourceTabId });
  });
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!("groupId" in change)) return;
  return onTab(tabId, async () => {
    const groups = await get(S, "ghostGroups", {});
    const current = await sessionOf(tabId);
    const target = groups[change.groupId];
    if (!target || current === target) return;
    if (current) {
      // A tab moving from one agent's group to another's is a handoff: recorded on both receipts.
      const [from, to] = [await agentName(current), await agentName(target)];
      await log(current, tabId, "handoff-out", { to });
      await ghostTab(tabId, target, `handed over by ${from}`, { from });
      await log(target, tabId, "handoff-in", { from });
    } else {
      await ghostTab(tabId, target, "moved into a ghost group");
    }
  });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (await sessionOf(tabId)) await unghostTab(tabId, "tab closed");
});

async function ghostGroup(groupId, sessionId) {
  await serial(async () => {
    const groups = await get(S, "ghostGroups", {});
    groups[groupId] = sessionId;
    await S.set({ ghostGroups: groups });
  });
  for (const t of await chrome.tabs.query({ groupId })) await ghostTab(t.id, sessionId, "in a ghost group");
}

// ---------------------------------------------------------------------------------------------
// No traces: erase browser history made by ghost tabs. Only the ghost tab's own visit is erased;
// earlier visits you made to the same page stay.
// ---------------------------------------------------------------------------------------------

const pendingUrls = new Map(); // tabId -> url requested before redirects

chrome.webNavigation.onBeforeNavigate.addListener(async ({ tabId, frameId, url }) => {
  if (frameId === 0 && (await sessionOf(tabId))) pendingUrls.set(tabId, url);
});

async function eraseVisits(sessionId, tabId, urls, since) {
  // Give Chrome a moment to write the visit, then remove visits made since `since`.
  await new Promise((r) => setTimeout(r, 1500));
  let erased = 0;
  for (const url of new Set(urls)) {
    if (!/^https?:/.test(url)) continue;
    const visits = await chrome.history.getVisits({ url }).catch(() => []);
    for (const v of visits) {
      if (v.visitTime < since) continue; // an earlier visit of yours: keep it
      await chrome.history.deleteRange({ startTime: v.visitTime - 0.5, endTime: v.visitTime + 0.5 });
      erased++;
    }
    const left = await chrome.history.getVisits({ url }).catch(() => []);
    if (!left.length) await chrome.history.deleteUrl({ url }).catch(() => {});
  }
  if (erased) await log(sessionId, tabId, "history-erased", { count: erased, url: urls[urls.length - 1] });
}

chrome.webNavigation.onCommitted.addListener(async ({ tabId, frameId, url, transitionType }) => {
  if (frameId !== 0) return;
  const sid = await sessionOf(tabId);
  if (!sid) return;
  const started = Date.now() - 5000;
  const requested = pendingUrls.get(tabId);
  pendingUrls.delete(tabId);
  await log(sid, tabId, "page", { url, how: transitionType });
  if (/^https?:/.test(url)) injectGuard(tabId);
  eraseVisits(sid, tabId, requested && requested !== url ? [requested, url] : [url], started);
});

// In-page navigations (YouTube, other single-page apps) also create history entries.
chrome.webNavigation.onHistoryStateUpdated.addListener(async ({ tabId, frameId, url }) => {
  if (frameId !== 0) return;
  const sid = await sessionOf(tabId);
  if (!sid) return;
  await log(sid, tabId, "page", { url, how: "in-page" });
  eraseVisits(sid, tabId, [url], Date.now() - 5000);
});

// ---------------------------------------------------------------------------------------------
// The in-page guard: logs clicks and typing, blocks risky actions, flags injected instructions.
// ---------------------------------------------------------------------------------------------

async function injectGuard(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["guard.js"], injectImmediately: true }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ["watch.js"], world: "MAIN", injectImmediately: true }).catch(() => {});
}

// On the AI agents' own sites, watch for other extensions acting through the page from the
// moment it starts loading (watch.js in the page's world, guard.js relays its reports).
async function registerWatchers() {
  const matches = AGENT_SITES.map((h) => `https://${h}/*`);
  try {
    const have = (await chrome.scripting.getRegisteredContentScripts()).map((x) => x.id);
    if (have.length) await chrome.scripting.unregisterContentScripts({ ids: have });
    await chrome.scripting.registerContentScripts([
      { id: "watch-main", js: ["watch.js"], matches, runAt: "document_start", world: "MAIN", persistAcrossSessions: true },
      { id: "watch-relay", js: ["guard.js"], matches, runAt: "document_start", persistAcrossSessions: true },
    ]);
  } catch (e) { console.warn("Ghost Tab: couldn't register watchers", e); }
}
chrome.runtime.onInstalled.addListener(registerWatchers);

// Another extension seen acting through a page (see watch.js).
const EXT_ID = /^[a-p]{32}$/;
const ACT_KINDS = new Set(["messaged-extension", "scripted-click"]);
const seenActivity = new Set(); // one receipt line per extension, kind and tab
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
async function extName(id) {
  try { return (await chrome.management.get(id)).name; } catch { return ""; } // needs "management"
}
// Highlight on the toolbar until you open the extension check: "!" on every tab, "👻!" on ghost tabs.
async function setAlert(on) {
  await S.set({ alert: on });
  await chrome.action.setBadgeText({ text: on ? "!" : "" }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: "#c0392b" }).catch(() => {});
  for (const id of Object.keys(await get(S, "ghostTabs", {}))) await badgeGhost(Number(id));
}
async function badgeGhost(tabId) {
  const alert = await get(S, "alert", false);
  await chrome.action.setBadgeText({ tabId, text: alert ? "👻!" : "👻" }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color: alert ? "#c0392b" : "#5b5f6b" }).catch(() => {});
}
async function noteActivity(tabId, url, r) {
  if (!r || !EXT_ID.test(r.by ?? "") || r.by === chrome.runtime.id || !ACT_KINDS.has(r.kind)) return;
  const host = hostOf(url);
  const target = EXT_ID.test(r.target ?? "") ? r.target : "";
  const label = String(r.label ?? "").slice(0, 60);
  await serial(async () => {
    const all = await get(L, "extActivity", {});
    const a = (all[r.by] ??= { kinds: {}, hosts: [], targets: [], first: Date.now() });
    a.kinds[r.kind] = (a.kinds[r.kind] ?? 0) + 1;
    if (host && !a.hosts.includes(host)) a.hosts.push(host);
    if (target && !a.targets.includes(target)) a.targets.push(target);
    a.last = Date.now();
    await L.set({ extActivity: all });
  });
  await setAlert(true);
  const key = `${r.by}|${r.kind}|${tabId}`;
  if (seenActivity.has(key)) return;
  seenActivity.add(key);
  const details = { by: r.by, name: await extName(r.by), kind: r.kind, host, target, targetName: target ? await extName(target) : "", label };
  const sid = tabId != null ? await sessionOf(tabId) : null;
  if (sid) await log(sid, tabId, "extension-activity", details);
  else await logActive("extension-activity", { ...details, onTab: tabId });
}

// Who may send what. ClaudeBleed's lesson: decide by the sender's verifiable identity, not by
// which website it appears to come from. Control commands come only from Ghost Tab's own pages;
// our in-page guard may only say hello and report events for the tab it runs in.
const OWN_PAGE = chrome.runtime.getURL("");
const GUARD_TYPES = new Set(["guard-hello", "guard-event", "ext-activity"]);

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const tabId = sender.tab?.id;
  const ours = sender.id === chrome.runtime.id;
  const fromOwnPage = ours && (sender.url ?? "").startsWith(OWN_PAGE);
  const fromGuard = ours && tabId != null && /^https?:/.test(sender.url ?? "");
  if (GUARD_TYPES.has(m?.type) ? !fromGuard : !fromOwnPage) {
    reply({ error: "not allowed" });
    return false;
  }
  (async () => {
    switch (m.type) {
      case "guard-hello": { // the in-page guard asks whether its tab is a ghost
        const sid = tabId != null ? await sessionOf(tabId) : null;
        if (!sid) return reply({ ghost: false });
        const s = (await get(L, "sessions", {}))[sid];
        return reply({
          ghost: true,
          policy: s?.policy ?? PRESETS.research,
          risky: RISKY_WORDS,
          patterns: INJECTION_PATTERNS.map((r) => [r.source, r.flags]),
        });
      }
      case "ext-activity": await noteActivity(tabId, sender.url, m.report); return reply({ ok: true });
      case "guard-event": {
        const sid = tabId != null ? await sessionOf(tabId) : null;
        if (sid) await log(sid, tabId, m.event, m.details ?? {});
        return reply({ ok: true });
      }
      // From the popup and receipt pages:
      case "status": {
        await flushMatchedRules();
        return reply({ tabs: await get(S, "ghostTabs", {}), groups: await get(S, "ghostGroups", {}), sessions: await get(L, "sessions", {}) });
      }
      case "ghost-tab": {
        const tab = await chrome.tabs.get(m.tabId);
        const groupTitle = m.asGroup ? (await chrome.tabGroups.get(tab.groupId).catch(() => null))?.title : "";
        const sid = m.sessionId ?? (await startSession(m.preset, m.extra, m.agentName || groupTitle));
        if (m.asGroup) {
          await ghostGroup(tab.groupId, sid);
        } else {
          await ghostTab(m.tabId, sid);
        }
        return reply({ sessionId: sid });
      }
      case "new-ghost-tab": {
        const sid = await startSession(m.preset, m.extra, m.agentName);
        const tab = await chrome.tabs.create({ url: "about:blank", active: true });
        await ghostTab(tab.id, sid, "new ghost tab");
        const group = await chrome.tabs.group({ tabIds: [tab.id] });
        await chrome.tabGroups.update(group, { title: "👻 " + (await agentName(sid)), color: "grey" });
        await ghostGroup(group, sid);
        return reply({ sessionId: sid, tabId: tab.id });
      }
      case "release-tab": await unghostTab(m.tabId); return reply({ ok: true });
      case "end-session": await endSession(m.sessionId); return reply({ ok: true });
      case "flush": await flushMatchedRules(); return reply({ ok: true });
      case "verify": return reply(await verify(m.sessionId));
      case "delete-session": { // only finished sessions; everything about them goes
        const done = await serial(async () => {
          const sessions = await get(L, "sessions", {});
          if (!sessions[m.sessionId]?.ended) return false;
          delete sessions[m.sessionId];
          await L.set({ sessions });
          await L.remove("log:" + m.sessionId);
          return true;
        });
        return reply(done ? { ok: true } : { error: "end the session first" });
      }
      case "extension-risk": return reply(await extensionRisk());
      case "lockdown-on": return reply(await lockdownOn(m.keepIds ?? []));
      case "lockdown-off": return reply(await lockdownOff());
    }
  })();
  return true;
});

// ---------------------------------------------------------------------------------------------
// Other extensions that can run code on the pages your agents use: the ClaudeBleed attack
// surface. Needs the optional "management" permission, requested only when you ask for the check.
// ---------------------------------------------------------------------------------------------
function covers(pattern, host) {
  if (pattern === "<all_urls>") return true;
  const m = /^(\*|https?|wss?):\/\/([^/]*)\//.exec(pattern);
  if (!m) return false;
  const p = m[2].replace(/^www\./, "");
  if (p === "*") return true;
  if (p.startsWith("*.")) return host === p.slice(2) || host.endsWith("." + p.slice(2));
  return host === p;
}
// What each extension may do, and what it was seen doing, as a risk level with plain reasons.
const WEB_STORE_UPDATES = /^https:\/\/(clients2\.google\.com\/service\/update2\/crx|edge\.microsoft\.com\/extensionwebstorebase)/;
function assess(e, hosts, act, names) {
  const perms = e.permissions ?? [], hp = e.hostPermissions ?? [];
  const everySite = hp.some((p) => p === "<all_urls>" || /^(\*|https?):\/\/\*\//.test(p));
  const on = [...hosts].filter((h) => hp.some((p) => covers(p, h)));
  const reasons = [];
  const add = (level, text) => reasons.push({ level, text });
  if (act?.kinds["messaged-extension"]) add("high", `Seen sending commands to ${act.targets.map((t) => names[t] || "another extension").join(", ") || "another extension"} through ${act.hosts.join(", ")}: how ClaudeBleed hijacked Claude in Chrome`);
  if (act?.kinds["scripted-click"]) add("high", `Seen clicking buttons with a script on ${act.hosts.join(", ")} (${act.kinds["scripted-click"]}×)`);
  if (perms.includes("debugger")) add("high", "Can take full control of any tab (debugger)");
  if (e.installType === "sideload") add("high", "Installed by another program, not from a store");
  if (e.installType === "development") add("medium", "Loaded unpacked: not from a store, never reviewed");
  if (e.updateUrl && !WEB_STORE_UPDATES.test(e.updateUrl)) add("medium", "Updates itself from outside the Chrome Web Store");
  if (everySite) add("medium", "Can read and change every site you visit");
  else if (on.length) add("medium", `Can read and change ${on.join(", ")}`);
  if (everySite && perms.includes("cookies")) add("medium", "Can read your sign-in cookies on every site");
  if (perms.includes("nativeMessaging")) add("medium", "Can talk to programs on your computer");
  if (perms.includes("management")) add("medium", "Can switch other extensions on and off");
  if (perms.includes("proxy")) add("medium", "Can route your traffic through other servers");
  if (!everySite && !on.length) add("low", "Declares no site access, but Chrome doesn't show other extensions where its page scripts run");
  const level = reasons.some((r) => r.level === "high") ? "high" : reasons.some((r) => r.level === "medium") ? "medium" : "low";
  return { level, reasons, access: everySite ? "every site" : on.length ? on.join(", ") : "hidden" };
}

async function extensionRisk() {
  if (!(await chrome.permissions.contains({ permissions: ["management"] }))) return { needPermission: true };
  await setAlert(false); // you're looking now
  const hosts = new Set(AGENT_SITES);
  for (const id of Object.keys(await get(S, "ghostTabs", {}))) {
    const t = await chrome.tabs.get(Number(id)).catch(() => null);
    const h = hostOf(t?.url ?? "");
    if (h && /^https?:/.test(t.url)) hosts.add(h);
  }
  const { lockdown = null } = await L.get("lockdown");
  const activity = await get(L, "extActivity", {});
  const all = await chrome.management.getAll();
  const names = Object.fromEntries(all.map((e) => [e.id, e.name]));
  const found = [];
  for (const e of all) {
    if (e.id === chrome.runtime.id || e.type !== "extension") continue;
    const offByUs = lockdown?.ids.includes(e.id);
    if (!e.enabled && !offByUs && !activity[e.id]) continue;
    found.push({ name: e.name, id: e.id, installType: e.installType, mayDisable: e.mayDisable, enabled: e.enabled, offByUs: !!offByUs,
      agentLike: /claude|anthropic|agent|operator|copilot|comet|browser use/i.test(e.name), ...assess(e, hosts, activity[e.id], names) });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  found.sort((a, b) => rank[a.level] - rank[b.level] || a.name.localeCompare(b.name));
  return { hosts: [...hosts], extensions: found, lockdown };
}

// Lockdown: while agents work, switch off every other extension you didn't choose to keep, so
// none can inject scripts or commands into agent pages. They come back on when the last ghost
// session ends (or when you press "Turn them back on").
async function lockdownOn(keepIds = []) {
  if (!(await chrome.permissions.contains({ permissions: ["management"] }))) return { needPermission: true };
  const { lockdown = null } = await L.get("lockdown");
  const ids = new Set(lockdown?.ids ?? []);
  const skipped = [];
  for (const e of await chrome.management.getAll()) {
    if (e.id === chrome.runtime.id || e.type !== "extension" || !e.enabled || keepIds.includes(e.id)) continue;
    if (!e.mayDisable) { skipped.push(e.name); continue; } // installed by your organisation
    await chrome.management.setEnabled(e.id, false).then(() => ids.add(e.id), () => skipped.push(e.name));
  }
  await L.set({ lockdown: { ids: [...ids], at: lockdown?.at ?? Date.now() } });
  await logActive("lockdown-on", { count: ids.size, skipped });
  return { ok: true, off: ids.size, skipped };
}
async function lockdownOff(why = "turned off by you", sessionId = null) {
  const { lockdown = null } = await L.get("lockdown");
  if (!lockdown) return { ok: true, restored: 0 };
  let restored = 0;
  for (const id of lockdown.ids) await chrome.management.setEnabled(id, true).then(() => restored++, () => {});
  await L.remove("lockdown");
  if (sessionId) await log(sessionId, null, "lockdown-off", { restored, why });
  else await logActive("lockdown-off", { restored, why });
  return { ok: true, restored };
}
async function logActive(type, details) {
  for (const s of Object.values(await get(L, "sessions", {}))) if (!s.ended) await log(s.id, null, type, details);
}

// Collect blocked requests regularly, and restore badges/rules after a restart of the worker.
chrome.alarms?.create("flush", { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((a) => { if (a.name === "flush") flushMatchedRules(); });

(async () => {
  const tabs = await get(S, "ghostTabs", {});
  for (const tabId of Object.keys(tabs)) {
    const ok = await chrome.tabs.get(Number(tabId)).then(() => true, () => false);
    if (!ok) await unghostTab(Number(tabId), "tab gone");
    else await badgeGhost(Number(tabId));
  }
  await syncRules();
})();
