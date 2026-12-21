import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w02_01 = flow(
  "02.1 Listings page renders 40 homes and filters by area",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/listings`);
    await expect(tid("result-count")).toHaveText("40 homes");
    await app.fill(tid("search-input"), "Södermalm");
    await expect(tid("result-count")).toHaveText("3 homes");
  },
);

export const w02_02 = flow(
  "02.2 Multi-filter by rooms and property type",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/listings`);
    await app.selectOption(tid("rooms-select"), "4");
    await app.selectOption(tid("type-select"), "Villa");
    await expect(tid("result-count")).toHaveText("5 homes");
  },
);

export const w02_03 = flow("02.3 Empty search state and reset filters", async ({ app, expect }) => {
  await app.openLink(`${BASE}/listings`);
  await app.fill(tid("search-input"), "NonexistentPlaceXYZ");
  await expect(tid("empty-state")).toBeVisible();
  await app.tap(tid("reset-filters"));
  await expect(tid("result-count")).toHaveText("40 homes");
});

export const w02_04 = flow("02.4 Sort selector reorders listings by price", async ({ app }) => {
  await app.openLink(`${BASE}/listings`);
  await app.selectOption(tid("sort-select"), "price-asc");
  const ascFirst = await app.evaluate<string>(
    'document.querySelector(\'[data-testid="listing-title"]\')?.textContent ?? ""',
  );
  await app.selectOption(tid("sort-select"), "price-desc");
  const descFirst = await app.evaluate<string>(
    'document.querySelector(\'[data-testid="listing-title"]\')?.textContent ?? ""',
  );
  if (!ascFirst || !descFirst || ascFirst === descFirst) {
    throw new Error(`expected sort to change first card (${ascFirst} vs ${descFirst})`);
  }
});

export const w02_05 = flow(
  "02.5 Listing detail drawer and favorite toggle",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/listings`);
    await app.tap(tid("open-home-1"));
    await expect(tid("detail-drawer")).toBeVisible();
    await expect(tid("drawer-title")).toContainText("Södermalm");
    await app.tap(tid("fav-toggle"));
    await expect(tid("fav-toggle")).toHaveText("Saved");
    await app.tap(tid("close-drawer"));
    await expect(tid("detail-drawer")).not.toBeVisible();
  },
);

export default [w02_01, w02_02, w02_03, w02_04, w02_05];
