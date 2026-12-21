import { openClean, tid, waitContains, waitText } from "../web/_helpers.mjs";

describe("Electron Desktop Suite (10 flows)", () => {
  it("E01 Electron landing hero, i18n, and theme toggle", async () => {
    await openClean("/");
    await waitText(tid("hero-title"), "Hitta ditt nästa hem");
    await $(tid("locale-toggle")).click();
    await waitText(tid("hero-title"), "Find your next home");
    await $(tid("theme-toggle")).click();
    await waitText(tid("theme-toggle"), "dark");
  });

  it("E02 Electron listings search, multi-filter, and drawer", async () => {
    await openClean("/listings");
    await waitText(tid("result-count"), "40 homes");
    await $(tid("search-input")).setValue("Södermalm");
    await waitText(tid("result-count"), "3 homes");
    await $(tid("open-home-1")).click();
    await $(tid("detail-drawer")).waitForDisplayed();
    await $(tid("fav-toggle")).click();
    await waitText(tid("fav-toggle"), "Saved");
  });

  it("E03 Electron auth login, dashboard, and logout", async () => {
    await openClean("/login");
    await $(tid("login-email")).setValue("ada@sokhem.se");
    await $(tid("login-password")).setValue("secret123");
    await $(tid("login-submit")).click();
    await waitText(tid("dashboard-heading"), "Welcome, Ada");
    await $(tid("logout-btn")).click();
    await $(tid("login-heading")).waitForDisplayed();
  });

  it("E04 Electron 3-step application wizard submission", async () => {
    await openClean("/wizard");
    await $(tid("wiz-name")).setValue("Ada Lovelace");
    await $(tid("wiz-email")).setValue("ada@sokhem.se");
    await $(tid("wiz-next-1")).click();
    await $(tid("wiz-income")).setValue("850000");
    await $(tid("wiz-tier")).selectByAttribute("value", "priority");
    await $(tid("wiz-next-2")).click();
    await $(tid("wiz-terms")).click();
    await $(tid("wiz-submit")).click();
    await waitText(tid("wizard-complete"), "Application Submitted");
  });

  it("E05 Electron workspace CRUD and delete confirmation", async () => {
    await openClean("/workspace");
    await $(tid("new-card-input")).setValue("Desktop review task");
    await $(tid("add-card-btn")).click();
    await waitText(tid("card-title-c4"), "Desktop review task");
    await $(tid("delete-c4")).click();
    await $(tid("confirm-delete-btn")).click();
    await $(tid("card-c4")).waitForDisplayed({ reverse: true });
  });

  it("E06 Electron scrollable fixed modal saves checklist", async () => {
    await openClean("/workspace");
    await $(tid("open-modal-btn")).click();
    await $(tid("fixed-modal")).waitForDisplayed();
    const cb = await $(tid("modal-deep-check"));
    await cb.scrollIntoView();
    await cb.click();
    await $(tid("modal-save-btn")).click();
    await waitText(tid("modal-saved-badge"), "Checklist saved");
  });

  it("E07 Electron async stats, typeahead, and SSE live feed", async () => {
    await openClean("/async");
    await waitContains(tid("stats-box"), "Active: 40");
    await $(tid("city-typeahead")).setValue("gö");
    await $(tid("pick-Göteborg")).click();
    await waitText(tid("selected-city"), "Göteborg");
    await waitContains(tid("sse-last"), "New listing alert #");
  });

  it("E08 Electron animated slide panel confirmation", async () => {
    await openClean("/async");
    await $(tid("open-panel-btn")).click();
    const btn = await $(tid("panel-confirm-btn"));
    await btn.waitForClickable();
    await btn.click();
    await waitText(tid("panel-status"), "Panel confirmed");
  });

  it("E09 Electron embedded calculator iframe, presets, and table sort", async () => {
    await openClean("/embed");
    const f1 = await $("#calc-local");
    await f1.waitForExist();
    await browser.switchFrame(f1);
    await $(tid("calc-loan")).setValue("4000000");
    await $(tid("calc-rate")).setValue("4.5");
    await $(tid("calc-btn")).click();
    await waitText(tid("calc-out"), "15000 kr/mo");
    await browser.switchFrame(null);
    await $(tid("preset-mobile")).click();
    await waitText(tid("preset-active"), "mobile");
    await $(tid("sort-rate")).click();
    await waitText('[data-testid="rate-tbody"] tr:first-child td:last-child', "3.8%");
  });

  it("E10 Electron settings tabs and preferences save", async () => {
    await openClean("/settings");
    await $(tid("tab-alerts")).click();
    await $(tid("pref-sms")).click();
    await $(tid("save-prefs")).click();
    await waitText(tid("toast"), "Preferences saved");
  });
});
