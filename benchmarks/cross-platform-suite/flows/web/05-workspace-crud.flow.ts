import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w05_01 = flow(
  "05.1 Workspace creates task card and shows toast",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.fill(tid("new-card-input"), "Call mortgage advisor");
    await app.tap(tid("add-card-btn"));
    await expect(tid("card-title-c4")).toHaveText("Call mortgage advisor");
    await expect(tid("toast")).toContainText("Created: Call mortgage advisor");
  },
);

export const w05_02 = flow(
  "05.2 Workspace toggles completion and filters pills",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.tap(tid("toggle-c1"));
    await app.tap(tid("filter-done"));
    await expect(tid("card-c1")).toBeVisible();
    await expect(tid("card-c2")).not.toBeVisible();
    await app.tap(tid("filter-active"));
    await expect(tid("card-c2")).toBeVisible();
    await expect(tid("card-c1")).not.toBeVisible();
  },
);

export const w05_03 = flow("05.3 Workspace inline edits card title", async ({ app, expect }) => {
  await app.openLink(`${BASE}/workspace`);
  await app.tap(tid("edit-c2"));
  await app.fill(tid("edit-input-c2"), "Book private viewing on Vasastan");
  await app.tap(tid("save-edit-c2"));
  await expect(tid("card-title-c2")).toHaveText("Book private viewing on Vasastan");
});

export const w05_04 = flow(
  "05.4 Workspace delete confirmation cancels then deletes",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.tap(tid("delete-c3"));
    await expect(tid("confirm-delete-dialog")).toBeVisible();
    await app.tap(tid("cancel-delete-btn"));
    await expect(tid("card-c3")).toBeVisible();
    await app.tap(tid("delete-c3"));
    await app.tap(tid("confirm-delete-btn"));
    await expect(tid("card-c3")).not.toBeVisible();
  },
);

export const w05_05 = flow(
  "05.5 Workspace scrollable fixed modal checks deep item and saves",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/workspace`);
    await app.tap(tid("open-modal-btn"));
    await expect(tid("fixed-modal")).toBeVisible();
    await app.tap(tid("modal-deep-check"));
    await app.tap(tid("modal-save-btn"));
    await expect(tid("modal-saved-badge")).toHaveText("Checklist saved");
  },
);

export default [w05_01, w05_02, w05_03, w05_04, w05_05];
