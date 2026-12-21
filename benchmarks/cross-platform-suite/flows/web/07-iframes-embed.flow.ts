import { flow } from "../../../../packages/spana/dist/index.js";

const BASE = process.env.BENCH_URL || "http://127.0.0.1:4510";
const tid = (testID: string) => ({ testID });

export const w07_01 = flow(
  "07.1 Same-origin calculator iframe computes monthly cost",
  async ({ app }) => {
    await app.openLink(`${BASE}/embed`);
    const frame = app.frame({ css: "#calc-local" });
    await frame.fill(tid("calc-loan"), "4000000");
    await frame.fill(tid("calc-rate"), "4.5");
    await frame.tap(tid("calc-btn"));
    await frame.expect(tid("calc-out")).toHaveText("15000 kr/mo");
  },
);

export const w07_02 = flow(
  "07.2 Cross-origin OOPIF calculator iframe computes monthly cost",
  async ({ app }) => {
    await app.openLink(`${BASE}/embed`);
    const frame = app.frame({ css: "#calc-xorigin" });
    await frame.fill(tid("calc-loan"), "5000000");
    await frame.fill(tid("calc-rate"), "3.0");
    await frame.tap(tid("calc-btn"));
    await frame.expect(tid("calc-out")).toHaveText("12500 kr/mo");
  },
);

export const w07_03 = flow(
  "07.3 Preview preset bar toggles desktop and mobile",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/embed`);
    await expect(tid("preset-active")).toHaveText("desktop");
    await app.tap(tid("preset-mobile"));
    await expect(tid("preset-active")).toHaveText("mobile");
    await app.tap(tid("preset-desktop"));
    await expect(tid("preset-active")).toHaveText("desktop");
  },
);

export const w07_04 = flow(
  "07.4 Copy share link updates live status region",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/embed`);
    await app.tap(tid("copy-share"));
    await expect(tid("share-status")).toHaveText("Link copied");
  },
);

export const w07_05 = flow(
  "07.5 Property rate table toggles ascending/descending sort",
  async ({ app, expect }) => {
    await app.openLink(`${BASE}/embed`);
    const firstAsc = await app.evaluate<string>(
      'document.querySelector(\'[data-testid="rate-tbody"] tr td:last-child\')?.textContent ?? ""',
    );
    if (firstAsc !== "3.1%") throw new Error(`expected 3.1% first, got ${firstAsc}`);
    await app.tap(tid("sort-rate"));
    await expect(tid("rate-r3")).toBeVisible();
    const firstDesc = await app.evaluate<string>(
      'document.querySelector(\'[data-testid="rate-tbody"] tr td:last-child\')?.textContent ?? ""',
    );
    if (firstDesc !== "3.8%") throw new Error(`expected 3.8% first, got ${firstDesc}`);
  },
);

export default [w07_01, w07_02, w07_03, w07_04, w07_05];
