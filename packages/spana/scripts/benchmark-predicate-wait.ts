import { whenObj } from "../src/core/compact.js";
import { DriverError } from "../src/errors.js";
import { runEffectPromise } from "../src/effect/runtime.js";
// Focused wait-detection microbenchmark, NOT whole-E2E throughput. Run without browser tests.
import { writeFileSync } from "node:fs";
import { Effect, Predicate } from "effect";
import { createPromiseApp } from "../src/api/app.js";
import { createLightweightCdpDriver, launchDirectCdpBrowser } from "../src/drivers/cdp-browser.js";
import { parseWebHierarchy } from "../src/drivers/playwright-parser.js";
import { AppSession, waitForFunction } from "../src/effect/index.js";

const baselinePath = process.env["SPANA_BASELINE_APP"];
if (!baselinePath) throw new Error("Set SPANA_BASELINE_APP to the extracted pre-change app.ts");
function isAppModule(value: unknown): value is { createPromiseApp: typeof createPromiseApp } {
  return (
    value !== null &&
    typeof value === "object" &&
    "createPromiseApp" in value &&
    typeof value.createPromiseApp === "function"
  );
}
const loaded: unknown = await import(baselinePath);
if (!isAppModule(loaded)) throw new Error("Invalid baseline module");
const rounds = Number(process.env["BENCH_ROUNDS"] ?? 7);
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new RangeError("Invalid rounds");
const delays = [5, 25, 70, 250, 750];
const browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
const driver = await runEffectPromise(
  createLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, freshContextPerFlow: false }),
);
const config = { parse: parseWebHierarchy, platform: "web" as const };
const before = loaded.createPromiseApp(driver, "about:blank", config);
const after = createPromiseApp(driver, "about:blank", config);
const session = await runEffectPromise(
  AppSession.make(driver, { appId: "about:blank", platform: "web", coordinator: config }),
);
const script = `(() => { globalThis.__spanaProbeCalls++; return performance.now() >= globalThis.__spanaProbeTarget ? { label: "ready", calls: globalThis.__spanaProbeCalls } : false; })()`;
const samples: Array<{
  round: number;
  name: string;
  delay: number;
  elapsedMs: number;
  calls: number;
}> = [];
const names = ["before-fixed100", "after-adaptive", "native-adaptive", "after-fixed100"];
try {
  await runEffectPromise(driver.launchApp("about:blank"));
  const cdpSession = driver.getCdpSession?.();
  if (!cdpSession) throw new Error("CDP session unavailable");
  const version = await cdpSession.send("Browser.getVersion");
  await runEffectPromise(
    Effect.forEach(
      Array.from({ length: rounds }, (_, i) => i),
      (round) => {
        const order = [
          ...names.slice(round % names.length),
          ...names.slice(0, round % names.length),
        ];
        return Effect.forEach(
          delays,
          (delay) =>
            Effect.forEach(
              order,
              (name) =>
                Effect.tryPromise({
                  try: async () => {
                    await runEffectPromise(
                      driver.evaluate(
                        `globalThis.__spanaProbeCalls = 0; globalThis.__spanaProbeTarget = performance.now() + ${delay}`,
                      ),
                    );
                    const start = performance.now();
                    const value: unknown =
                      name === "native-adaptive"
                        ? await runEffectPromise(
                            waitForFunction(script, undefined, { timeout: 2500 }).pipe(
                              Effect.provideService(AppSession, session),
                            ),
                          )
                        : await (name === "before-fixed100" ? before : after).waitForFunction(
                            script,
                            undefined,
                            {
                              timeout: 2500,
                              ...whenObj(name === "after-fixed100", { pollInterval: 100 }),
                            },
                          );
                    const elapsedMs = performance.now() - start;
                    if (
                      value === null ||
                      typeof value !== "object" ||
                      !("label" in value) ||
                      value.label !== "ready" ||
                      !("calls" in value) ||
                      typeof value.calls !== "number"
                    )
                      throw new Error("Predicate semantic mismatch");
                    samples.push({ round, name, delay, elapsedMs, calls: value.calls });
                  },
                  catch: (error) =>
                    new DriverError({
                      message: Predicate.isError(error) ? error.message : String(error),
                    }),
                }).pipe(Effect.orDie),
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
      },
      { concurrency: 1 },
    ),
  );
  const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
  const medians = delays.map((delay) => ({
    delay,
    paths: Object.fromEntries(
      names.map((name) => {
        const xs = samples.filter((s) => s.delay === delay && s.name === name);
        return [
          name,
          { ms: median(xs.map((s) => s.elapsedMs)), calls: median(xs.map((s) => s.calls)) },
        ];
      }),
    ),
  }));
  const text = `${JSON.stringify(
    {
      kind: "predicate-detection microbenchmark, not whole-E2E",
      policy: "25 ms startup probes through 100 ms, then 100 ms aligned cadence",
      recordedAt: new Date().toISOString(),
      bun: Bun.version,
      browser: version,
      baseline: process.env["SPANA_BASELINE_REVISION"] ?? "unspecified",
      rounds,
      delays,
      samples,
      medians,
    },
    null,
    2,
  )}\n`;
  if (process.env["BENCH_OUTPUT"]) writeFileSync(process.env["BENCH_OUTPUT"], text);
  console.log(JSON.stringify(medians, null, 2));
} finally {
  await runEffectPromise(driver.killApp(""));
  await browser.close();
}
