import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w01_01 = flow(
  "01.1 Landing hero, skip-link, and primary nav",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("hero-title")).toHaveText("Hitta ditt nästa hem");
    await expect(tid("hero-sub")).toBeVisible();
    await expect(tid("primary-nav")).toBeVisible();
    await expect(tid("brand-logo")).toBeVisible();
  },
);

export const w01_02 = flow(
  "01.2 Locale toggle switches Swedish and English",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("hero-title")).toHaveText("Hitta ditt nästa hem");
    await app.tap(tid("locale-toggle"));
    await expect(tid("hero-title")).toHaveText("Find your next home");
    await expect(tid("nav-listings")).toHaveText("Listings");
    await app.tap(tid("locale-toggle"));
    await expect(tid("hero-title")).toHaveText("Hitta ditt nästa hem");
  },
);

export const w01_03 = flow(
  "01.3 Theme toggle switches light/dark and persists across reload",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("theme-toggle")).toHaveText("light");
    await app.tap(tid("theme-toggle"));
    await expect(tid("theme-toggle")).toHaveText("dark");
    const theme = await app.evaluate<string>("document.documentElement.dataset.theme");
    if (theme !== "dark") throw new Error(`expected dark theme, got ${theme}`);
    await app.openLink(`${BASE}/`);
    await expect(tid("theme-toggle")).toHaveText("dark");
  },
);

export const w01_04 = flow("01.4 FAQ accordion expands and collapses", async ({ app, expect }) => {
  await app.openLink(`${BASE}/`);
  await expect(tid("faq-body")).not.toBeVisible();
  await app.tap(tid("faq-toggle"));
  await expect(tid("faq-body")).toContainText("Bids are open");
  await app.tap(tid("faq-toggle"));
  await expect(tid("faq-body")).not.toBeVisible();
});

export const w01_05 = flow(
  "01.5 Pricing billing toggle updates all tiers",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/`);
    await expect(tid("tier-starter")).toContainText("290 kr/mo");
    await expect(tid("tier-pro")).toContainText("590 kr/mo");
    await app.tap(tid("billing-toggle"));
    await expect(tid("tier-starter")).toContainText("2900 kr/yr");
    await expect(tid("tier-pro")).toContainText("5900 kr/yr");
    await expect(tid("tier-team")).toContainText("12900 kr/yr");
  },
);

export default [w01_01, w01_02, w01_03, w01_04, w01_05];
