import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("06.1 Async delayed stats load into stats box", async ({ app, screen }) => {
  await app.open("/async");
  await expect(screen.getByTestId("stats-box")).toContainText("Active: 40");
  await expect(screen.getByTestId("stats-box")).toContainText("4,950,000 kr");
});

test("06.2 City typeahead filters suggestions and picks item", async ({ app, screen }) => {
  await app.open("/async");
  await screen.getByTestId("city-typeahead").fill("gö");
  await expect(screen.getByTestId("city-suggestions")).toBeVisible();
  await screen.getByTestId("pick-Göteborg").click();
  await expect(screen.getByTestId("selected-city")).toHaveText("Göteborg");
});

test("06.3 Live SSE stream delivers listing alert", async ({ app, screen }) => {
  await app.open("/async");
  await expect(screen.getByTestId("sse-last")).toContainText("New listing alert #");
});

test("06.4 Animated slide panel opens and confirms action", async ({ app, screen }) => {
  await app.open("/async");
  await screen.getByTestId("open-panel-btn").click();
  await screen.getByTestId("panel-confirm-btn").click();
  await expect(screen.getByTestId("panel-status")).toHaveText("Panel confirmed");
});

test("06.5 Multi-route navigation via header links", async ({ app, screen }) => {
  await app.open("/");
  await screen.getByTestId("nav-listings").click();
  await expect(screen.getByTestId("listings-heading")).toHaveText("Bostäder");
  await screen.getByTestId("nav-knowledge").click();
  await expect(screen.getByTestId("knowledge-heading")).toHaveText("Kunskapsbank");
  await screen.getByTestId("nav-settings").click();
  await expect(screen.getByTestId("settings-heading")).toHaveText("Settings");
});
