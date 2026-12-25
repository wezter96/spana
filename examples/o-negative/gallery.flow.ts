import { flow } from "spana-test";

export default [
  flow("gallery: theme toggle and core widgets", async ({ app, expect }) => {
    await expect({ testID: "dark" }).toBeVisible();
    await expect({ testID: "main" }).toBeVisible();
    await app.tap({ testID: "dark" });
    await app.tap({ testID: "more" });
    await app.tap({ testID: "sync" });
    await expect({ testID: "sync" }).toBeVisible();
  }),
  flow("gallery: account form input", async ({ app, expect }) => {
    await app.scrollUntilVisible({ testID: "name" }, { maxScrolls: 6 });
    await app.tap({ testID: "name" });
    await app.fill({ testID: "name" }, "Ada Lovelace");
    await app.scrollUntilVisible({ testID: "email" }, { maxScrolls: 4 });
    await app.tap({ testID: "email" });
    await app.fill({ testID: "email" }, "ada@blood.dev");
    await app.scrollUntilVisible({ testID: "save" }, { maxScrolls: 4 });
    await app.tap({ testID: "save" });
    await expect({ testID: "save" }).toBeVisible();
  }),
  flow("gallery: scroll to icon section", async ({ app, expect }) => {
    // Uses O-negative native `reach` command via RawDriverService.scrollToElement.
    await app.scrollUntilVisible({ testID: "icon-Check" }, { maxScrolls: 6 });
    await expect({ testID: "icon-Check" }).toBeVisible();
  }),
];
