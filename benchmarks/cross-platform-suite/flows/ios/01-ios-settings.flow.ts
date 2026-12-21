import { flow } from "../../../../packages/spana/dist/index.js";

export const i01 = flow("I01 iOS Settings launches and displays General", async ({ expect }) => {
  await expect({ text: "General" }).toBeVisible();
});

export const i02 = flow(
  "I02 iOS Settings navigates General -> About and verifies Name",
  async ({ app, expect }) => {
    await app.tap({ text: "General" });
    await expect({ text: "About" }).toBeVisible();
    await app.tap({ text: "About" });
    await expect({ text: "Name" }).toBeVisible();
  },
);

export const i03 = flow(
  "I03 iOS Settings navigates back from About -> General -> Settings",
  async ({ app, expect }) => {
    await app.tap({ text: "General" });
    await app.tap({ text: "About" });
    await expect({ text: "Name" }).toBeVisible();
    await app.tap({ text: "General" });
    await expect({ text: "About" }).toBeVisible();
  },
);

export const i04 = flow("I04 iOS Settings opens Accessibility section", async ({ app, expect }) => {
  await expect({ text: "Accessibility" }).toBeVisible();
  await app.tap({ text: "Accessibility" });
  await expect({ text: /Display|Motion|VoiceOver/ }).toBeVisible();
  await app.tap({ text: "Settings" });
  await expect({ text: "General" }).toBeVisible();
});

export const i05 = flow(
  "I05 iOS Settings opens General and checks Language & Region",
  async ({ app, expect }) => {
    await app.tap({ text: "General" });
    await expect({ text: /Language & Region|Date & Time/ }).toBeVisible();
  },
);

export default [i01, i02, i03, i04, i05];
