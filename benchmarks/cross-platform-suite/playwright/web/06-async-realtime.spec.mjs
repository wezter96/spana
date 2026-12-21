import { expect, test } from "@playwright/test";

test("06.1 Async delayed stats load into stats box", async ({ page }) => {
  await page.goto("/async");
  await expect(page.getByTestId("stats-box")).toContainText("Active: 40");
  await expect(page.getByTestId("stats-box")).toContainText("4,950,000 kr");
});

test("06.2 City typeahead filters suggestions and picks item", async ({ page }) => {
  await page.goto("/async");
  await page.getByTestId("city-typeahead").fill("gö");
  await expect(page.getByTestId("city-suggestions")).toBeVisible();
  await page.getByTestId("pick-Göteborg").click();
  await expect(page.getByTestId("selected-city")).toHaveText("Göteborg");
});

test("06.3 Live SSE stream delivers listing alert", async ({ page }) => {
  await page.goto("/async");
  await expect(page.getByTestId("sse-last")).toContainText("New listing alert #");
});

test("06.4 Animated slide panel opens and confirms action", async ({ page }) => {
  await page.goto("/async");
  await page.getByTestId("open-panel-btn").click();
  await page.getByTestId("panel-confirm-btn").click();
  await expect(page.getByTestId("panel-status")).toHaveText("Panel confirmed");
});

test("06.5 Multi-route navigation via header links", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-listings").click();
  await expect(page.getByTestId("listings-heading")).toHaveText("Bostäder");
  await page.getByTestId("nav-knowledge").click();
  await expect(page.getByTestId("knowledge-heading")).toHaveText("Kunskapsbank");
  await page.getByTestId("nav-settings").click();
  await expect(page.getByTestId("settings-heading")).toHaveText("Settings");
});
