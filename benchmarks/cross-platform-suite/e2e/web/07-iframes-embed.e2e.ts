import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("07.1 Same-origin calculator iframe computes monthly cost", async ({ app, browser }) => {
  await app.open("/embed");
  const frame = browser.frameLocator("#calc-local");
  await frame.getByTestId("calc-loan").fill("4000000");
  await frame.getByTestId("calc-rate").fill("4.5");
  await frame.getByTestId("calc-btn").click();
  await expect(frame.getByTestId("calc-out")).toHaveText("15000 kr/mo");
});

test("07.2 Cross-origin OOPIF calculator iframe computes monthly cost", async ({
  app,
  browser,
}) => {
  await app.open("/embed");
  const frame = browser.frameLocator("#calc-xorigin");
  await frame.getByTestId("calc-loan").fill("5000000");
  await frame.getByTestId("calc-rate").fill("3.0");
  await frame.getByTestId("calc-btn").click();
  await expect(frame.getByTestId("calc-out")).toHaveText("12500 kr/mo");
});

test("07.3 Preview preset bar toggles desktop and mobile", async ({ app, screen }) => {
  await app.open("/embed");
  await expect(screen.getByTestId("preset-active")).toHaveText("desktop");
  await screen.getByTestId("preset-mobile").click();
  await expect(screen.getByTestId("preset-active")).toHaveText("mobile");
  await screen.getByTestId("preset-desktop").click();
  await expect(screen.getByTestId("preset-active")).toHaveText("desktop");
});

test("07.4 Copy share link updates live status region", async ({ app, screen }) => {
  await app.open("/embed");
  await screen.getByTestId("copy-share").click();
  await expect(screen.getByTestId("share-status")).toHaveText("Link copied");
});

test("07.5 Property rate table toggles ascending/descending sort", async ({
  app,
  screen,
  browser,
}) => {
  await app.open("/embed");
  await expect(browser.locator('[data-testid="rate-tbody"] tr td:last-child').first()).toHaveText(
    "3.1%",
  );
  await screen.getByTestId("sort-rate").click();
  await expect(browser.locator('[data-testid="rate-tbody"] tr td:last-child').first()).toHaveText(
    "3.8%",
  );
});
