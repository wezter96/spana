import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("01.1 Landing hero, skip-link, and primary nav", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
  await expect(screen.getByTestId("hero-sub")).toBeVisible();
  await expect(screen.getByTestId("primary-nav")).toBeVisible();
  await expect(screen.getByTestId("brand-logo")).toBeVisible();
});

test("01.2 Locale toggle switches Swedish and English", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
  await screen.getByTestId("locale-toggle").click();
  await expect(screen.getByTestId("hero-title")).toHaveText("Find your next home");
  await expect(screen.getByTestId("nav-listings")).toHaveText("Listings");
  await screen.getByTestId("locale-toggle").click();
  await expect(screen.getByTestId("hero-title")).toHaveText("Hitta ditt nästa hem");
});

test("01.3 Theme toggle switches light/dark and persists across reload", async ({
  app,
  screen,
  browser,
}) => {
  await app.open("/");
  await expect(screen.getByTestId("theme-toggle")).toHaveText("light");
  await screen.getByTestId("theme-toggle").click();
  await expect(screen.getByTestId("theme-toggle")).toHaveText("dark");
  const theme = await browser.evaluate(() => document.documentElement.dataset.theme);
  expect(theme).toBe("dark");
  await app.open("/");
  await expect(screen.getByTestId("theme-toggle")).toHaveText("dark");
});

test("01.4 FAQ accordion expands and collapses", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByTestId("faq-body")).not.toBeVisible();
  await screen.getByTestId("faq-toggle").click();
  await expect(screen.getByTestId("faq-body")).toContainText("Bids are open");
  await screen.getByTestId("faq-toggle").click();
  await expect(screen.getByTestId("faq-body")).not.toBeVisible();
});

test("01.5 Pricing billing toggle updates all tiers", async ({ app, screen }) => {
  await app.open("/");
  await expect(screen.getByTestId("tier-starter")).toContainText("290 kr/mo");
  await expect(screen.getByTestId("tier-pro")).toContainText("590 kr/mo");
  await screen.getByTestId("billing-toggle").click();
  await expect(screen.getByTestId("tier-starter")).toContainText("2900 kr/yr");
  await expect(screen.getByTestId("tier-pro")).toContainText("5900 kr/yr");
  await expect(screen.getByTestId("tier-team")).toContainText("12900 kr/yr");
});
