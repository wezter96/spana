import { flow } from "../../../packages/spana/dist/index.js";

export default flow(
  "bench 10 (snapshot): sign in once, then open an item",
  async ({ app, expect }) => {
    await app.snapshot("signed-in", async () => {
      await app.fill({ testID: "user" }, "ada");
      await app.fill({ testID: "pass" }, "secret");
      await app.tap({ testID: "signin" });
      await expect({ testID: "dash" }).toBeVisible();
    });
    await expect({ testID: "dash" }).toBeVisible();
    await app.tap({ testID: "item-40" });
    await expect({ testID: "detail" }).toHaveText("Detail Item 40");
  },
);
