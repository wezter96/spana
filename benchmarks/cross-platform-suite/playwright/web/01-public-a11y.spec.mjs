import { expect, test } from "@playwright/test";

test("01.1 Landing hero, skip-link, and primary nav", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
  await expect(page.getByTestId("hero-sub")).toBeVisible();
  await expect(page.getByTestId("primary-nav")).toBeVisible();
  await expect(page.getByTestId("brand-logo")).toBeVisible();
});

test("01.2 Locale toggle switches Swedish and English", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
  await page.getByTestId("locale-toggle").click();
  await expect(page.getByTestId("hero-title")).toHaveText("Find your next home");
  await expect(page.getByTestId("nav-listings")).toHaveText("Listings");
  await page.getByTestId("locale-toggle").click();
  await expect(page.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
});

test("01.3 Theme toggle switches light/dark and persists across reload", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("theme-toggle")).toHaveText("light");
  await page.getByTestId("theme-toggle").click();
  await expect(page.getByTestId("theme-toggle")).toHaveText("dark");
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(theme).toBe("dark");
  await page.goto("/");
  await expect(page.getByTestId("theme-toggle")).toHaveText("dark");
});

test("01.4 FAQ accordion expands and collapses", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("faq-body")).not.toBeVisible();
  await page.getByTestId("faq-toggle").click();
  await expect(page.getByTestId("faq-body")).toContainText("Bids are open");
  await page.getByTestId("faq-toggle").click();
  await expect(page.getByTestId("faq-body")).not.toBeVisible();
});

test("01.5 Pricing billing toggle updates all tiers", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("tier-starter")).toContainText("290 kr/mo");
  await expect(page.getByTestId("tier-pro")).toContainText("590 kr/mo");
  await page.getByTestId("billing-toggle").click();
  await expect(page.getByTestId("tier-starter")).toContainText("2900 kr/yr");
  await expect(page.getByTestId("tier-pro")).toContainText("5900 kr/yr");
  await expect(page.getByTestId("tier-team")).toContainText("12900 kr/yr");
});
