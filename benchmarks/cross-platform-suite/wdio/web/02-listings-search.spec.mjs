import assert from "node:assert/strict";
import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("02 Listings Search", () => {
  it("02.1 Listings page renders 40 homes and filters by area", async () => {
    await openClean("/listings");
    await waitText(tid("result-count"), "40 homes");
    await $(tid("search-input")).setValue("Södermalm");
    await waitText(tid("result-count"), "3 homes");
  });

  it("02.2 Multi-filter by rooms and property type", async () => {
    await openClean("/listings");
    await $(tid("rooms-select")).selectByAttribute("value", "4");
    await $(tid("type-select")).selectByAttribute("value", "Villa");
    await waitText(tid("result-count"), "5 homes");
  });

  it("02.3 Empty search state and reset filters", async () => {
    await openClean("/listings");
    await $(tid("search-input")).setValue("NonexistentPlaceXYZ");
    await $(tid("empty-state")).waitForDisplayed();
    await $(tid("reset-filters")).click();
    await waitText(tid("result-count"), "40 homes");
  });

  it("02.4 Sort selector reorders listings by price", async () => {
    await openClean("/listings");
    await $(tid("sort-select")).selectByAttribute("value", "price-asc");
    const ascFirst = await $(tid("listing-title")).getText();
    await $(tid("sort-select")).selectByAttribute("value", "price-desc");
    const descFirst = await $(tid("listing-title")).getText();
    assert.ok(ascFirst && descFirst && ascFirst !== descFirst);
  });

  it("02.5 Listing detail drawer and favorite toggle", async () => {
    await openClean("/listings");
    await $(tid("open-home-1")).click();
    await $(tid("detail-drawer")).waitForDisplayed();
    await waitContains(tid("drawer-title"), "Södermalm");
    await $(tid("fav-toggle")).click();
    await waitText(tid("fav-toggle"), "Saved");
    await $(tid("close-drawer")).click();
    await $(tid("detail-drawer")).waitForDisplayed({ reverse: true });
  });
});
