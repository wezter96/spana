import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createAiChatEmulator,
  createApiEmulator,
} from "../../packages/spana/src/emulator/index.js";

export type MatrixRole = "admin" | "editor" | "analyst" | "viewer";
export type MatrixDataState = "empty" | "seeded" | "populated" | "enterprise" | "archived";
export type MatrixWorkspace = "weyland" | "tyrell" | "stark" | "cyberdyne";

export const WORKSPACES: Record<MatrixWorkspace, { name: string; domain: string; accent: string }> =
  {
    weyland: { name: "Weyland Corp", domain: "weyland.corp", accent: "#58a6ff" },
    tyrell: { name: "Tyrell Systems", domain: "tyrell.sys", accent: "#a371f7" },
    stark: { name: "Stark Bio", domain: "stark.bio", accent: "#3fb950" },
    cyberdyne: { name: "Cyberdyne Labs", domain: "cyberdyne.ai", accent: "#f0883e" },
  };

const ROLE_CAN_WRITE = new Set<string>(["admin", "editor"]);
const ROLE_CAN_DELETE = new Set<string>(["admin"]);

const SEED_CONTEXTS: Array<Record<string, unknown>> = [
  {
    id: "ctx-audience",
    workspace: "weyland",
    state: "seeded",
    section: "Audience",
    title: "Colonial engineers & flight leads",
    sources: 4,
    status: "active",
  },
  {
    id: "ctx-company",
    workspace: "weyland",
    state: "seeded",
    section: "Company",
    title: "Atmospheric processing division",
    sources: 6,
    status: "active",
  },
  {
    id: "ctx-strategy",
    workspace: "weyland",
    state: "populated",
    section: "Strategy",
    title: "Deep-space logistics messaging",
    sources: 9,
    status: "active",
  },
  {
    id: "ctx-competitor",
    workspace: "weyland",
    state: "enterprise",
    section: "Competitor",
    title: "Orbital freight benchmarks",
    sources: 11,
    status: "active",
  },
  {
    id: "ctx-legacy-1",
    workspace: "weyland",
    state: "archived",
    section: "Offerings",
    title: "Legacy terraform datasheet",
    sources: 2,
    status: "archived",
  },

  {
    id: "ctx-ty-1",
    workspace: "tyrell",
    state: "seeded",
    section: "Audience",
    title: "Bio-robotics researchers",
    sources: 5,
    status: "active",
  },
  {
    id: "ctx-ty-2",
    workspace: "tyrell",
    state: "populated",
    section: "Company",
    title: "Nexus systems positioning",
    sources: 8,
    status: "active",
  },
  {
    id: "ctx-ty-3",
    workspace: "tyrell",
    state: "enterprise",
    section: "Execution",
    title: "Enterprise compliance brief",
    sources: 12,
    status: "active",
  },
  {
    id: "ctx-ty-4",
    workspace: "tyrell",
    state: "archived",
    section: "Strategy",
    title: "2024 launch retrospective",
    sources: 1,
    status: "archived",
  },

  {
    id: "ctx-st-1",
    workspace: "stark",
    state: "seeded",
    section: "Audience",
    title: "Clean-energy R&D teams",
    sources: 3,
    status: "active",
  },
  {
    id: "ctx-st-2",
    workspace: "stark",
    state: "populated",
    section: "Offerings",
    title: "Bioreactor telemetry suite",
    sources: 7,
    status: "active",
  },
  {
    id: "ctx-st-3",
    workspace: "stark",
    state: "enterprise",
    section: "Competitor",
    title: "Grid storage landscape",
    sources: 14,
    status: "active",
  },
  {
    id: "ctx-st-4",
    workspace: "stark",
    state: "archived",
    section: "Company",
    title: "Archived pilot notes",
    sources: 2,
    status: "archived",
  },

  {
    id: "ctx-cy-1",
    workspace: "cyberdyne",
    state: "seeded",
    section: "Audience",
    title: "Autonomous defense ops",
    sources: 6,
    status: "active",
  },
  {
    id: "ctx-cy-2",
    workspace: "cyberdyne",
    state: "populated",
    section: "Strategy",
    title: "Safety-first reliability narrative",
    sources: 10,
    status: "active",
  },
  {
    id: "ctx-cy-3",
    workspace: "cyberdyne",
    state: "enterprise",
    section: "Execution",
    title: "Multi-region rollout playbook",
    sources: 16,
    status: "active",
  },
  {
    id: "ctx-cy-4",
    workspace: "cyberdyne",
    state: "archived",
    section: "Knowledge",
    title: "Deprecated firmware FAQ",
    sources: 1,
    status: "archived",
  },
];

function buildAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Profound Context Manager — Scale Matrix App</title>
<style>
  :root[data-theme="dark"] {
    --bg: #0c0d10; --panel: #14161b; --panel-2: #1a1d24; --border: #262a33;
    --fg: #eef1f5; --muted: #8b949e; --accent: #58a6ff; --ok: #3fb950; --warn: #d29922; --bad: #f85149;
  }
  :root[data-theme="light"] {
    --bg: #f6f8fa; --panel: #ffffff; --panel-2: #f0f2f5; --border: #d0d7de;
    --fg: #1f2328; --muted: #57606a; --accent: #0969da; --ok: #1a7f37; --warn: #9a6700; --bad: #cf222e;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); height: 100vh; display: grid; grid-template-columns: 230px 1fr; overflow: hidden; }
  aside { background: var(--panel); border-right: 1px solid var(--border); padding: 14px 12px; display: flex; flex-direction: column; gap: 10px; }
  .ws-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; }
  .ws-name { font-size: 13px; font-weight: 600; }
  .role-badge { font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; padding: 2px 6px; border-radius: 999px; background: rgba(88,166,255,0.16); color: var(--accent); border: 1px solid rgba(88,166,255,0.35); }
  .nav-btn { width: 100%; text-align: left; padding: 8px 10px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--muted); cursor: pointer; font-size: 13px; }
  .nav-btn:hover { background: var(--panel-2); color: var(--fg); }
  .nav-btn.active { background: var(--panel-2); border-color: var(--border); color: var(--fg); font-weight: 600; }
  main { display: flex; flex-direction: column; min-width: 0; height: 100vh; }
  header.topbar { padding: 14px 22px 0; border-bottom: 1px solid var(--border); background: var(--panel); }
  .title-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
  .title-row h1 { margin: 0; font-size: 18px; font-weight: 600; }
  .top-actions { display: flex; gap: 8px; align-items: center; }
  .btn { padding: 6px 12px; border-radius: 7px; border: 1px solid var(--border); background: var(--panel-2); color: var(--fg); font-size: 12px; cursor: pointer; }
  .btn.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); font-weight: 600; }
  .btn.danger { color: var(--bad); border-color: rgba(248,81,73,0.4); }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .tabs { display: flex; gap: 16px; }
  .tab { background: none; border: none; color: var(--muted); padding: 8px 2px 10px; font-size: 13px; border-bottom: 2px solid transparent; cursor: pointer; }
  .tab.active { color: var(--fg); border-bottom-color: var(--fg); font-weight: 500; }
  .content { flex: 1; display: grid; grid-template-columns: 1fr 310px; gap: 16px; padding: 16px 22px; overflow: hidden; min-height: 0; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; min-height: 0; }
  .toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
  .search-input { flex: 1; background: var(--panel-2); border: 1px solid var(--border); color: var(--fg); border-radius: 7px; padding: 7px 10px; font-size: 12px; }
  .records { flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 8px; }
  .rec-row { display: flex; align-items: center; gap: 10px; padding: 10px 12px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; font-size: 13px; }
  .rec-row .sec { font-size: 11px; padding: 2px 7px; border-radius: 5px; background: rgba(88,166,255,0.12); color: var(--accent); font-weight: 600; }
  .rec-row .rec-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rec-row .src { color: var(--muted); font-size: 12px; }
  .empty-state { padding: 30px 16px; text-align: center; color: var(--muted); font-size: 13px; border: 1px dashed var(--border); border-radius: 8px; }
  .summary-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .summary-item { display: flex; justify-content: space-between; font-size: 12px; padding: 6px 8px; background: var(--panel-2); border-radius: 6px; }
  .toast { position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%); background: #1f242c; border: 1px solid var(--ok); color: var(--fg); padding: 7px 14px; border-radius: 8px; font-size: 12px; z-index: 40; }
  .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.55); display: none; align-items: center; justify-content: center; z-index: 50; }
  .backdrop.open { display: flex; }
  .modal { width: 420px; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 18px; display: flex; flex-direction: column; gap: 10px; }
  .modal input, .modal select { width: 100%; background: var(--panel-2); border: 1px solid var(--border); color: var(--fg); border-radius: 7px; padding: 8px 10px; font-size: 13px; }
  .chat-drawer { position: fixed; top: 0; right: 0; width: 370px; height: 100vh; background: var(--panel); border-left: 1px solid var(--border); display: none; flex-direction: column; padding: 14px; gap: 10px; z-index: 45; }
  .chat-drawer.open { display: flex; }
  .chat-log { flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding: 6px 0; }
  .bubble { padding: 9px 11px; border-radius: 8px; font-size: 12px; line-height: 1.45; background: var(--panel-2); border: 1px solid var(--border); }
  .bubble.user { background: rgba(88,166,255,0.14); border-color: rgba(88,166,255,0.3); }
  .tool-card { font-size: 11px; color: var(--ok); border: 1px solid rgba(63,185,80,0.35); background: rgba(63,185,80,0.08); padding: 6px 8px; border-radius: 6px; }
  .cite-badge { display: inline-block; margin-top: 6px; font-size: 10px; color: var(--accent); background: rgba(88,166,255,0.12); padding: 2px 6px; border-radius: 4px; }
