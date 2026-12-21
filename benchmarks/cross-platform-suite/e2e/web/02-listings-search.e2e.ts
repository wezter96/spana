import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("02.1 Listings page renders 40 homes and filters by area", async ({ app, screen }) => {
  await app.open("/listings");
  await expect(screen.getByTestId("result-count")).toHaveText("40 homes");
  await screen.getByTestId("search-input").fill("Södermalm");
  await expect(screen.getByTestId("result-count")).toHaveText("3 homes");
});

// e2e's selectOption("x") matches the label only; Playwright's matches value or label, so pass { value }.
test("02.2 Multi-filter by rooms and property type", async ({ app, screen }) => {
  await app.open("/listings");
  await screen.getByTestId("rooms-select").selectOption({ value: "4" });
  await screen.getByTestId("type-select").selectOption({ value: "Villa" });
  await expect(screen.getByTestId("result-count")).toHaveText("5 homes");
});

test("02.3 Empty search state and reset filters", async ({ app, screen }) => {
  await app.open("/listings");
  await screen.getByTestId("search-input").fill("NonexistentPlaceXYZ");
  await expect(screen.getByTestId("empty-state")).toBeVisible();
  await screen.getByTestId("reset-filters").click();
  await expect(screen.getByTestId("result-count")).toHaveText("40 homes");
});

test("02.4 Sort selector reorders listings by price", async ({ app, screen }) => {
  await app.open("/listings");
  await screen.getByTestId("sort-select").selectOption({ value: "price-asc" });
  const ascFirst = await screen.getByTestId("listing-title").first().textContent();
  await screen.getByTestId("sort-select").selectOption({ value: "price-desc" });
  const descFirst = await screen.getByTestId("listing-title").first().textContent();
  expect(ascFirst).toBeTruthy();
  expect(descFirst).toBeTruthy();
  expect(ascFirst).not.toBe(descFirst);
});

test("02.5 Listing detail drawer and favorite toggle", async ({ app, screen }) => {
  await app.open("/listings");
  await screen.getByTestId("open-home-1").click();
  await expect(screen.getByTestId("detail-drawer")).toBeVisible();
  await expect(screen.getByTestId("drawer-title")).toContainText("Södermalm");
  await screen.getByTestId("fav-toggle").click();
  await expect(screen.getByTestId("fav-toggle")).toHaveText("Saved");
  await screen.getByTestId("close-drawer").click();
  await expect(screen.getByTestId("detail-drawer")).not.toBeVisible();
});
