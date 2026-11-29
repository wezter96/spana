import { flow } from "spana-test";

export default flow("micro click: 50 click + assert", async ({ app, expect }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/click`);
  for (let i = 1; i <= 50; i++) {
    await app.tap({ css: "#inc" });
    await expect({ css: "#out" }).toHaveText(String(i));
  }
});