</style>
</head>
<body>
<aside>
  <div class="ws-header">
    <span id="ws-name" class="ws-name" data-testid="ws-name">Weyland Corp</span>
    <span id="role-badge" class="role-badge" data-testid="role-badge">admin</span>
  </div>
  <button class="nav-btn active" data-testid="nav-context" data-nav="context">Context Manager</button>
  <button class="nav-btn" data-testid="nav-projects" data-nav="projects">Projects</button>
  <button class="nav-btn" data-testid="nav-agents" data-nav="agents">Agents</button>
  <button class="nav-btn" data-testid="nav-artifacts" data-nav="artifacts">Artifacts</button>
  <div style="margin-top:auto;display:flex;flex-direction:column;gap:6px">
    <span id="state-pill" data-testid="state-pill" style="font-size:11px;color:var(--muted)">state: seeded</span>
    <button id="btn-theme" class="btn" data-testid="btn-theme">Toggle theme</button>
  </div>
</aside>
<main>
  <header class="topbar">
    <div class="title-row">
      <h1 id="cm-title" data-testid="cm-title">Context Manager</h1>
      <div class="top-actions">
        <button id="btn-ask-ai" class="btn" data-testid="btn-ask-ai">Ask AI Marketer</button>
        <button id="btn-add-context" class="btn primary" data-testid="btn-add-context">+ Add context</button>
      </div>
    </div>
    <nav class="tabs">
      <button class="tab active" data-testid="tab-overview" data-tab="overview">Overview</button>
      <button class="tab" data-testid="tab-brand" data-tab="brand">Brand Context</button>
      <button class="tab" data-testid="tab-kits" data-tab="kits">Brand Kits</button>
      <button class="tab" data-testid="tab-kb" data-tab="kb">Knowledge Base</button>
      <button class="tab" data-testid="tab-synced" data-tab="synced">Synced Data</button>
    </nav>
  </header>
  <section class="content">
    <div class="card">
      <div class="toolbar">
        <input id="search-input" class="search-input" data-testid="search-input" placeholder="Search by record, section, or source file..." />
        <span id="record-count" data-testid="record-count" style="font-size:12px;color:var(--muted)">0 records</span>
      </div>
      <div id="records-list" class="records" data-testid="records-list"></div>
    </div>
    <div class="card">
      <h3 style="margin:0 0 6px;font-size:14px">Summary</h3>
      <div id="summary-heading" data-testid="summary-heading" style="font-size:12px;color:var(--muted)">Ready</div>
      <div id="summary-list" class="summary-list" data-testid="summary-list"></div>
      <div id="panel-view" data-testid="panel-view" style="margin-top:auto;font-size:11px;color:var(--muted)">view: context / overview</div>
    </div>
  </section>
</main>

