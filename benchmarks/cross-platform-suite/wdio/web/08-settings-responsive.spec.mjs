import { openClean, tid, waitText } from "./_helpers.mjs";

describe("08 Settings & Responsive", () => {
  it("08.1 Settings tablist switches panels", async () => {
    await openClean("/settings");
    await $(tid("panel-account")).waitForDisplayed();
    await $(tid("tab-alerts")).click();
    await $(tid("panel-alerts")).waitForDisplayed();
    await $(tid("tab-billing")).click();
    await $(tid("panel-billing")).waitForDisplayed();
  });

  it("08.2 Settings alerts preferences toggle and save", async () => {
    await openClean("/settings");
    await $(tid("tab-alerts")).click();
    await $(tid("pref-sms")).click();
    await $(tid("save-prefs")).click();
    await waitText(tid("toast"), "Preferences saved");
  });

  it("08.3 Mobile menu drawer opens and navigates to listings", async () => {
    await openClean("/");
    await $(tid("mobile-menu-btn")).click();
    await $(tid("mobile-drawer")).waitForDisplayed();
    await $(tid("drawer-listings")).click();
    await waitText(tid("listings-heading"), "Bostäder");
  });

  it("08.4 Cross-flow isolation preserves clean defaults", async () => {
    await openClean("/");
    await waitText(tid("locale-toggle"), "SV");
    await waitText(tid("theme-toggle"), "light");
    await $(tid("nav-workspace")).click();
    await $(tid("card-c1")).waitForDisplayed();
    await $(tid("card-c4")).waitForDisplayed({ reverse: true });
  });

  it("08.5 Deep link route transitions across workspace and home", async () => {
    await openClean("/settings");
    await waitText(tid("settings-heading"), "Settings");
    await $(tid("nav-workspace")).click();
    await waitText(tid("workspace-heading"), "Workspace");
    await $(tid("brand-logo")).click();
    await waitText(tid("hero-title"), "Hitta ditt nästa hem");
  });
});
