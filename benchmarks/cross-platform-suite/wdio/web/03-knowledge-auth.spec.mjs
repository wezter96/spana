import assert from "node:assert/strict";
import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("03 Knowledge & Auth", () => {
  it("03.1 Knowledge bank filters articles and opens detail", async () => {
    await openClean("/knowledge");
    await waitText(tid("knowledge-heading"), "Kunskapsbank");
    await $(tid("article-search")).setValue("BRF");
    await $(tid("article-a4")).click();
    await waitText(tid("article-title"), "Analysera BRF-ekonomi");
    await $(tid("article-back")).click();
    await $(tid("knowledge-heading")).waitForDisplayed();
  });

  it("03.2 Unauthenticated dashboard redirects to login", async () => {
    await openClean("/dashboard");
    await waitText(tid("login-heading"), "Sign in");
    const url = await browser.getUrl();
    assert.ok(url.includes("/login?next=/dashboard"));
  });

  it("03.3 Invalid login credentials display error alert", async () => {
    await openClean("/login");
    await $(tid("login-email")).setValue("wrong@sokhem.se");
    await $(tid("login-password")).setValue("badpass");
    await $(tid("login-submit")).click();
    await waitText(tid("login-error"), "Invalid credentials");
  });

  it("03.4 Valid login navigates to dashboard", async () => {
    await openClean("/login");
    await $(tid("login-email")).setValue("ada@sokhem.se");
    await $(tid("login-password")).setValue("secret123");
    await $(tid("login-submit")).click();
    await waitText(tid("dashboard-heading"), "Welcome, Ada");
    await waitContains(tid("user-role"), "buyer");
  });

  it("03.5 Logout clears session and returns to login", async () => {
    await openClean("/login");
    await $(tid("login-email")).setValue("ada@sokhem.se");
    await $(tid("login-password")).setValue("secret123");
    await $(tid("login-submit")).click();
    await $(tid("dashboard-heading")).waitForDisplayed();
    await $(tid("logout-btn")).click();
    await $(tid("login-heading")).waitForDisplayed();
  });
});
