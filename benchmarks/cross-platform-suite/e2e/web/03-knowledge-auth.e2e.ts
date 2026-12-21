import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("03.1 Knowledge bank filters articles and opens detail", async ({ app, screen }) => {
  await app.open("/knowledge");
  await expect(screen.getByTestId("knowledge-heading")).toHaveText("Kunskapsbank");
  await screen.getByTestId("article-search").fill("BRF");
  await screen.getByTestId("article-a4").click();
  await expect(screen.getByTestId("article-title")).toHaveText("Analysera BRF-ekonomi");
  await screen.getByTestId("article-back").click();
  await expect(screen.getByTestId("knowledge-heading")).toBeVisible();
});

test("03.2 Unauthenticated dashboard redirects to login", async ({ app, screen, browser }) => {
  await app.open("/dashboard");
  await expect(screen.getByTestId("login-heading")).toHaveText("Sign in");
  expect(await browser.url()).toContain("/login?next=/dashboard");
});

test("03.3 Invalid login credentials display error alert", async ({ app, screen }) => {
  await app.open("/login");
  await screen.getByTestId("login-email").fill("wrong@sokhem.se");
  await screen.getByTestId("login-password").fill("badpass");
  await screen.getByTestId("login-submit").click();
  await expect(screen.getByTestId("login-error")).toHaveText("Invalid credentials");
});

test("03.4 Valid login navigates to dashboard", async ({ app, screen }) => {
  await app.open("/login");
  await screen.getByTestId("login-email").fill("ada@sokhem.se");
  await screen.getByTestId("login-password").fill("secret123");
  await screen.getByTestId("login-submit").click();
  await expect(screen.getByTestId("dashboard-heading")).toHaveText("Welcome, Ada");
  await expect(screen.getByTestId("user-role")).toContainText("buyer");
});

test("03.5 Logout clears session and returns to login", async ({ app, screen }) => {
  await app.open("/login");
  await screen.getByTestId("login-email").fill("ada@sokhem.se");
  await screen.getByTestId("login-password").fill("secret123");
  await screen.getByTestId("login-submit").click();
  await expect(screen.getByTestId("dashboard-heading")).toBeVisible();
  await screen.getByTestId("logout-btn").click();
  await expect(screen.getByTestId("login-heading")).toBeVisible();
});
