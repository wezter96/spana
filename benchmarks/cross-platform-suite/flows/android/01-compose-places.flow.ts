import { flow } from "../../../../packages/spana/dist/index.js";

export const a01 = flow(
  "A01 Home screen renders ComposeApp title, hero, and 100 places",
  async ({ expect }) => {
    await expect({ text: "ComposeApp" }).toBeVisible();
    await expect({ text: "Where to next?" }).toBeVisible();
    await expect({ text: "100 places" }).toBeVisible();
  },
);

export const a02 = flow("A02 FAB button increments click counter", async ({ app, expect }) => {
  await expect({ text: "ComposeApp" }).toBeVisible();
  await app.tap({ accessibilityLabel: "Add" });
  await expect({ text: /FAB clicks: [1-9]\d*/ }).toBeVisible();
});

export const a03 = flow(
  "A03 Filter chips toggle Saved view and back to All",
  async ({ app, expect }) => {
    await app.tap({ text: /Saved \d+/ });
    await app.tap({ text: "All" });
    await expect({ text: "100 places" }).toBeVisible();
  },
);

export const a04 = flow(
  "A04 Bottom tabs navigate Home -> Trips -> Settings -> Home",
  async ({ app, expect }) => {
    await app.tap({ text: "Trips" });
    await app.tap({ text: "Settings" });
    await app.tap({ text: "Home" });
    await expect({ text: "Where to next?" }).toBeVisible();
  },
);

export const a05 = flow("A05 Scroll places list reveals deeper items", async ({ app, expect }) => {
  await expect({ text: "Where to next?" }).toBeVisible();
  await app.swipe("up");
  await expect({ text: /Item \d+/ }).toBeVisible();
  await app.swipe("down");
  await expect({ text: "ComposeApp" }).toBeVisible();
});

export const a06 = flow(
  "A06 Shader tab renders and returns cleanly to Home",
  async ({ app, expect }) => {
    await app.tap({ text: "Shader" });
    await app.tap({ text: "Home" });
    await expect({ text: "ComposeApp" }).toBeVisible();
  },
);

export default [a01, a02, a03, a04, a05, a06];
