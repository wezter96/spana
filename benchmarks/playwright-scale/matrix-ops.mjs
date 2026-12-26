// The same 800 cases and the same steps as ../scale-matrix/scale-matrix.flow.ts.
const WORKSPACES = {
  weyland: "Weyland Corp",
  tyrell: "Tyrell Systems",
  stark: "Stark Bio",
  cyberdyne: "Cyberdyne Labs",
};
const ROLES = ["admin", "editor", "analyst", "viewer"];
const DATA_STATES = ["empty", "seeded", "populated", "enterprise", "archived"];
const TABS = ["tab-brand", "tab-kits", "tab-kb", "tab-synced", "tab-overview"];

export function matrixCases() {
  const cases = [];
  for (const workspace of Object.keys(WORKSPACES))
    for (const role of ROLES)
      for (const dataState of DATA_STATES)
        for (let journey = 0; journey < 10; journey++)
          cases.push({
            workspace,
            role,
            dataState,
            journey,
            name: `CM #${String(cases.length).padStart(3, "0")} [${workspace}/${role}/${dataState}/j${journey}]`,
          });
  return cases;
}

const tap = (id) => ({ op: "tap", id });
const fill = (id, text) => ({ op: "fill", id, text });
const visible = (id) => ({ op: "visible", id });
const text = (id, value) => ({ op: "text", id, text: value });
const contains = (id, value) => ({ op: "contains", id, text: value });

export function buildOps({ workspace, role, dataState, journey }, slot) {
  const wsName = WORKSPACES[workspace];
  const canWrite = role === "admin" || role === "editor";
  const even = journey % 2 === 0;
  const tab = TABS[journey % TABS.length];
  const ops = [
    { op: "boot", config: { workspace, role, dataState, slot } },
    visible("cm-title"),
    text("ws-name", wsName),
    text("role-badge", role),
    text("state-pill", `state: ${dataState}`),
    { op: canWrite ? "enabled" : "disabled", id: "btn-add-context" },
    tap(even ? "nav-projects" : "nav-agents"),
    text("cm-title", even ? "Projects" : "Agents"),
    tap("nav-context"),
    text("cm-title", "Context Manager"),
    tap(tab),
    contains("panel-view", tab.replace("tab-", "")),
  ];
  if (journey % 3 === 0 && canWrite) {
    const title = `Spec ${workspace} #${journey}`;
    ops.push(
      tap("btn-add-context"),
      visible("modal-add-context"),
      fill("input-ctx-title", title),
      tap("btn-save-context"),
      contains("toast", title),
      contains("records-list", title),
    );
  } else if (journey % 3 === 1) {
    ops.push(
      tap("btn-ask-ai"),
      visible("chat-drawer"),
      fill("chat-input", `Summarize ${wsName} brand context`),
      tap("btn-chat-send"),
      visible("ai-tool-card"),
      visible("ai-citation"),
      tap("btn-close-chat"),
    );
  } else {
    ops.push(
      fill("search-input", dataState === "empty" ? "none" : "a"),
      visible("record-count"),
      tap("btn-theme"),
      visible("btn-theme"),
      fill("search-input", ""),
      visible("summary-heading"),
    );
  }
  return ops;
}
