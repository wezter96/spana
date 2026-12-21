import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("08.1 Settings tablist switches panels", async ({ app, screen }) => {
  await app.open("/settings");
  await expect(screen.getByTestId("panel-account")).toBeVisible();
  await screen.getByTestId("tab-alerts").click();
  await expect(screen.getByTestId("panel-alerts")).toBeVisible();
  await screen.getByTestId("tab-billing").click();
  await expect(screen.getByTestId("panel-billing")).toBeVisible();
});

test("08.2 Settings alerts preferences toggle and save", async ({ app, screen }) => {
  await app.open("/settings");
  await screen.getByTestId("tab-alerts").click();
  await screen.getByTestId("pref-sms").click();
  await screen.getByTestId("save-prefs").click();
  await expect(screen.getByTestId("toast")).toHaveText("Preferences saved");
});

test("08.3 Mobile menu drawer opens and navigates to listings", async ({ app, screen }) => {
  await app.open("/");
  await screen.getByTestId("mobile-menu-btn").click();
  await expect(screen.getByTestId("mobile-drawer")).toBeVisible();
  await screen.getByTestId("drawer-listings").click();
  await expect(screen.getByTestId("listings-heading")).toHaveText("Bostäder");
});

test("08.4 Cross-flow isolation preserves clean defaults", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByTestId("locale-toggle")).toHaveText("SV");
  await expect(screen.getByTestId("theme-toggle")).toHaveText("light");
  await screen.getByTestId("nav-workspace").click();
  await expect(screen.getByTestId("card-c1")).toBeVisible();
  await expect(screen.getByTestId("card-c4")).not.toBeVisible();
});

test("08.5 Deep link route transitions across workspace and home", async ({ app, screen }) => {
  await app.open("/settings");
  await expect(screen.getByTestId("settings-heading")).toHaveText("Settings");
  await screen.getByTestId("nav-workspace").click();
  await expect(screen.getByTestId("workspace-heading")).toHaveText("Workspace");
  await screen.getByTestId("brand-logo").click();
  await expect(screen.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
});
