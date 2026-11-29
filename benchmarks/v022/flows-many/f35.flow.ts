import { flow } from "../../../packages/spana/dist/index.js";

export default flow("bench many 35: sign in, then open an item", async ({ app, expect }) => {
  await app.fill({ testID: "user" }, "ada");
  await app.fill({ testID: "pass" }, "secret");
  await app.tap({ testID: "signin" });
  await expect({ testID: "dash" }).toBeVisible();
  await app.tap({ testID: "item-20" });
  await expect({ testID: "detail" }).toHaveText("Detail Item 20");
});
