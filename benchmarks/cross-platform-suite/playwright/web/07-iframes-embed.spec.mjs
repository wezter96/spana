import { expect, test } from "@playwright/test";

test("07.1 Same-origin calculator iframe computes monthly cost", async ({ page }) => {
  await page.goto("/embed");
  const frame = page.frameLocator("#calc-local");
  await frame.getByTestId("calc-loan").fill("4000000");
  await frame.getByTestId("calc-rate").fill("4.5");
  await frame.getByTestId("calc-btn").click();
  await expect(frame.getByTestId("calc-out")).toHaveText("15000 kr/mo");
});

test("07.2 Cross-origin OOPIF calculator iframe computes monthly cost", async ({ page }) => {
  await page.goto("/embed");
  const frame = page.frameLocator("#calc-xorigin");
  await frame.getByTestId("calc-loan").fill("5000000");
  await frame.getByTestId("calc-rate").fill("3.0");
  await frame.getByTestId("calc-btn").click();
  await expect(frame.getByTestId("calc-out")).toHaveText("12500 kr/mo");
});

test("07.3 Preview preset bar toggles desktop and mobile", async ({ page }) => {
  await page.goto("/embed");
  await expect(page.getByTestId("preset-active")).toHaveText("desktop");
  await page.getByTestId("preset-mobile").click();
  await expect(page.getByTestId("preset-active")).toHaveText("mobile");
  await page.getByTestId("preset-desktop").click();
  await expect(page.getByTestId("preset-active")).toHaveText("desktop");
});

test("07.4 Copy share link updates live status region", async ({ page }) => {
  await page.goto("/embed");
  await page.getByTestId("copy-share").click();
  await expect(page.getByTestId("share-status")).toHaveText("Link copied");
});

test("07.5 Property rate table toggles ascending/descending sort", async ({ page }) => {
  await page.goto("/embed");
  await expect(page.locator('[data-testid="rate-tbody"] tr td:last-child').first()).toHaveText(
    "3.1%",
  );
  await page.getByTestId("sort-rate").click();
  await expect(page.locator('[data-testid="rate-tbody"] tr td:last-child').first()).toHaveText(
    "3.8%",
  );
});
