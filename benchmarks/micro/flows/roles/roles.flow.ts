import { flow } from "spana-test";

export default flow(
  "micro roles: 30 role/name taps + text checks on a large page",
  async ({ app, expect }) => {
    await app.openLink(`${process.env["MICRO_URL"]}/roles`);
    for (let i = 0; i < 30; i++) {
      const n = (i * 37) % 300;
      await app.tap({ role: "button", name: `+ Add item ${n}`, exact: true });
      await expect({ css: "#last" }).toHaveText(String(n));
      await expect({ role: "button", name: `Edit ${n}`, exact: true }).toBeVisible();
    }
  },
);
