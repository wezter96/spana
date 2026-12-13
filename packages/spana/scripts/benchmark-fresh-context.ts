#!/usr/bin/env bun
import { runEffectPromise } from "../src/effect/runtime.js";
/**
 * Fresh vs hot-cache per-flow cost on a real app page.
 *
 *   BASE_URL=http://localhost:4899 ROUTES=/,/bostader FLOWS=20 \
 *     flock /tmp/spana-bench.lock bun scripts/benchmark-fresh-context.ts
 *
 * For each mode it runs FLOWS flows (beginFlow → launchApp(route) → wait for a visible <h1>)
 * on one Direct CDP driver, and reports per flow: wall time, beginFlow time, navigation time,
 * resource count, bytes over the wire vs from cache, and V8 compile / script time from
 * Performance.getMetrics. The first flow of each mode is reported but left out of the medians.
 *
 * MODES=hot-cache,fresh,fresh-warm (fresh-warm = fresh with the experimental freshCacheWarm)
 */
import { isRecord } from "../src/core/type-guards.js";
import { launchDirectCdpBrowser, createLightweightCdpDriver } from "../src/drivers/cdp-browser.js";

const BASE_URL = (process.env.BASE_URL ?? "http://localhost:4899").replace(/\/$/, "");
const ROUTES = (process.env.ROUTES ?? "/,/bostader,/salj,/kontakt").split(",");
const FLOWS = Number(process.env.FLOWS ?? 20);
const MODES = (process.env.MODES ?? "hot-cache,fresh,fresh-warm").split(",");
const READY =
  process.env.READY ??
  `(() => { const h = document.querySelector("h1"); return !!h && h.getBoundingClientRect().height > 0 && document.readyState !== "loading"; })()`;

interface FlowSample {
  wallMs: number;
  beginMs: number;
  navMs: number;
  readyMs: number;
  resources: number;
  wireBytes: number;
  cachedResources: number;
  compileMs: number;
  scriptMs: number;
}

const median = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

async function runMode(mode: string, wsUrl: string): Promise<FlowSample[]> {
  const contextIsolation = mode.startsWith("fresh") ? "fresh" : "hot-cache";
  const driver = await runEffectPromise(
    createLightweightCdpDriver({
      cdpUrl: wsUrl,
      baseUrl: BASE_URL,
      useBrowserContexts: true,
      freshContextPerFlow: true,
      contextIsolation,
      waitUntil: "domcontentloaded",
      freshCacheWarm: mode === "fresh-warm",
    }),
  );
  const cdp = driver.getCdpSession?.();
  if (!cdp) throw new Error("CDP session unavailable");
  const samples: FlowSample[] = [];
  try {
    for (let i = 0; i < FLOWS; i++) {
      const route = ROUTES[i % ROUTES.length] ?? "/";
      const t0 = performance.now();
      if (!driver.beginFlow) throw new Error("driver.beginFlow unavailable");
      await runEffectPromise(driver.beginFlow(`flow-${i}`));
      const t1 = performance.now();
      await cdp.send("Performance.enable", { timeDomain: "timeTicks" }).catch(() => {});
      await runEffectPromise(driver.launchApp(`${BASE_URL}${route}`));
      const t2 = performance.now();
      const deadline = Date.now() + 15_000;
      while (!(await runEffectPromise(driver.evaluate<boolean>(READY)))) {
        if (Date.now() > deadline) throw new Error(`not ready: ${route}`);
        await new Promise((r) => setTimeout(r, 10));
      }
      const t3 = performance.now();
      const res = await runEffectPromise(
        driver.evaluate<string>(
          `JSON.stringify(performance.getEntriesByType("resource").map((e) => ({ t: e.transferSize, d: e.decodedBodySize })))`,
        ),
      );
      const parsedEntries: unknown = JSON.parse(res);
      const entries: Array<{ t: number; d: number }> = [];
      if (Array.isArray(parsedEntries)) {
        for (const item of parsedEntries) {
          if (isRecord(item) && typeof item["t"] === "number" && typeof item["d"] === "number") {
            entries.push({ t: item["t"], d: item["d"] });
          }
        }
      }
      const rawMetrics: unknown = await cdp.send("Performance.getMetrics", {}).catch(() => ({
        metrics: [],
      }));
      const metricList: Array<{ name: string; value: number }> = [];
      if (isRecord(rawMetrics) && Array.isArray(rawMetrics["metrics"])) {
        for (const m of rawMetrics["metrics"]) {
          if (isRecord(m) && typeof m["name"] === "string" && typeof m["value"] === "number") {
            metricList.push({ name: m["name"], value: m["value"] });
          }
        }
      }
      const metric = (n: string) => metricList.find((m) => m.name === n)?.value ?? 0;
      samples.push({
        wallMs: t3 - t0,
        beginMs: t1 - t0,
        navMs: t2 - t1,
        readyMs: t3 - t2,
        resources: entries.length,
        wireBytes: entries.reduce((a, e) => a + e.t, 0),
        cachedResources: entries.filter((e) => e.t === 0 && e.d > 0).length,
        compileMs: (metric("V8CompileDuration") || 0) * 1000,
        scriptMs: metric("ScriptDuration") * 1000,
      });
    }
    console.log(
      `  [${mode}] cache warm:`,
      JSON.stringify(
        (() => {
          const raw = driver.getRawPage?.();
          return isRecord(raw) ? raw["freshCacheWarm"] : undefined;
        })(),
      ),
    );
  } finally {
    await runEffectPromise(driver.killApp("")).catch(() => {});
  }
  return samples;
}

const browser = await launchDirectCdpBrowser({ headless: true });
const out: Record<string, unknown> = {};
try {
  for (const mode of MODES) {
    const samples = await runMode(mode, browser.browserWsUrl);
    const warm = samples.slice(1);
    const pick = (k: keyof FlowSample) => ({
      median: +median(warm.map((s) => s[k])).toFixed(1),
      mean: +mean(warm.map((s) => s[k])).toFixed(1),
    });
    const summary = {
      first: samples[0],
      wallMs: pick("wallMs"),
      beginMs: pick("beginMs"),
      navMs: pick("navMs"),
      readyMs: pick("readyMs"),
      resources: pick("resources"),
      wireBytes: pick("wireBytes"),
      cachedResources: pick("cachedResources"),
      compileMs: pick("compileMs"),
      scriptMs: pick("scriptMs"),
    };
    out[mode] = summary;
    console.log(`\n=== ${mode} (${FLOWS} flows, first excluded) ===`);
    for (const [k, v] of Object.entries(summary)) {
      if (k !== "first") console.log(`  ${k.padEnd(16)} ${JSON.stringify(v)}`);
    }
  }
} finally {
  await browser.close?.();
}
if (process.env.OUT) await Bun.write(process.env.OUT, JSON.stringify(out, null, 2));
process.exit(0);
