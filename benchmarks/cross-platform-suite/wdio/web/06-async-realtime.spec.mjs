import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("06 Async & Realtime", () => {
  it("06.1 Async delayed stats load into stats box", async () => {
    await openClean("/async");
    await waitContains(tid("stats-box"), "Active: 40");
    await waitContains(tid("stats-box"), "4,950,000 kr");
  });

  it("06.2 City typeahead filters suggestions and picks item", async () => {
    await openClean("/async");
    await $(tid("city-typeahead")).setValue("gö");
    await $(tid("city-suggestions")).waitForDisplayed();
    await $(tid("pick-Göteborg")).click();
    await waitText(tid("selected-city"), "Göteborg");
  });

  it("06.3 Live SSE stream delivers listing alert", async () => {
    await openClean("/async");
    await waitContains(tid("sse-last"), "New listing alert #");
  });

  it("06.4 Animated slide panel opens and confirms action", async () => {
    await openClean("/async");
    await $(tid("open-panel-btn")).click();
    const btn = await $(tid("panel-confirm-btn"));
    await btn.waitForClickable();
    await btn.click();
    await waitText(tid("panel-status"), "Panel confirmed");
  });

  it("06.5 Multi-route navigation via header links", async () => {
    await openClean("/");
    await $(tid("nav-listings")).click();
    await waitText(tid("listings-heading"), "Bostäder");
    await $(tid("nav-knowledge")).click();
    await waitText(tid("knowledge-heading"), "Kunskapsbank");
    await $(tid("nav-settings")).click();
    await waitText(tid("settings-heading"), "Settings");
  });
});
