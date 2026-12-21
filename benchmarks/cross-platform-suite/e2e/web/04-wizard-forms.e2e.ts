import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("04.1 Wizard step 1 validates required fields", async ({ app, screen }) => {
  await app.open("/wizard");
  await screen.getByTestId("wiz-next-1").click();
  await expect(screen.getByTestId("wiz-err")).toHaveText("Enter valid name and email");
});

test("04.2 Wizard step 1 accepts valid applicant and advances to step 2", async ({
  app,
  screen,
}) => {
  await app.open("/wizard");
  await screen.getByTestId("wiz-name").fill("Klara Lind");
  await screen.getByTestId("wiz-email").fill("klara@sokhem.se");
  await screen.getByTestId("wiz-next-1").click();
  await expect(screen.getByTestId("wizard-heading")).toHaveText("Application Step 2 of 3");
});

test("04.3 Wizard step 2 tier selection and live note char counter", async ({ app, screen }) => {
  await app.open("/wizard");
  await screen.getByTestId("wiz-name").fill("Ada Lovelace");
  await screen.getByTestId("wiz-email").fill("ada@sokhem.se");
  await screen.getByTestId("wiz-next-1").click();
  await screen.getByTestId("wiz-income").fill("780000");
  await screen.getByTestId("wiz-tier").selectOption({ value: "priority" });
  await screen.getByTestId("wiz-note").fill("Pre-approved loan ready");
  await expect(screen.getByTestId("wiz-note-count")).toHaveText("23 chars");
});

test("04.4 Wizard step 3 submit stays disabled until terms checked", async ({ app, screen }) => {
  await app.open("/wizard");
  await screen.getByTestId("wiz-name").fill("Ada Lovelace");
  await screen.getByTestId("wiz-email").fill("ada@sokhem.se");
  await screen.getByTestId("wiz-next-1").click();
  await screen.getByTestId("wiz-next-2").click();
  await expect(screen.getByTestId("wiz-submit")).toBeDisabled();
  await screen.getByTestId("wiz-terms").click();
  await expect(screen.getByTestId("wiz-submit")).toBeEnabled();
});

test("04.5 Full 3-step wizard submits inquiry and shows reference", async ({ app, screen }) => {
  await app.open("/wizard");
  await screen.getByTestId("wiz-name").fill("Ada Lovelace");
  await screen.getByTestId("wiz-email").fill("ada@sokhem.se");
  await screen.getByTestId("wiz-next-1").click();
  await screen.getByTestId("wiz-income").fill("850000");
  await screen.getByTestId("wiz-tier").selectOption({ value: "priority" });
  await screen.getByTestId("wiz-next-2").click();
  await expect(screen.getByTestId("wiz-review")).toContainText("priority");
  await screen.getByTestId("wiz-terms").click();
  await screen.getByTestId("wiz-submit").click();
  await expect(screen.getByTestId("wizard-complete")).toHaveText("Application Submitted");
  await expect(screen.getByTestId("wizard-ref")).toContainText("INQ-");
});
