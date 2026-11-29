import { flow } from "spana-test";

export default flow("micro par 15: 3 pages, 10 clicks", async ({ app, expect }) => {
  for (let p = 0; p < 3; p++) {
    await app.openLink(`${process.env["MICRO_URL"]}/p/${p}`);
    await expect({ text: `Page ${p}` }).toBeVisible();
  }
  await app.openLink(`${process.env["MICRO_URL"]}/click`);
  for (let i = 1; i <= 10; i++) {
    await app.tap({ css: "#inc" });
    await expect({ css: "#out" }).toHaveText(String(i));
  }
});
