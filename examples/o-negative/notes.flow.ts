import { flow } from "spana-test";

export default [
  flow("notes: initial screen and note creation", async ({ app, expect }) => {
    await expect({ testID: "title" }).toBeVisible();
    await expect({ testID: "new" }).toBeVisible();
    await app.tap({ testID: "new" });
    await expect({ testID: "body" }).toBeVisible();
    await app.fill({ testID: "body" }, "Hello from Spana on O-negative");
    await app.tap({ testID: "back" });
    await expect({ testID: "new" }).toBeVisible();
  }),
];
