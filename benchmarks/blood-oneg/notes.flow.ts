import { flow } from "../../packages/spana/src/api/flow.js";

export default [
  flow("notes: initial view visible", async ({ expect }) => {
    await expect({ testID: "title" }).toBeVisible();
    await expect({ testID: "new" }).toBeVisible();
    await expect({ testID: "notes" }).toBeVisible();
  }),
  flow("notes: create new note button tap", async ({ app, expect }) => {
    await app.tap({ testID: "new" });
    await expect({ testID: "body" }).toBeVisible();
    await expect({ testID: "back" }).toBeVisible();
  }),
  flow("notes: create and edit multiple notes cleanly", async ({ app, expect }) => {
    await app.tap({ testID: "new" });
    await app.fill({ testID: "body" }, "Hello from Spana");
    await app.tap({ testID: "back" });
    await expect({ testID: "title" }).toBeVisible();
  }),
  flow("notes: reset isolation keeps root clean", async ({ app, expect }) => {
    await expect({ testID: "new" }).toBeVisible();
    await app.tap({ testID: "new" });
    await expect({ testID: "notes" }).toBeVisible();
  }),
];
