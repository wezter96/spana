import { flow } from "spana-test";

export default flow("micro cold: open and assert once", async ({ app, expect }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/p/0`);
  await expect({ text: "Page 0" }).toBeVisible();
});
