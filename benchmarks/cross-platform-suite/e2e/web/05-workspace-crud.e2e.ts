import { expect } from "e2e";
import { test } from "@e2e-dev/web";

test("05.1 Workspace creates task card and shows toast", async ({ app, screen }) => {
  await app.open("/workspace");
  await screen.getByTestId("new-card-input").fill("Call mortgage advisor");
  await screen.getByTestId("add-card-btn").click();
  await expect(screen.getByTestId("card-title-c4")).toHaveText("Call mortgage advisor");
  await expect(screen.getByTestId("toast")).toContainText("Created: Call mortgage advisor");
});

test("05.2 Workspace toggles completion and filters pills", async ({ app, screen }) => {
  await app.open("/workspace");
  await screen.getByTestId("toggle-c1").click();
  await screen.getByTestId("filter-done").click();
  await expect(screen.getByTestId("card-c1")).toBeVisible();
  await expect(screen.getByTestId("card-c2")).not.toBeVisible();
  await screen.getByTestId("filter-active").click();
  await expect(screen.getByTestId("card-c2")).toBeVisible();
  await expect(screen.getByTestId("card-c1")).not.toBeVisible();
});

test("05.3 Workspace inline edits card title", async ({ app, screen }) => {
  await app.open("/workspace");
  await screen.getByTestId("edit-c2").click();
  await screen.getByTestId("edit-input-c2").fill("Book private viewing on Vasastan");
  await screen.getByTestId("save-edit-c2").click();
  await expect(screen.getByTestId("card-title-c2")).toHaveText("Book private viewing on Vasastan");
});

test("05.4 Workspace delete confirmation cancels then deletes", async ({ app, screen }) => {
  await app.open("/workspace");
  await screen.getByTestId("delete-c3").click();
  await expect(screen.getByTestId("confirm-delete-dialog")).toBeVisible();
  await screen.getByTestId("cancel-delete-btn").click();
  await expect(screen.getByTestId("card-c3")).toBeVisible();
  await screen.getByTestId("delete-c3").click();
  await screen.getByTestId("confirm-delete-btn").click();
  await expect(screen.getByTestId("card-c3")).not.toBeVisible();
});

test("05.5 Workspace scrollable fixed modal checks deep item and saves", async ({
  app,
  screen,
}) => {
  await app.open("/workspace");
  await screen.getByTestId("open-modal-btn").click();
  await expect(screen.getByTestId("fixed-modal")).toBeVisible();
  await screen.getByTestId("modal-deep-check").click();
  await screen.getByTestId("modal-save-btn").click();
  await expect(screen.getByTestId("modal-saved-badge")).toHaveText("Checklist saved");
});
