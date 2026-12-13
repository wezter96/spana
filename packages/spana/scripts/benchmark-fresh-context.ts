#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { Option, Schema } from "effect";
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
import type { RawDriverService } from "../src/drivers/raw-driver.js";

const BASE_URL = (process.env.BASE_URL ?? "http://localhost:4899").replace(/\/$/, "");
const ROUTES = (process.env.ROUTES ?? "/,/bostader,/salj,/kontakt").split(",");
const FLOWS = Number(process.env.FLOWS ?? 20);
const MODES = (process.env.MODES ?? "hot-cache,fresh,fresh-warm").split(",");
const READY =
  process.env.READY ??
  `(() => { const h = document.querySelector("h1"); return !!h && h.getBoundingClientRect().height > 0 && document.readyState !== "loading"; })()`;

const ResourceEntrySchema = Schema.Struct({
  t: Schema.Finite,
  d: Schema.Finite,
});

const ResourceListSchema = Schema.fromJsonString(Schema.Array(ResourceEntrySchema));

const PerfMetricsPayloadSchema = Schema.Struct({
  metrics: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.Finite,
    }),
  ),
});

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

interface StatPair {
  median: number;
  mean: number;
}

interface ModeSummary {
  first: FlowSample | undefined;
  wallMs: StatPair;
  beginMs: StatPair;
  navMs: StatPair;
  readyMs: StatPair;
  resources: StatPair;
  wireBytes: StatPair;
  cachedResources: StatPair;
  compileMs: StatPair;
  scriptMs: StatPair;
}

type CdpSessionLike = NonNullable<ReturnType<NonNullable<RawDriverService["getCdpSession"]>>>;

const median = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

async function waitUntilReady(driver: RawDriverService, route: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await runEffectPromise(driver.evaluate<boolean>(READY)))) {
    if (Date.now() > deadline) throw new Error(`not ready: ${route}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function parseResourceEntries(
  rawJson: string,
): ReadonlyArray<{ readonly t: number; readonly d: number }> {
  const decoded = Schema.decodeOption(ResourceListSchema)(rawJson);
  return Option.getOrElse(decoded, () => []);
}

async function readPerformanceMetrics(
  cdp: CdpSessionLike,
): Promise<ReadonlyArray<{ readonly name: string; readonly value: number }>> {
  const rawMetrics: unknown = await cdp.send("Performance.getMetrics", {}).catch(() => ({
    metrics: [],
  }));
  const decoded = Schema.decodeUnknownOption(PerfMetricsPayloadSchema)(rawMetrics);
  return Option.getOrElse(decoded, () => ({ metrics: [] })).metrics;
}

async function runSingleFlow(
  driver: RawDriverService,
  cdp: CdpSessionLike,
  index: number,
): Promise<FlowSample> {
  const route = ROUTES[index % ROUTES.length] ?? "/";
  const t0 = performance.now();
  if (!driver.beginFlow) throw new Error("driver.beginFlow unavailable");
  await runEffectPromise(driver.beginFlow(`flow-${index}`));
  const t1 = performance.now();
  await cdp.send("Performance.enable", { timeDomain: "timeTicks" }).catch(() => {});
  await runEffectPromise(driver.launchApp(`${BASE_URL}${route}`));
  const t2 = performance.now();
  await waitUntilReady(driver, route);
  const t3 = performance.now();
  const res = await runEffectPromise(
    driver.evaluate<string>(
      `JSON.stringify(performance.getEntriesByType("resource").map((e) => ({ t: e.transferSize, d: e.decodedBodySize })))`,
    ),
  );
  const entries = parseResourceEntries(res);
  const metricList = await readPerformanceMetrics(cdp);
  const metric = (n: string) => metricList.find((m) => m.name === n)?.value ?? 0;

  return {
    wallMs: t3 - t0,
    beginMs: t1 - t0,
    navMs: t2 - t1,
    readyMs: t3 - t2,
    resources: entries.length,
    wireBytes: entries.reduce((a, e) => a + e.t, 0),
    cachedResources: entries.filter((e) => e.t === 0 && e.d > 0).length,
    compileMs: (metric("V8CompileDuration") || 0) * 1000,
    scriptMs: metric("ScriptDuration") * 1000,
  };
}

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
      samples.push(await runSingleFlow(driver, cdp, i));
    }
    const rawPage = driver.getRawPage?.();
    const freshCacheWarm = isRecord(rawPage) ? rawPage["freshCacheWarm"] : undefined;
    console.log(`  [${mode}] cache warm:`, JSON.stringify(freshCacheWarm));
  } finally {
    await runEffectPromise(driver.killApp("")).catch(() => {});
  }
  return samples;
}

function summarizeMode(samples: FlowSample[]): ModeSummary {
  const warm = samples.slice(1);
  const pick = (k: keyof FlowSample): StatPair => ({
    median: +median(warm.map((s) => s[k])).toFixed(1),
    mean: +mean(warm.map((s) => s[k])).toFixed(1),
  });
  return {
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
}

const browser = await launchDirectCdpBrowser({ headless: true });
const out: Record<string, ModeSummary> = {};
try {
  for (const mode of MODES) {
    const samples = await runMode(mode, browser.browserWsUrl);
    const summary = summarizeMode(samples);
    out[mode] = summary;
    console.log(`\n=== ${mode} (${FLOWS} flows, first excluded) ===`);
    for (const [k, v] of Object.entries(summary)) {
      if (k !== "first") console.log(`  ${k.padEnd(16)} ${JSON.stringify(v)}`);
    }
  }
} finally {
  await browser.close();
}
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(out, null, 2));
process.exit(0);
