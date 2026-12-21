import { expect, test } from "@playwright/test";

test("03.1 Knowledge bank filters articles and opens detail", async ({ page }) => {
  await page.goto("/knowledge");
  await expect(page.getByTestId("knowledge-heading")).toHaveText("Kunskapsbank");
  await page.getByTestId("article-search").fill("BRF");
  await page.getByTestId("article-a4").click();
  await expect(page.getByTestId("article-title")).toHaveText("Analysera BRF-ekonomi");
  await page.getByTestId("article-back").click();
  await expect(page.getByTestId("knowledge-heading")).toBeVisible();
});

test("03.2 Unauthenticated dashboard redirects to login", async ({ page }) => {
  await page.goto("/dashboard");
  await expect(page.getByTestId("login-heading")).toHaveText("Sign in");
  expect(page.url()).toContain("/login?next=/dashboard");
});

test("03.3 Invalid login credentials display error alert", async ({ page }) => {
  await page.goto("/login");
  await page.getByTestId("login-email").fill("wrong@sokhem.se");
  await page.getByTestId("login-password").fill("badpass");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("login-error")).toHaveText("Invalid credentials");
});

test("03.4 Valid login navigates to dashboard", async ({ page }) => {
  await page.goto("/login");
  await page.getByTestId("login-email").fill("ada@sokhem.se");
  await page.getByTestId("login-password").fill("secret123");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("dashboard-heading")).toHaveText("Welcome, Ada");
  await expect(page.getByTestId("user-role")).toContainText("buyer");
});

test("03.5 Logout clears session and returns to login", async ({ page }) => {
  await page.goto("/login");
  await page.getByTestId("login-email").fill("ada@sokhem.se");
  await page.getByTestId("login-password").fill("secret123");
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("dashboard-heading")).toBeVisible();
  await page.getByTestId("logout-btn").click();
  await expect(page.getByTestId("login-heading")).toBeVisible();
});
