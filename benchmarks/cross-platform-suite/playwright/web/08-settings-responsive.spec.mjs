import { expect, test } from "@playwright/test";

test("08.1 Settings tablist switches panels", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByTestId("panel-account")).toBeVisible();
  await page.getByTestId("tab-alerts").click();
  await expect(page.getByTestId("panel-alerts")).toBeVisible();
  await page.getByTestId("tab-billing").click();
  await expect(page.getByTestId("panel-billing")).toBeVisible();
});

test("08.2 Settings alerts preferences toggle and save", async ({ page }) => {
  await page.goto("/settings");
  await page.getByTestId("tab-alerts").click();
  await page.getByTestId("pref-sms").click();
  await page.getByTestId("save-prefs").click();
  await expect(page.getByTestId("toast")).toHaveText("Preferences saved");
});

test("08.3 Mobile menu drawer opens and navigates to listings", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("mobile-menu-btn").click();
  await expect(page.getByTestId("mobile-drawer")).toBeVisible();
  await page.getByTestId("drawer-listings").click();
  await expect(page.getByTestId("listings-heading")).toHaveText("Bostäder");
});

test("08.4 Cross-flow isolation preserves clean defaults", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("locale-toggle")).toHaveText("SV");
  await expect(page.getByTestId("theme-toggle")).toHaveText("light");
  await page.getByTestId("nav-workspace").click();
  await expect(page.getByTestId("card-c1")).toBeVisible();
  await expect(page.getByTestId("card-c4")).not.toBeVisible();
});

test("08.5 Deep link route transitions across workspace and home", async ({ page }) => {
  await page.goto("/settings");
  await expect(page.getByTestId("settings-heading")).toHaveText("Settings");
  await page.getByTestId("nav-workspace").click();
  await expect(page.getByTestId("workspace-heading")).toHaveText("Workspace");
  await page.getByTestId("brand-logo").click();
  await expect(page.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
});
