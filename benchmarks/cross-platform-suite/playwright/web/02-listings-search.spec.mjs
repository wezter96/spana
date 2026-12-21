import { expect, test } from "@playwright/test";

test("02.1 Listings page renders 40 homes and filters by area", async ({ page }) => {
  await page.goto("/listings");
  await expect(page.getByTestId("result-count")).toHaveText("40 homes");
  await page.getByTestId("search-input").fill("Södermalm");
  await expect(page.getByTestId("result-count")).toHaveText("3 homes");
});

test("02.2 Multi-filter by rooms and property type", async ({ page }) => {
  await page.goto("/listings");
  await page.getByTestId("rooms-select").selectOption("4");
  await page.getByTestId("type-select").selectOption("Villa");
  await expect(page.getByTestId("result-count")).toHaveText("5 homes");
});

test("02.3 Empty search state and reset filters", async ({ page }) => {
  await page.goto("/listings");
  await page.getByTestId("search-input").fill("NonexistentPlaceXYZ");
  await expect(page.getByTestId("empty-state")).toBeVisible();
  await page.getByTestId("reset-filters").click();
  await expect(page.getByTestId("result-count")).toHaveText("40 homes");
});

test("02.4 Sort selector reorders listings by price", async ({ page }) => {
  await page.goto("/listings");
  await page.getByTestId("sort-select").selectOption("price-asc");
  const ascFirst = await page.getByTestId("listing-title").first().textContent();
  await page.getByTestId("sort-select").selectOption("price-desc");
  const descFirst = await page.getByTestId("listing-title").first().textContent();
  expect(ascFirst).toBeTruthy();
  expect(descFirst).toBeTruthy();
  expect(ascFirst).not.toBe(descFirst);
});

test("02.5 Listing detail drawer and favorite toggle", async ({ page }) => {
  await page.goto("/listings");
  await page.getByTestId("open-home-1").click();
  await expect(page.getByTestId("detail-drawer")).toBeVisible();
  await expect(page.getByTestId("drawer-title")).toContainText("Södermalm");
  await page.getByTestId("fav-toggle").click();
  await expect(page.getByTestId("fav-toggle")).toHaveText("Saved");
  await page.getByTestId("close-drawer").click();
  await expect(page.getByTestId("detail-drawer")).not.toBeVisible();
});
