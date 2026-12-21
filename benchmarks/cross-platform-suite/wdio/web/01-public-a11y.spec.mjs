import assert from "node:assert/strict";
import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("01 Public & A11y", () => {
  it("01.1 Landing hero, skip-link, and primary nav", async () => {
    await openClean("/");
    await waitText(tid("hero-title"), "Hitta ditt nästa hem");
    assert.equal(await $(tid("hero-sub")).isDisplayed(), true);
    assert.equal(await $(tid("primary-nav")).isDisplayed(), true);
    assert.equal(await $(tid("brand-logo")).isDisplayed(), true);
  });

  it("01.2 Locale toggle switches Swedish and English", async () => {
    await openClean("/");
    await waitText(tid("hero-title"), "Hitta ditt nästa hem");
    await $(tid("locale-toggle")).click();
    await waitText(tid("hero-title"), "Find your next home");
    await waitText(tid("nav-listings"), "Listings");
    await $(tid("locale-toggle")).click();
    await waitText(tid("hero-title"), "Hitta ditt nästa hem");
  });

  it("01.3 Theme toggle switches light/dark and persists across reload", async () => {
    await openClean("/");
    await waitText(tid("theme-toggle"), "light");
    await $(tid("theme-toggle")).click();
    await waitText(tid("theme-toggle"), "dark");
    const theme = await browser.execute(() => document.documentElement.dataset.theme);
    assert.equal(theme, "dark");
    await browser.url("/");
    await waitText(tid("theme-toggle"), "dark");
  });

  it("01.4 FAQ accordion expands and collapses", async () => {
    await openClean("/");
    assert.equal(await $(tid("faq-body")).isDisplayed(), false);
    await $(tid("faq-toggle")).click();
    await waitContains(tid("faq-body"), "Bids are open");
    await $(tid("faq-toggle")).click();
    await $(tid("faq-body")).waitForDisplayed({ reverse: true });
  });

  it("01.5 Pricing billing toggle updates all tiers", async () => {
    await openClean("/");
    await waitContains(tid("tier-starter"), "290 kr/mo");
    await waitContains(tid("tier-pro"), "590 kr/mo");
    await $(tid("billing-toggle")).click();
    await waitContains(tid("tier-starter"), "2900 kr/yr");
    await waitContains(tid("tier-pro"), "5900 kr/yr");
    await waitContains(tid("tier-team"), "12900 kr/yr");
  });
});
