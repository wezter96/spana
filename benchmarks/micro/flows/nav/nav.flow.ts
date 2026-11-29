import { flow } from "spana-test";

export default flow("micro nav: 20 page loads", async ({ app, expect }) => {
  for (let i = 0; i < 20; i++) {
    await app.openLink(`${process.env["MICRO_URL"]}/p/${i}`);
    await expect({ text: `Page ${i}` }).toBeVisible();
  }
});
