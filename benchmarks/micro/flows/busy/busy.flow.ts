import { flow } from "spana-test";

export default flow(
  "micro busy: 3 loads + 20 click + assert, polling and SSE",
  async ({ app, expect }) => {
    for (let p = 0; p < 3; p++) {
      await app.openLink(`${process.env["MICRO_URL"]}/busy?${p}`);
      await expect({ text: "Busy" }).toBeVisible();
    }
    for (let i = 1; i <= 20; i++) {
      await app.tap({ css: "#inc" });
      await expect({ css: "#out" }).toHaveText(String(i));
    }
  },
);
