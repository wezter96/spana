import { expect, test } from "@playwright/test";

test("05.1 Workspace creates task card and shows toast", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByTestId("new-card-input").fill("Call mortgage advisor");
  await page.getByTestId("add-card-btn").click();
  await expect(page.getByTestId("card-title-c4")).toHaveText("Call mortgage advisor");
  await expect(page.getByTestId("toast")).toContainText("Created: Call mortgage advisor");
});

test("05.2 Workspace toggles completion and filters pills", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByTestId("toggle-c1").click();
  await page.getByTestId("filter-done").click();
  await expect(page.getByTestId("card-c1")).toBeVisible();
  await expect(page.getByTestId("card-c2")).not.toBeVisible();
  await page.getByTestId("filter-active").click();
  await expect(page.getByTestId("card-c2")).toBeVisible();
  await expect(page.getByTestId("card-c1")).not.toBeVisible();
});

test("05.3 Workspace inline edits card title", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByTestId("edit-c2").click();
  await page.getByTestId("edit-input-c2").fill("Book private viewing on Vasastan");
  await page.getByTestId("save-edit-c2").click();
  await expect(page.getByTestId("card-title-c2")).toHaveText("Book private viewing on Vasastan");
});

test("05.4 Workspace delete confirmation cancels then deletes", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByTestId("delete-c3").click();
  await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
  await page.getByTestId("cancel-delete-btn").click();
  await expect(page.getByTestId("card-c3")).toBeVisible();
  await page.getByTestId("delete-c3").click();
  await page.getByTestId("confirm-delete-btn").click();
  await expect(page.getByTestId("card-c3")).not.toBeVisible();
});

test("05.5 Workspace scrollable fixed modal checks deep item and saves", async ({ page }) => {
  await page.goto("/workspace");
  await page.getByTestId("open-modal-btn").click();
  await expect(page.getByTestId("fixed-modal")).toBeVisible();
  await page.getByTestId("modal-deep-check").click();
  await page.getByTestId("modal-save-btn").click();
  await expect(page.getByTestId("modal-saved-badge")).toHaveText("Checklist saved");
});
