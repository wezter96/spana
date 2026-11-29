import { flow } from "spana-test";

export default flow("micro axe: 5 audits", async ({ app, expect }) => {
  for (let i = 0; i < 5; i++) {
    await app.openLink(`${process.env["MICRO_URL"]}/p/${i}`);
    await expect({ css: "main" }).toPassAccessibilityAudit({ severity: "serious" });
  }
});
