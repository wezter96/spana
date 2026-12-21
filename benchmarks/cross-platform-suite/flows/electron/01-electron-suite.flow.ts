import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const e01 = flow(
  "E01 Electron landing hero, i18n, and theme toggle",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("hero-title")).toHaveText("Hitta ditt nästa hem");
    await app.tap(tid("locale-toggle"));
    await expect(tid("hero-title")).toHaveText("Find your next home");
    await app.tap(tid("theme-toggle"));
    await expect(tid("theme-toggle")).toHaveText("dark");
  },
);

export const e02 = flow(
  "E02 Electron listings search, multi-filter, and drawer",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/listings`);
    await expect(tid("result-count")).toHaveText("40 homes");
    await app.fill(tid("search-input"), "Södermalm");
    await expect(tid("result-count")).toHaveText("3 homes");
    await app.tap(tid("open-home-1"));
    await expect(tid("detail-drawer")).toBeVisible();
    await app.tap(tid("fav-toggle"));
    await expect(tid("fav-toggle")).toHaveText("Saved");
  },
);

export const e03 = flow(
  "E03 Electron auth login, dashboard, and logout",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/login`);
    await app.fill(tid("login-email"), "ada@sokhem.se");
    await app.fill(tid("login-password"), "secret123");
    await app.tap(tid("login-submit"));
    await expect(tid("dashboard-heading")).toHaveText("Welcome, Ada");
    await app.tap(tid("logout-btn"));
    await expect(tid("login-heading")).toBeVisible();
  },
);

export const e04 = flow(
  "E04 Electron 3-step application wizard submission",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/wizard`);
    await app.fill(tid("wiz-name"), "Ada Lovelace");
    await app.fill(tid("wiz-email"), "ada@sokhem.se");
    await app.tap(tid("wiz-next-1"));
    await app.fill(tid("wiz-income"), "850000");
    await app.selectOption(tid("wiz-tier"), "priority");
    await app.tap(tid("wiz-next-2"));
    await app.tap(tid("wiz-terms"));
    await app.tap(tid("wiz-submit"));
    await expect(tid("wizard-complete")).toHaveText("Application Submitted");
  },
);

export const e05 = flow(
  "E05 Electron workspace CRUD and delete confirmation",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.fill(tid("new-card-input"), "Desktop review task");
    await app.tap(tid("add-card-btn"));
    await expect(tid("card-title-c4")).toHaveText("Desktop review task");
    await app.tap(tid("delete-c4"));
    await app.tap(tid("confirm-delete-btn"));
    await expect(tid("card-c4")).not.toBeVisible();
  },
);

export const e06 = flow(
  "E06 Electron scrollable fixed modal saves checklist",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.tap(tid("open-modal-btn"));
    await expect(tid("fixed-modal")).toBeVisible();
    await app.evaluate(
      'document.querySelector(\'[data-testid="modal-deep-check"]\')?.scrollIntoView({ block: "center" })',
    );
    await app.tap(tid("modal-deep-check"));
    await app.tap(tid("modal-save-btn"));
    await expect(tid("modal-saved-badge")).toHaveText("Checklist saved");
  },
);

export const e07 = flow(
  "E07 Electron async stats, typeahead, and SSE live feed",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await expect(tid("stats-box")).toContainText("Active: 40");
    await app.fill(tid("city-typeahead"), "gö");
    await app.tap(tid("pick-Göteborg"));
    await expect(tid("selected-city")).toHaveText("Göteborg");
    await expect(tid("sse-last")).toContainText("New listing alert #");
  },
);

export const e08 = flow(
  "E08 Electron animated slide panel confirmation",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/async`);
    await app.tap(tid("open-panel-btn"));
    await app.tap(tid("panel-confirm-btn"));
    await expect(tid("panel-status")).toHaveText("Panel confirmed");
  },
);

export const e09 = flow(
  "E09 Electron embedded calculator iframe, presets, and table sort",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/embed`);
    const localFrame = app.frame({ css: "#calc-local" });
    await localFrame.fill(tid("calc-loan"), "4000000");
    await localFrame.fill(tid("calc-rate"), "4.5");
    await localFrame.tap(tid("calc-btn"));
    await localFrame.expect(tid("calc-out")).toHaveText("15000 kr/mo");
    await app.tap(tid("preset-mobile"));
    await expect(tid("preset-active")).toHaveText("mobile");
    await app.tap(tid("sort-rate"));
    const firstDesc = await app.evaluate<string>(
      'document.querySelector(\'[data-testid="rate-tbody"] tr td:last-child\')?.textContent ?? ""',
    );
    if (firstDesc !== "3.8%") throw new Error(`expected 3.8% first, got ${firstDesc}`);
  },
);

export const e10 = flow(
  "E10 Electron settings tabs and preferences save",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/settings`);
    await app.tap(tid("tab-alerts"));
    await app.tap(tid("pref-sms"));
    await app.tap(tid("save-prefs"));
    await expect(tid("toast")).toHaveText("Preferences saved");
  },
);

export default [e01, e02, e03, e04, e05, e06, e07, e08, e09, e10];
