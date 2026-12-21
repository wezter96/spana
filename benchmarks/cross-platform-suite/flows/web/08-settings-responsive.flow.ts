import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w08_01 = flow("08.1 Settings tablist switches panels", async ({ app, expect }) => {
  await app.openLink(`${BASE}/settings`);
  await expect(tid("panel-account")).toBeVisible();
  await app.tap(tid("tab-alerts"));
  await expect(tid("panel-alerts")).toBeVisible();
  await app.tap(tid("tab-billing"));
  await expect(tid("panel-billing")).toBeVisible();
});

export const w08_02 = flow(
  "08.2 Settings alerts preferences toggle and save",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/settings`);
    await app.tap(tid("tab-alerts"));
    await app.tap(tid("pref-sms"));
    await app.tap(tid("save-prefs"));
    await expect(tid("toast")).toHaveText("Preferences saved");
  },
);

export const w08_03 = flow(
  "08.3 Mobile menu drawer opens and navigates to listings",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await app.tap(tid("mobile-menu-btn"));
    await expect(tid("mobile-drawer")).toBeVisible();
    await app.tap(tid("drawer-listings"));
    await expect(tid("listings-heading")).toHaveText("Bostäder");
  },
);

export const w08_04 = flow(
  "08.4 Cross-flow isolation preserves clean defaults",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("locale-toggle")).toHaveText("SV");
    await expect(tid("theme-toggle")).toHaveText("light");
    await app.tap(tid("nav-workspace"));
    await expect(tid("card-c1")).toBeVisible();
    await expect(tid("card-c4")).not.toBeVisible();
  },
);

export const w08_05 = flow(
  "08.5 Deep link route transitions across workspace and home",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/settings`);
    await expect(tid("settings-heading")).toHaveText("Settings");
    await app.tap(tid("nav-workspace"));
    await expect(tid("workspace-heading")).toHaveText("Workspace");
    await app.tap(tid("brand-logo"));
    await expect(tid("hero-title")).toHaveText("Hitta ditt nästa hem");
  },
);

export default [w08_01, w08_02, w08_03, w08_04, w08_05];
