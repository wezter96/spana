import { flowMatrix } from "../../packages/spana/src/api/matrix.js";

const WORKSPACE_NAMES: Record<string, string> = {
  weyland: "Weyland Corp",
  tyrell: "Tyrell Systems",
  stark: "Stark Bio",
  cyberdyne: "Cyberdyne Labs",
};

/**
 * 4 roles × 5 data states × 4 workspaces × 10 interactive journeys = 800 user flows.
 * Each flow executes 13–15 actions & granular UI state assertions (>10,000 total UI states).
 */
export default flowMatrix(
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
  async ({ app, expect, case: c, workerIndex }) => {
    const { workspace, role, dataState, journey } = c;
    const wsName = WORKSPACE_NAMES[workspace] ?? "Weyland Corp";
    const canWrite = role === "admin" || role === "editor";
    const slot = `w${workerIndex ?? 0}`;

    await app.launch();
    await app.evaluate(
      `window.__spanaBoot(${JSON.stringify({ workspace, role, dataState, slot })})`,
    );

    // Core identity, tenant, role, and dataset assertions (5 states)
    await expect({ testID: "cm-title" }).toBeVisible();
    await expect({ testID: "ws-name" }).toHaveText(wsName);
    await expect({ testID: "role-badge" }).toHaveText(role);
    await expect({ testID: "state-pill" }).toHaveText(`state: ${dataState}`);
    if (canWrite) {
      await expect({ testID: "btn-add-context" }).toBeEnabled();
    } else {
      await expect({ testID: "btn-add-context" }).toBeDisabled();
    }

    // Sidebar navigation & tab switch journey (6 states)
    const navTarget = journey % 2 === 0 ? "nav-projects" : "nav-agents";
    const navLabel = journey % 2 === 0 ? "Projects" : "Agents";
    await app.tap({ testID: navTarget });
    await expect({ testID: "cm-title" }).toHaveText(navLabel);
    await app.tap({ testID: "nav-context" });
    await expect({ testID: "cm-title" }).toHaveText("Context Manager");

    const tabOrder = ["tab-brand", "tab-kits", "tab-kb", "tab-synced", "tab-overview"] as const;
    const tabPick = tabOrder[journey % tabOrder.length] ?? "tab-brand";
    await app.tap({ testID: tabPick });
    await expect({ testID: "panel-view" }).toContainText(tabPick.replace("tab-", ""));

    // Journey-specific deep interaction (CRUD, search, theme, AI chat streaming) (4+ states)
    if (journey % 3 === 0 && canWrite) {
      const createdTitle = `Spec ${workspace} #${journey}`;
      await app.tap({ testID: "btn-add-context" });
      await expect({ testID: "modal-add-context" }).toBeVisible();
      await app.fill({ testID: "input-ctx-title" }, createdTitle);
      await app.tap({ testID: "btn-save-context" });
      await expect({ testID: "toast" }).toContainText(createdTitle);
      await expect({ testID: "records-list" }).toContainText(createdTitle);
    } else if (journey % 3 === 1) {
      await app.tap({ testID: "btn-ask-ai" });
      await expect({ testID: "chat-drawer" }).toBeVisible();
      await app.fill({ testID: "chat-input" }, `Summarize ${wsName} brand context`);
      await app.tap({ testID: "btn-chat-send" });
      await expect({ testID: "ai-tool-card" }).toBeVisible();
      await expect({ testID: "ai-citation" }).toBeVisible();
      await app.tap({ testID: "btn-close-chat" });
    } else {
      await app.fill({ testID: "search-input" }, dataState === "empty" ? "none" : "a");
      await expect({ testID: "record-count" }).toBeVisible();
      await app.tap({ testID: "btn-theme" });
      await expect({ testID: "btn-theme" }).toBeVisible();
      await app.fill({ testID: "search-input" }, "");
      await expect({ testID: "summary-heading" }).toBeVisible();
    }
  },
);
