import { flowMatrix } from "../../packages/spana/src/api/matrix.js";
import type { BatchStepOp } from "../../packages/spana/src/channels/dom-channel.js";

const WORKSPACE_NAMES: Record<string, string> = {
  weyland: "Weyland Corp",
  tyrell: "Tyrell Systems",
  stark: "Stark Bio",
  cyberdyne: "Cyberdyne Labs",
};

/**
 * FTLC-native compiled batch variant of the 800-flow / 14,640-op matrix:
 * 4 workspaces × 4 roles × 5 data states × 10 journeys, hitting the real SQLite CRUD/RBAC
 * API emulator and OpenAI SSE AI chat emulator.
 *
 * Uses `flowMatrix.batch()` so Spana hands the static op list straight to `spana-ftlc cdp-batch`
 * when available, and falls back transparently to `app.batch()` on the JS/TS runner otherwise.
 */
export default flowMatrix.batch(
  "Context Manager",
  {
    axes: {
      workspace: ["weyland", "tyrell", "stark", "cyberdyne"] as const,
      role: ["admin", "editor", "analyst", "viewer"] as const,
      dataState: ["empty", "seeded", "populated", "enterprise", "archived"] as const,
      journey: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const,
    },
    affinityBy: "workspace",
    caseName: (c, idx) =>
      `CM #${String(idx).padStart(3, "0")} [${c.workspace}/${c.role}/${c.dataState}/j${c.journey}]`,
  },
  ({ case: c, caseIndex }) => {
    const { workspace, role, dataState, journey } = c;
    const wsName = WORKSPACE_NAMES[workspace] ?? "Weyland Corp";
    const canWrite = role === "admin" || role === "editor";
    const slot = `f${caseIndex}`;
    const navTarget = journey % 2 === 0 ? "nav-projects" : "nav-agents";
    const navLabel = journey % 2 === 0 ? "Projects" : "Agents";
    const tabOrder = ["tab-brand", "tab-kits", "tab-kb", "tab-synced", "tab-overview"] as const;
    const tabPick = tabOrder[journey % tabOrder.length] ?? "tab-brand";

    const ops: BatchStepOp[] = [
      {
        op: "evaluate",
        label: "bootCase",
        expr: `window.__spanaBoot(${JSON.stringify({ workspace, role, dataState, slot })})`,
      },
      { op: "expectVisible", selector: { testID: "cm-title" } },
      { op: "expectText", selector: { testID: "ws-name" }, text: wsName, exact: true },
      { op: "expectText", selector: { testID: "role-badge" }, text: role, exact: true },
      {
        op: "expectText",
        selector: { testID: "state-pill" },
        text: `state: ${dataState}`,
        exact: true,
      },
      canWrite
        ? { op: "expectEnabled", selector: { testID: "btn-add-context" } }
        : { op: "expectDisabled", selector: { testID: "btn-add-context" } },
      { op: "tap", selector: { testID: navTarget } },
      { op: "expectText", selector: { testID: "cm-title" }, text: navLabel, exact: true },
      { op: "tap", selector: { testID: "nav-context" } },
      { op: "expectText", selector: { testID: "cm-title" }, text: "Context Manager", exact: true },
      { op: "tap", selector: { testID: tabPick } },
      {
        op: "expectText",
        selector: { testID: "panel-view" },
        text: tabPick.replace("tab-", ""),
        exact: false,
      },
    ];

    if (journey % 3 === 0 && canWrite) {
      const createdTitle = `Spec ${workspace} #${journey}`;
      ops.push(
        { op: "tap", selector: { testID: "btn-add-context" } },
        { op: "expectVisible", selector: { testID: "modal-add-context" } },
        { op: "fill", selector: { testID: "input-ctx-title" }, text: createdTitle },
        { op: "tap", selector: { testID: "btn-save-context" } },
        { op: "expectText", selector: { testID: "toast" }, text: createdTitle, exact: false },
        {
          op: "expectText",
          selector: { testID: "records-list" },
          text: createdTitle,
          exact: false,
        },
      );
    } else if (journey % 3 === 1) {
      ops.push(
        { op: "tap", selector: { testID: "btn-ask-ai" } },
        { op: "expectVisible", selector: { testID: "chat-drawer" } },
        {
          op: "fill",
          selector: { testID: "chat-input" },
          text: `Summarize ${wsName} brand context`,
        },
        { op: "tap", selector: { testID: "btn-chat-send" } },
        { op: "expectVisible", selector: { testID: "ai-tool-card" } },
        { op: "expectVisible", selector: { testID: "ai-citation" } },
        { op: "tap", selector: { testID: "btn-close-chat" } },
      );
    } else {
      ops.push(
        {
          op: "fill",
          selector: { testID: "search-input" },
          text: dataState === "empty" ? "none" : "a",
        },
        { op: "expectVisible", selector: { testID: "record-count" } },
        { op: "tap", selector: { testID: "btn-theme" } },
        { op: "expectVisible", selector: { testID: "btn-theme" } },
        { op: "fill", selector: { testID: "search-input" }, text: "" },
        { op: "expectVisible", selector: { testID: "summary-heading" } },
      );
    }

    return ops;
  },
);
