#!/usr/bin/env bun
/**
 * Live side-by-side comparison of `spana fuzz` (Direct CDP Chromium) vs Bombadil v0.9.0
 * against the self-contained `buggy-shop-server.ts` fixture.
 *
 *   bun benchmarks/fuzz-comparison/run.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { captureProvenance } from "../enterprise-repro/provenance.js";
import { createCdpApp } from "../../packages/spana/src/drivers/cdp-embed.js";
import { runFuzzSession } from "../../packages/spana/src/fuzz/runner.js";
import { startBuggyShopServer } from "./buggy-shop-server.js";
import shopSpec from "./spana.fuzz.js";

interface BenchmarkRow {
  readonly id: string;
  readonly tool: string;
  readonly mode: string;
  readonly status: "violation" | "clean" | "error" | "skipped";
  readonly wallMs: number;
  readonly steps: number | null;
  readonly actionsPerSecond: number | null;
  readonly uniqueStates: number | null;
  readonly violation: string | null;
  readonly originalTraceSteps: number | null;
  readonly shrunkTraceSteps: number | null;
  readonly notes: string;
}

const BOMBADIL_BIN = existsSync("/tmp/bombadil-v090/bombadil-aarch64-darwin")
  ? "/tmp/bombadil-v090/bombadil-aarch64-darwin"
  : "bombadil";

async function runSpanaRow(
  url: string,
  opts: {
    id: string;
    mode: string;
    customSpec: boolean;
    shrink: boolean;
    seed: number;
    maxSteps: number;
  },
): Promise<BenchmarkRow> {
  const session = await createCdpApp({
    baseUrl: url,
    headless: true,
    contextIsolation: "hot-cache",
    freshContextPerFlow: true,
  });
  try {
    const { app } = session;
    await app.openLink(url);
    const t0 = performance.now();
    const res = await runFuzzSession({
      app,
      platform: "web",
      startUrl: url,
      seed: opts.seed,
      maxSteps: opts.maxSteps,
      timeoutMs: 15_000,
      ...(opts.customSpec ? { spec: shopSpec } : {}),
      shrink: opts.shrink,
      shrinkOptions: { maxAttempts: 40, timeoutMs: 10_000 },
      resetApp: async () => {
        await app.openLink(url);
      },
    });
    const wallMs = Math.round((performance.now() - t0) * 10) / 10;
    const first = res.violations[0];
    return {
      id: opts.id,
      tool: "spana fuzz (Direct CDP Chromium)",
      mode: opts.mode,
      status: first ? "violation" : "clean",
      wallMs,
      steps: res.steps,
      actionsPerSecond: res.actionsPerSecond,
      uniqueStates: res.uniqueStates,
      violation: first ? `${first.propertyName}: ${first.reason}` : null,
      originalTraceSteps: first ? first.originalTrace.length : null,
      shrunkTraceSteps: first ? first.shrunkTrace.length : null,
      notes: first
        ? `Exported runnable .flow.ts (${first.shrunkTrace.length} steps, shrink=${first.shrinkReason ?? "off"})`
        : `Completed ${res.steps} steps (${res.endReason})`,
    };
  } finally {
    await session.close();
  }
}

function findBombadilChrome(): { path: string; variant: "headless-shell" | "full" } | null {
  const envChrome = process.env["CHROME"];
  if (envChrome && existsSync(envChrome)) {
    return {
      path: envChrome,
      variant: envChrome.includes("headless-shell") ? "headless-shell" : "full",
    };
  }
  const shellPath =
    "/Users/anton/Library/Caches/spana/browsers/headless-shell-159.0.8154.59/chrome-headless-shell-mac-arm64/chrome-headless-shell";
  if (existsSync(shellPath)) {
    return { path: shellPath, variant: "headless-shell" };
  }
  for (const c of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ]) {
    if (existsSync(c)) return { path: c, variant: "full" };
  }
  return null;
}

function runBombadilRow(url: string): BenchmarkRow {
  const versionCheck = spawnSync(BOMBADIL_BIN, ["--version"], { encoding: "utf8" });
  if (versionCheck.error || versionCheck.status !== 0) {
    return {
      id: "bombadil-default",
      tool: "Bombadil",
      mode: "zero-spec default (--no-screenshots --exit-on-violation)",
      status: "skipped",
      wallMs: 0,
      steps: null,
      actionsPerSecond: null,
      uniqueStates: null,
      violation: null,
      originalTraceSteps: null,
      shrunkTraceSteps: null,
      notes: `Bombadil binary unavailable: ${versionCheck.error?.message ?? versionCheck.stderr.trim()}`,
    };
  }
  const chrome = findBombadilChrome();
  if (!chrome) {
    return {
      id: "bombadil-default",
      tool: `Bombadil (${versionCheck.stdout.trim()})`,
      mode: "zero-spec default",
      status: "skipped",
      wallMs: 0,
      steps: null,
      actionsPerSecond: null,
      uniqueStates: null,
      violation: null,
      originalTraceSteps: null,
      shrunkTraceSteps: null,
      notes: "No Chrome/Chromium binary found for Bombadil.",
    };
  }
  const version = versionCheck.stdout.trim();
  const temp = mkdtempSync(join(tmpdir(), "bombadil-bench-"));
  const tracePath = join(temp, "trace.bin");
  try {
    const t0 = performance.now();
    const run = spawnSync(
      BOMBADIL_BIN,
      [
        "browser",
        "test",
        "--headless",
        "--no-screenshots",
        "--chrome-variant",
        chrome.variant,
        "--no-sandbox",
        "--exit-on-violation",
        "--time-limit",
        "10s",
        "--output-path",
        tracePath,
        "--output-path-overwrite",
        url,
      ],
      { encoding: "utf8", timeout: 25_000, env: { ...process.env, CHROME: chrome.path } },
    );
    const wallMs = Math.round((performance.now() - t0) * 10) / 10;
    const combined = `${run.stdout}\n${run.stderr}`;
    const driverStalled = /time limit reached while waiting for driver/i.test(combined);
    const hasTrace = existsSync(tracePath);
    let traceStates: number | null = null;
    if (hasTrace && !driverStalled) {
      const inspect = spawnSync(BOMBADIL_BIN, ["trace", tracePath], { encoding: "utf8" });
      if (inspect.status === 0) {
        traceStates = inspect.stdout.split("\n").filter((l) => /^\s*state\b/i.test(l)).length;
      }
    }
    const isSetupError =
      driverStalled ||
      (/failed to locate|Error:|no such file|could not/i.test(combined) &&
        !/violation/i.test(combined));
    const violated = !isSetupError && /violation/i.test(combined);
    const snippet = driverStalled
      ? `Bombadil stalled waiting for driver on ${chrome.variant} (Chrome 159 / macOS 27.3); 0 states captured in 10s.`
      : combined
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-5)
          .join(" | ")
          .slice(0, 280);
    return {
      id: "bombadil-default",
      tool: `Bombadil (${version})`,
      mode: `zero-spec default (${chrome.variant}, --no-screenshots, --exit-on-violation, 10s limit)`,
      status: isSetupError
        ? "error"
        : violated
          ? "violation"
          : run.status === 0
            ? "clean"
            : "error",
      wallMs,
      steps: traceStates,
      actionsPerSecond:
        traceStates !== null && wallMs > 0
          ? Math.round((traceStates / (wallMs / 1000)) * 10) / 10
          : null,
      uniqueStates: null,
      violation: violated ? snippet : null,
      originalTraceSteps: traceStates,
      shrunkTraceSteps: null,
      notes: snippet || `exit=${run.status}`,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const shop = await startBuggyShopServer();
const provenance = captureProvenance();
const rows: BenchmarkRow[] = [];

try {
  // 1. Spana zero-spec default exploration (same goal as zero-spec Bombadil: catch runtime/console errors)
  rows.push(
    await runSpanaRow(shop.url, {
      id: "spana-default-no-shrink",
      mode: "zero-spec default (no shrink, seed 42, max 100 steps)",
      customSpec: false,
      shrink: false,
      seed: 42,
      maxSteps: 100,
    }),
  );

  // 2. Spana custom spec (cart underflow + stuck checkout + runtime errors) WITH ddmin shrink
  rows.push(
    await runSpanaRow(shop.url, {
      id: "spana-spec-shrink",
      mode: "custom spana.fuzz.ts + ddmin shrink (seed 42)",
      customSpec: true,
      shrink: true,
      seed: 42,
      maxSteps: 100,
    }),
  );

  // 3. Spana throughput probe (no shrink, allow console errors, 60 steps)
  rows.push(
    await runSpanaRow(shop.url, {
      id: "spana-throughput-60",
      mode: "throughput sample (custom spec, 60 max steps, seed 101)",
      customSpec: true,
      shrink: false,
      seed: 101,
      maxSteps: 60,
    }),
  );

  // 4. Bombadil v0.9.0 zero-spec default exploration
  rows.push(runBombadilRow(shop.url));
} finally {
  await shop.close();
}

const outPath = resolve(import.meta.dir, "results.json");
const payload = {
  recordedAt: new Date().toISOString(),
  provenance,
  fixture: "benchmarks/fuzz-comparison/buggy-shop-server.ts",
  rows,
};
writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
console.log(readFileSync(outPath, "utf8"));