<div id="modal-backdrop" class="backdrop" data-testid="modal-add-context">
  <div class="modal">
    <h3 style="margin:0;font-size:15px">Add context record</h3>
    <input id="input-ctx-title" data-testid="input-ctx-title" placeholder="Context title" />
    <select id="select-ctx-section" data-testid="select-ctx-section">
      <option value="Audience">Audience</option>
      <option value="Company">Company</option>
      <option value="Strategy">Strategy</option>
      <option value="Competitor">Competitor</option>
      <option value="Offerings">Offerings</option>
    </select>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
      <button id="btn-cancel-modal" class="btn" data-testid="btn-cancel-modal">Cancel</button>
      <button id="btn-save-context" class="btn primary" data-testid="btn-save-context">Save</button>
    </div>
  </div>
</div>

<div id="chat-drawer" class="chat-drawer" data-testid="chat-drawer">
  <div style="display:flex;justify-content:space-between;align-items:center">
    <strong style="font-size:14px">AI Marketer</strong>
    <button id="btn-close-chat" class="btn" data-testid="btn-close-chat">Close</button>
  </div>
  <div id="chat-log" class="chat-log" data-testid="chat-log"></div>
  <form id="chat-form" style="display:flex;gap:6px">
    <input id="chat-input" class="search-input" data-testid="chat-input" placeholder="Ask about brand context..." />
    <button type="submit" class="btn primary" data-testid="btn-chat-send">Send</button>
  </form>
</div>

<div id="toast" class="toast" data-testid="toast" style="display:none"></div>

<script>
const WS_META = ${JSON.stringify(WORKSPACES)};
const state = {
  workspace: "weyland",
  role: "admin",
  dataState: "seeded",
  slot: "default",
  nav: "context",
  tab: "overview",
  query: "",
  records: [],
};

const $ = (id) => document.getElementById(id);
function showToast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.style.display = "block";
}
function applyRoleUi() {
  const canWrite = state.role === "admin" || state.role === "editor";
  $("role-badge").textContent = state.role;
  $("btn-add-context").disabled = !canWrite;
}
function applyHeader() {
  const meta = WS_META[state.workspace] || WS_META.weyland;
  $("ws-name").textContent = meta.name;
  $("state-pill").textContent = "state: " + state.dataState;
  const navLabel = { context: "Context Manager", projects: "Projects", agents: "Agents", artifacts: "Artifacts" }[state.nav] || "Context Manager";
  $("cm-title").textContent = navLabel;
  $("panel-view").textContent = "view: " + state.nav + " / " + state.tab;
  for (const b of document.querySelectorAll(".nav-btn")) b.classList.toggle("active", b.dataset.nav === state.nav);
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === state.tab);
}
function renderRecords() {
  const list = $("records-list");
  list.textContent = "";
  const q = state.query.trim().toLowerCase();
  const visible = state.records.filter((r) => !q || (r.title + " " + r.section).toLowerCase().includes(q));
  $("record-count").textContent = visible.length + (visible.length === 1 ? " record" : " records");
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.setAttribute("data-testid", "empty-state");
    empty.textContent = "No context records match this view.";
    list.appendChild(empty);
  } else {
    const canDelete = state.role === "admin";
    for (const r of visible) {
      const row = document.createElement("div");
      row.className = "rec-row";
      row.setAttribute("data-testid", "record-row");
      const sec = document.createElement("span");
      sec.className = "sec";
      sec.textContent = r.section;
      const title = document.createElement("span");
      title.className = "rec-title";
      title.textContent = r.title;
      const src = document.createElement("span");
      src.className = "src";
      src.textContent = String(r.sources ?? 0) + " src";
      row.appendChild(sec);
      row.appendChild(title);
      row.appendChild(src);
      if (canDelete) {
        const del = document.createElement("button");
        del.className = "btn danger";
        del.setAttribute("data-testid", "btn-delete-" + r.id);
        del.textContent = "Delete";
        del.onclick = async () => {
          await fetch("/api/contexts/" + encodeURIComponent(r.id) + "?slot=" + encodeURIComponent(state.slot), {
            method: "DELETE",
            headers: { "x-test-role": state.role },
          });
          await loadRecords();
          showToast("Deleted record");
        };
        row.appendChild(del);
      }
      list.appendChild(row);
    }
  }
  const summary = $("summary-list");
  summary.textContent = "";
  const counts = {};
  for (const r of visible) counts[r.section] = (counts[r.section] || 0) + 1;
  $("summary-heading").textContent = visible.length > 0 ? visible.length + " active citations ready" : "No sources cited yet";
  for (const [k, v] of Object.entries(counts)) {
    const item = document.createElement("div");
    item.className = "summary-item";
    const a = document.createElement("span"); a.textContent = k;
    const b = document.createElement("span"); b.textContent = String(v);
    item.appendChild(a); item.appendChild(b);
    summary.appendChild(item);
  }
}
async function loadRecords() {
  if (state.dataState === "empty") {
    state.records = [];
    renderRecords();
    return;
  }
  const res = await fetch(
    "/api/contexts?workspace=" + encodeURIComponent(state.workspace) + "&slot=" + encodeURIComponent(state.slot),
    { headers: { "x-test-role": state.role } },
  );
  const data = await res.json();
  const rows = Array.isArray(data) ? data : (data.items || []);
  state.records = rows.filter((r) => {
    if (state.dataState === "archived") return r.status === "archived";
    if (state.dataState === "seeded") return r.status === "active" && r.state === "seeded";
    return r.status === "active";
  });
  renderRecords();
}
async function bootCase(cfg) {
  state.workspace = cfg.workspace || "weyland";
  state.role = cfg.role || "admin";
  state.dataState = cfg.dataState || "seeded";
  state.slot = cfg.slot || "default";
  state.nav = "context";
  state.tab = "overview";
  state.query = "";
  $("search-input").value = "";
  $("modal-backdrop").classList.remove("open");
  $("chat-drawer").classList.remove("open");
  $("chat-log").textContent = "";
  $("toast").style.display = "none";
  $("toast").textContent = "";
  document.documentElement.dataset.theme = "dark";
  applyRoleUi();
  applyHeader();
  await loadRecords();
}
window.__spanaBoot = bootCase;
window.__spanaReset = async () => {
  $("toast").style.display = "none";
  $("toast").textContent = "";
  $("modal-backdrop").classList.remove("open");
  $("chat-drawer").classList.remove("open");
  $("search-input").value = "";
  state.query = "";
  state.nav = "context";
  state.tab = "overview";
  document.documentElement.dataset.theme = "dark";
  applyHeader();
};

