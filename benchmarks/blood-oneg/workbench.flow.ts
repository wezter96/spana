import { flow } from "../../packages/spana/src/api/flow.js";

export default [
  flow("workbench: verify panels and talk list", async ({ expect }) => {
    await expect({ testID: "talks-bar-0" }).toBeVisible();
    await expect({ testID: "topic-1" }).toBeVisible();
    await expect({ testID: "field" }).toBeVisible();
    await expect({ testID: "send" }).toBeVisible();
  }),
  flow("workbench: switch topics and search", async ({ app, expect }) => {
    await app.tap({ testID: "topic-2" });
    await expect({ testID: "topic-2" }).toBeVisible();
    await app.fill({ testID: "find-topic" }, "basket");
    await expect({ testID: "find-topic" }).toBeVisible();
  }),
  flow("workbench: toggle files and terminal panels", async ({ app, expect }) => {
    await app.tap({ testID: "panel-files" });
    await expect({ testID: "panel-files" }).toBeVisible();
    await app.tap({ testID: "panel-changes" });
    await expect({ testID: "panel-changes" }).toBeVisible();
    await app.tap({ testID: "panel-terminal" });
    await expect({ testID: "panel-terminal" }).toBeVisible();
  }),
  flow("workbench: compose prompt in field", async ({ app, expect }) => {
    await app.fill({ testID: "field" }, "Check empty basket regression");
    await expect({ testID: "send" }).toBeVisible();
  }),
];
