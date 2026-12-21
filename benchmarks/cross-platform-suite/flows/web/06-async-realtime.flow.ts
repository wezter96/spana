import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w06_01 = flow(
  "06.1 Async delayed stats load into stats box",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await expect(tid("stats-box")).toContainText("Active: 40");
    await expect(tid("stats-box")).toContainText("4,950,000 kr");
  },
);

export const w06_02 = flow(
  "06.2 City typeahead filters suggestions and picks item",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await app.fill(tid("city-typeahead"), "gö");
    await expect(tid("city-suggestions")).toBeVisible();
    await app.tap(tid("pick-Göteborg"));
    await expect(tid("selected-city")).toHaveText("Göteborg");
  },
);

export const w06_03 = flow(
  "06.3 Live SSE stream delivers listing alert",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await expect(tid("sse-last")).toContainText("New listing alert #");
  },
);

export const w06_04 = flow(
  "06.4 Animated slide panel opens and confirms action",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await app.tap(tid("open-panel-btn"));
    await app.tap(tid("panel-confirm-btn"));
    await expect(tid("panel-status")).toHaveText("Panel confirmed");
  },
);

export const w06_05 = flow(
  "06.5 Multi-route navigation via header links",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await app.tap(tid("nav-listings"));
    await expect(tid("listings-heading")).toHaveText("Bostäder");
    await app.tap(tid("nav-knowledge"));
    await expect(tid("knowledge-heading")).toHaveText("Kunskapsbank");
    await app.tap(tid("nav-settings"));
    await expect(tid("settings-heading")).toHaveText("Settings");
  },
);

export default [w06_01, w06_02, w06_03, w06_04, w06_05];