for (const b of document.querySelectorAll(".nav-btn")) {
  b.onclick = () => { state.nav = b.dataset.nav; applyHeader(); };
}
for (const t of document.querySelectorAll(".tab")) {
  t.onclick = () => { state.tab = t.dataset.tab; applyHeader(); };
}
$("search-input").oninput = (e) => { state.query = e.target.value; renderRecords(); };
$("btn-theme").onclick = () => {
  document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
};
$("btn-add-context").onclick = () => {
  if ($("btn-add-context").disabled) return;
  $("input-ctx-title").value = "";
  $("modal-backdrop").classList.add("open");
  $("input-ctx-title").focus();
};
$("btn-cancel-modal").onclick = () => $("modal-backdrop").classList.remove("open");
$("btn-save-context").onclick = async () => {
  const title = $("input-ctx-title").value.trim() || "New brand context";
  const section = $("select-ctx-section").value;
  const res = await fetch("/api/contexts?slot=" + encodeURIComponent(state.slot), {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-role": state.role },
    body: JSON.stringify({
      workspace: state.workspace,
      state: state.dataState === "empty" ? "seeded" : state.dataState,
      section,
      title,
      sources: 1,
      status: state.dataState === "archived" ? "archived" : "active",
    }),
  });
  if (res.ok) {
    const created = await res.json();
    state.records = [created, ...state.records];
    $("modal-backdrop").classList.remove("open");
    renderRecords();
    showToast("Saved context: " + title);
  }
};
$("btn-ask-ai").onclick = () => { $("chat-drawer").classList.add("open"); $("chat-input").focus(); };
$("btn-close-chat").onclick = () => $("chat-drawer").classList.remove("open");
$("chat-form").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = $("chat-input").value.trim() || "Summarize brand context";
  $("chat-input").value = "";
  const log = $("chat-log");
  const u = document.createElement("div"); u.className = "bubble user"; u.textContent = prompt; log.appendChild(u);
  const a = document.createElement("div"); a.className = "bubble"; a.setAttribute("data-testid", "ai-response"); log.appendChild(a);
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: prompt }] }),
  });
  const text = await res.text();
  let assembled = "";
  let toolName = "";
  for (const line of text.split("\\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const ev = JSON.parse(line.slice(6));
      const d = ev.choices && ev.choices[0] && ev.choices[0].delta;
      if (d && d.content) assembled += d.content;
      if (d && d.tool_calls && d.tool_calls[0] && d.tool_calls[0].function) {
        toolName = d.tool_calls[0].function.name || "";
      }
    } catch {}
  }
  if (toolName) {
    const tc = document.createElement("div");
    tc.className = "tool-card";
    tc.setAttribute("data-testid", "ai-tool-card");
    tc.textContent = "Tool executed: " + toolName;
    log.insertBefore(tc, a);
  }
  a.textContent = assembled || "Context verified.";
  const cite = document.createElement("div");
  cite.className = "cite-badge";
  cite.setAttribute("data-testid", "ai-citation");
  cite.textContent = "Source: SQLite Brand Context";
  a.appendChild(cite);
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("modal-backdrop").classList.remove("open");
    $("chat-drawer").classList.remove("open");
  }
});

