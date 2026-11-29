import { flow } from "spana-test";

export default flow("micro origins 11", async ({ app, expect }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/origins`);
  await expect({ css: "#title[data-ready]" }).toBeVisible();
  await app.tap({ css: "#save" });
  await expect({ css: "#saved" }).toHaveText("1");
});
