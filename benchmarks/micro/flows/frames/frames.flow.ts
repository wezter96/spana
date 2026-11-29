import { flow } from "spana-test";

export default flow("micro frames: editor with a cross-site iframe", async ({ app, expect }) => {
  await app.openLink(`${process.env["MICRO_URL"]}/editor`);
  const frame = app.frame({ css: "#ed" });
  for (let i = 1; i <= 15; i++) {
    await frame.fill({ css: "#name" }, `n${i}`);
    await frame.tap({ css: "#apply" });
    await frame.expect({ css: "#applied" }).toHaveText(String(i));
    await app.tap({ css: "#save" });
    await expect({ css: "#saved" }).toHaveText(String(i));
  }
});
