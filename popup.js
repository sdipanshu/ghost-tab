import { PRESETS } from "./policies.js";

const $ = (id) => document.getElementById(id);
const ask = (m) => chrome.runtime.sendMessage(m);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

function summarise(events) {
  const n = (types) => events.filter((e) => types.includes(e.type)).length;
  return [
    [n(["page"]), "pages"],
    [n(["blocked-request", "blocked-click", "blocked-submit"]), "blocked"],
    [events.filter((e) => e.type === "history-erased").reduce((a, e) => a + (e.count ?? 1), 0), "history erased"],
    [n(["click"]), "clicks"],
    [n(["typed"]), "fields typed"],
    [n(["injection-warning"]), "warnings"],
  ];
}

async function render() {
  const st = await ask({ type: "status" });
  const sid = st.tabs[tab.id];
  $("ghost").hidden = !sid;
  $("plain").hidden = !!sid;

  if (sid) {
    const s = st.sessions[sid];
    const events = (await chrome.storage.local.get({ ["log:" + sid]: [] }))["log:" + sid];
    $("ghostWhat").textContent = `This tab is a ghost, used by ${s.agent?.name ?? "an agent"}. Rules: ${PRESETS[s.policy.preset]?.name ?? "custom"}${s.policy.sites?.length ? ` · only ${s.policy.sites.join(", ")}` : ""}. Started ${new Date(s.started).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
    $("stats").replaceChildren(...summarise(events).map(([v, label]) => {
      const d = document.createElement("div");
      d.className = "stat";
      d.append(Object.assign(document.createElement("b"), { textContent: v }), Object.assign(document.createElement("span"), { textContent: label }));
      return d;
    }));
    $("openReceipt").onclick = () => chrome.tabs.create({ url: `receipt.html#${sid}` });
    $("release").onclick = async () => { await ask({ type: "release-tab", tabId: tab.id }); render(); };
    $("end").onclick = async () => { await ask({ type: "end-session", sessionId: sid }); render(); };
    return;
  }

  $("presets").replaceChildren(...Object.entries(PRESETS).map(([id, p], i) => {
    const label = document.createElement("label");
    label.className = "preset";
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "preset", value: id, checked: i === 0 });
    const text = document.createElement("div");
    text.append(Object.assign(document.createElement("b"), { textContent: p.name }), Object.assign(document.createElement("span"), { textContent: p.describe }));
    label.append(input, text);
    return label;
  }));
  $("groupBtn").hidden = !(tab.groupId > -1);
}

function choice() {
  const preset = document.querySelector('input[name="preset"]:checked')?.value ?? "research";
  const sites = $("sites").value.split(/[\s,]+/).map((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim()).filter(Boolean);
  return { preset, extra: sites.length ? { sites } : {}, agentName: $("agentName").value.trim() };
}

$("ghostThis").onclick = async () => { await ask({ type: "ghost-tab", tabId: tab.id, ...choice() }); render(); };
$("groupBtn").onclick = async () => { await ask({ type: "ghost-tab", tabId: tab.id, asGroup: true, ...choice() }); render(); };
$("newTab").onclick = async () => { await ask({ type: "new-ghost-tab", ...choice() }); window.close(); };

// Another extension seen acting through an agent's page (see watch.js): say so, up front.
const { extActivity = {} } = await chrome.storage.local.get("extActivity");
const actors = Object.values(extActivity);
if (actors.length) {
  const cmd = actors.filter((a) => a.kinds["messaged-extension"]).length;
  $("extWarn").textContent = `⚠ ${actors.length} other ${actors.length === 1 ? "extension was" : "extensions were"} seen acting through agent pages${cmd ? ` (${cmd} sending commands to another extension)` : ""}. Review →`;
  $("extWarn").hidden = false;
}

render();
