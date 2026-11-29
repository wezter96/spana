import { flow } from "spana-test";

export default flow(
  "micro sibling: editor with a sibling-origin iframe",
  async ({ app, expect }) => {
    await app.openLink(
      `${process.env["MICRO_URL"]!.replace("127.0.0.1", "host.app.localhost")}/sibling`,
    );
    const frame = app.frame({ css: "#ed" });
    for (let i = 1; i <= 15; i++) {
      await frame.fill({ css: "#name" }, `n${i}`);
      await frame.tap({ css: "#apply" });
      await frame.expect({ css: "#applied" }).toHaveText(String(i));
      await app.tap({ css: "#save" });
      await expect({ css: "#saved" }).toHaveText(String(i));
    }
  },
);
