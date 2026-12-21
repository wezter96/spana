import { expect, test } from "@playwright/test";

test("04.1 Wizard step 1 validates required fields", async ({ page }) => {
  await page.goto("/wizard");
  await page.getByTestId("wiz-next-1").click();
  await expect(page.getByTestId("wiz-err")).toHaveText("Enter valid name and email");
});

test("04.2 Wizard step 1 accepts valid applicant and advances to step 2", async ({ page }) => {
  await page.goto("/wizard");
  await page.getByTestId("wiz-name").fill("Klara Lind");
  await page.getByTestId("wiz-email").fill("klara@sokhem.se");
  await page.getByTestId("wiz-next-1").click();
  await expect(page.getByTestId("wizard-heading")).toHaveText("Application Step 2 of 3");
});

test("04.3 Wizard step 2 tier selection and live note char counter", async ({ page }) => {
  await page.goto("/wizard");
  await page.getByTestId("wiz-name").fill("Ada Lovelace");
  await page.getByTestId("wiz-email").fill("ada@sokhem.se");
  await page.getByTestId("wiz-next-1").click();
  await page.getByTestId("wiz-income").fill("780000");
  await page.getByTestId("wiz-tier").selectOption("priority");
  await page.getByTestId("wiz-note").fill("Pre-approved loan ready");
  await expect(page.getByTestId("wiz-note-count")).toHaveText("23 chars");
});

test("04.4 Wizard step 3 submit stays disabled until terms checked", async ({ page }) => {
  await page.goto("/wizard");
  await page.getByTestId("wiz-name").fill("Ada Lovelace");
  await page.getByTestId("wiz-email").fill("ada@sokhem.se");
  await page.getByTestId("wiz-next-1").click();
  await page.getByTestId("wiz-next-2").click();
  await expect(page.getByTestId("wiz-submit")).toBeDisabled();
  await page.getByTestId("wiz-terms").click();
  await expect(page.getByTestId("wiz-submit")).toBeEnabled();
});

test("04.5 Full 3-step wizard submits inquiry and shows reference", async ({ page }) => {
  await page.goto("/wizard");
  await page.getByTestId("wiz-name").fill("Ada Lovelace");
  await page.getByTestId("wiz-email").fill("ada@sokhem.se");
  await page.getByTestId("wiz-next-1").click();
  await page.getByTestId("wiz-income").fill("850000");
  await page.getByTestId("wiz-tier").selectOption("priority");
  await page.getByTestId("wiz-next-2").click();
  await expect(page.getByTestId("wiz-review")).toContainText("priority");
  await page.getByTestId("wiz-terms").click();
  await page.getByTestId("wiz-submit").click();
  await expect(page.getByTestId("wizard-complete")).toHaveText("Application Submitted");
  await expect(page.getByTestId("wizard-ref")).toContainText("INQ-");
});
