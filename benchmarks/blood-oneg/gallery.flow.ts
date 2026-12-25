import { flow } from "../../packages/spana/src/api/flow.js";

export default [
  flow("gallery: toggle theme & verify controls", async ({ app, expect }) => {
    await expect({ testID: "dark" }).toBeVisible();
    await expect({ testID: "main" }).toBeVisible();
    await app.tap({ testID: "dark" });
    await expect({ testID: "dark" }).toBeVisible();
    await app.tap({ testID: "more" });
    await expect({ testID: "more" }).toBeVisible();
    await app.tap({ testID: "sync" });
    await expect({ testID: "sync" }).toBeVisible();
  }),
  flow("gallery: fill account form fields", async ({ app, expect }) => {
    await app.scrollUntilVisible({ testID: "name" }, { maxScrolls: 6 });
    await app.tap({ testID: "name" });
    await app.fill({ testID: "name" }, "Anton Blood");
    await app.scrollUntilVisible({ testID: "email" }, { maxScrolls: 4 });
    await app.tap({ testID: "email" });
    await app.fill({ testID: "email" }, "anton@oneg.dev");
    await app.scrollUntilVisible({ testID: "save" }, { maxScrolls: 4 });
    await app.tap({ testID: "save" });
    await expect({ testID: "save" }).toBeVisible();
  }),
  flow("gallery: search controls & toggle beta", async ({ app, expect }) => {
    await app.scrollUntilVisible({ testID: "search" }, { maxScrolls: 6 });
    await app.tap({ testID: "search" });
    await app.fill({ testID: "search" }, "volume");
    await app.scrollUntilVisible({ testID: "beta" }, { maxScrolls: 6 });
    await app.tap({ testID: "beta" });
    await expect({ testID: "weekly" }).toBeVisible();
  }),
  flow("gallery: scroll to lower icon controls", async ({ app, expect }) => {
    await app.scrollUntilVisible({ testID: "icon-Check" }, { maxScrolls: 6 });
    await expect({ testID: "icon-Check" }).toBeVisible();
  }),
];