const sp = new URLSearchParams(location.search);
void bootCase({
  workspace: sp.get("workspace") || "weyland",
  role: sp.get("role") || "admin",
  dataState: sp.get("state") || "seeded",
  slot: sp.get("slot") || "default",
});
</script>
</body>
</html>`;
}

const APP_HTML = buildAppHtml();

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => done(""));
  });
}

function normalizeHeaders(raw: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(", ");
  }
  return out;
}

export async function startScaleMatrixServer() {
  const emulator = createApiEmulator({
    resources: {
      contexts: {
        path: "/api/contexts",
        seed: SEED_CONTEXTS,
        permissions: {
          create: ({ actor }) =>
            (actor && ROLE_CAN_WRITE.has(actor.role)) || { status: 403, error: "Read-only role" },
          update: ({ actor }) =>
            (actor && ROLE_CAN_WRITE.has(actor.role)) || { status: 403, error: "Read-only role" },
          delete: ({ actor }) =>
            (actor && ROLE_CAN_DELETE.has(actor.role)) || {
              status: 403,
              error: "Admin role required",
            },
        },
      },
    },
  });

  const aiChat = createAiChatEmulator({
    format: "openai",
    turns: [
      {
        match: /summar/i,
        content: "Brand context is aligned across active audiences and verified sources.",
        toolCalls: [{ name: "query_brand_context", arguments: { scope: "active" } }],
        citations: [{ id: "c1", title: "SQLite Brand Context", snippet: "Verified records" }],
        chunkSize: 32,
      },
    ],
    fallback: {
      content: "Verified workspace context and competitor citations.",
      toolCalls: [{ name: "lookup_context", arguments: { mode: "fast" } }],
      citations: [{ id: "c2", title: "Workspace Index" }],
      chunkSize: 32,
    },
  });

  emulator.mountAiChat("/api/chat", aiChat);

  const handleHttp = async (
    method: string,
    url: string,
    headers: Record<string, string>,
    bodyText: string,
  ): Promise<Response> => {
    if (url === "/" || url.startsWith("/?")) {
      return new Response(APP_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }
    return emulator.handleRequest({ method, url, headers, bodyText });
  };

  if (typeof Bun !== "undefined" && typeof Bun.serve === "function") {
    const bunServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const parsedUrl = new URL(req.url);
        const pathAndQuery = parsedUrl.pathname + parsedUrl.search;
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
        return handleHttp(req.method, pathAndQuery, headers, bodyText);
      },
    });
    return {
      url: `http://127.0.0.1:${bunServer.port}`,
      emulator,
      async close() {
        await bunServer.stop(true);
        await emulator.close();
      },
    };
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = req.url ?? "/";
      const bodyText = await readBody(req);
      const webRes = await handleHttp(
        req.method ?? "GET",
        url,
        normalizeHeaders(req.headers),
        bodyText,
      );
      const headers: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        headers[k] = v;
      });
      res.writeHead(webRes.status, headers);
      res.end(Buffer.from(await webRes.arrayBuffer()));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind scale-matrix server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    emulator,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await emulator.close();
    },
  };
}
