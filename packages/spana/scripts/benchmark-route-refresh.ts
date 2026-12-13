import { DriverError } from "../src/errors.js";
import { runEffectPromise } from "../src/effect/runtime.js";
// Focused route-refresh microbenchmark, NOT whole-E2E performance. Competitors are not imported.
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { Effect, Predicate } from "effect";
import { launchDirectCdpBrowser, createLightweightCdpDriver } from "../src/drivers/cdp-browser.js";
import type { RawDriverService } from "../src/drivers/raw-driver.js";

const baselinePath = process.env["SPANA_BASELINE_DRIVER"];
if (!baselinePath)
  throw new Error("Set SPANA_BASELINE_DRIVER to the extracted baseline driver source");
type Factory = typeof createLightweightCdpDriver;
function isDriverModule(value: unknown): value is { makeLightweightCdpDriver: Factory } {
  return (
    value !== null &&
    typeof value === "object" &&
    "makeLightweightCdpDriver" in value &&
    typeof value.makeLightweightCdpDriver === "function"
  );
}
const loaded: unknown = await import(baselinePath);
if (!isDriverModule(loaded)) throw new TypeError("Baseline module has no driver factory");
const baselineFactory = loaded.makeLightweightCdpDriver;
const rounds = Number(process.env["BENCH_ROUNDS"] ?? 7);
const requests = Number(process.env["BENCH_REQUESTS"] ?? 50);
if (![rounds, requests].every((n) => Number.isSafeInteger(n) && n > 0))
  throw new RangeError("Invalid sample counts");
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) =>
    new URL(req.url).pathname === "/"
      ? new Response("<!doctype html><title>route refresh</title>", {
          headers: { "content-type": "text/html" },
        })
      : Response.json({ value: 1 }, { headers: { "cache-control": "no-store" } }),
});
const browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
const samples: Record<string, Array<{ ms: number; pauses: number; value: number }>> = {
  before: [],
  after: [],
};
const factories: Record<string, Factory> = {
  before: baselineFactory,
  after: createLightweightCdpDriver,
};
async function sample(factory: Factory) {
  let driver: RawDriverService | undefined;
  try {
    driver = await runEffectPromise(
      factory({
        cdpUrl: browser.browserWsUrl,
        baseUrl: server.url.toString(),
        freshContextPerFlow: false,
        useBrowserContexts: true,
      }),
    );
    await runEffectPromise(driver.launchApp(server.url.toString()));
    await runEffectPromise(
      driver.route!("**/api/keep*", (route) => route.fulfill({ json: { value: 2 } })),
    );
    await runEffectPromise(driver.route!(/unused-broad-route/, async () => {}));
    await runEffectPromise(driver.unroute!(/unused-broad-route/));
    // Warm networking outside the sample; every timed request remains no-store.
    await runEffectPromise(driver.evaluate("fetch('/asset?warm').then(r=>r.json())"));
    let pauses = 0;
    const unsubscribe = driver.getCdpSession!().on("Fetch.requestPaused", () => {
      pauses += 1;
    });
    const start = performance.now();
    const value = await runEffectPromise(
      driver.evaluate<number>(`(async () => {
      let sum = 0;
      for (let i = 0; i < ${requests}; i++) {
        const response = await fetch((i % 10 === 0 ? '/api/keep' : '/asset') + '?i=' + i);
        sum += (await response.json()).value;
      }
      return sum;
    })()`),
    );
    const ms = performance.now() - start;
    unsubscribe();
    if (value !== requests + Math.ceil(requests / 10))
      throw new Error(`Semantic mismatch: ${value}`);
    return { ms, pauses, value };
  } finally {
    if (driver) await runEffectPromise(driver.killApp(""));
  }
}
try {
  const versionDriver = await runEffectPromise(
    createLightweightCdpDriver({ cdpUrl: browser.browserWsUrl }),
  );
  const version = await versionDriver.getCdpSession!().send("Browser.getVersion");
  await runEffectPromise(versionDriver.killApp(""));
  // Dependency is intentional: run one browser workload at a time; rotate order between rounds.
  await runEffectPromise(
    Effect.forEach(
      Array.from({ length: rounds }, (_, i) => i),
      (round) =>
        Effect.forEach(
          round % 2 ? ["after", "before"] : ["before", "after"],
          (name) =>
            Effect.tryPromise({
              try: async () => {
                samples[name]!.push(await sample(factories[name]!));
              },
              catch: (error) =>
                new DriverError({
                  message: Predicate.isError(error) ? error.message : String(error),
                }),
            }).pipe(Effect.orDie),
          { concurrency: 1 },
        ),
      { concurrency: 1 },
    ),
  );
  const median = (values: number[]) =>
    values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
  const result = {
    kind: "route-refresh microbenchmark, not whole-E2E",
    recordedAt: new Date().toISOString(),
    bun: Bun.version,
    browser: version,
    cpu: cpus()[0]?.model,
    baseline: process.env["SPANA_BASELINE_REVISION"] ?? "unspecified",
    rounds,
    requests,
    samples,
    medianMs: Object.fromEntries(
      Object.entries(samples).map(([name, xs]) => [name, median(xs.map((x) => x.ms))]),
    ),
  };
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (process.env["BENCH_OUTPUT"]) writeFileSync(process.env["BENCH_OUTPUT"], text);
  console.log(text);
} finally {
  await browser.close();
  await server.stop(true);
}
