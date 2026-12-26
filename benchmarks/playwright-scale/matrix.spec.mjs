import { test as base } from "@playwright/test";
import { buildOps, matrixCases } from "./matrix-ops.mjs";
import { runInPage, runStepByStep } from "./runners.mjs";

/**
 * BENCH_MODE:
 *   fresh   a new browser context and page load per test (Playwright's default `page` fixture)
 *   reuse   one page per worker, reset between tests (matches Spana `contextIsolation: "hydrated"`)
 *   batch   `reuse`, with each flow hand-written as one `page.evaluate` (matches Spana `app.batch()`)
 * BENCH_CAPTURE=1 takes a JPEG after every step; BENCH_FRAMES_DIR also keeps them.
 */
const mode = process.env.BENCH_MODE ?? "fresh";
const capture = (info) =>
  process.env.BENCH_CAPTURE === "1"
    ? { dir: process.env.BENCH_FRAMES_DIR, lane: info.parallelIndex, flow: info.title }
    : undefined;

const test = base.extend({
  workerPage: [
    async ({ browser }, use) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.goto(process.env.BENCH_URL);
      await use(page);
      await context.close();
    },
    { scope: "worker" },
  ],
});

async function resetPage(page) {
  await page.context().clearCookies();
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await window.__spanaReset();
  });
}

for (const c of matrixCases()) {
  if (mode === "fresh") {
    test(c.name, async ({ page }, info) => {
      await page.goto("/");
      await runStepByStep(page, buildOps(c, `p${info.parallelIndex}`), capture(info));
    });
  } else {
    test(c.name, async ({ workerPage }, info) => {
      await resetPage(workerPage);
      const ops = buildOps(c, `p${info.parallelIndex}`);
      if (mode === "batch") await runInPage(workerPage, ops);
      else await runStepByStep(workerPage, ops, capture(info));
    });
  }
}
