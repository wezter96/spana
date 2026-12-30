#!/usr/bin/env bun
/**
 * Runs the 800-flow scale matrix with Playwright Test and Spana against one server and one Chromium
 * build. Variants are interleaved, one run of each per round, so background load hits all of them.
 *
 *   BENCH_ROUNDS=3 bun run.ts            full comparison, writes results.json
 *   BENCH_ONLY=pw-reuse,sp-hydrated ...  a subset, prints only
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { startScaleMatrixServer } from "../scale-matrix/app-server.js";
import { bloodBrowserVersion } from "./blood-version.js";

const here = import.meta.dir;
const matrixDir = resolve(here, "../scale-matrix");
const spanaCli = resolve(here, "../../packages/spana/dist/cli.js");
const playwrightCli = resolve(here, "node_modules/@playwright/test/cli.js");
const ROUNDS = Number(process.env["BENCH_ROUNDS"] ?? 3);
const CAPTURE_ROUNDS = Number(process.env["BENCH_CAPTURE_ROUNDS"] ?? 3);
const only = process.env["BENCH_ONLY"]?.split(",");

interface Variant {
  id: string;
  label: string;
  runner: "playwright" | "spana";
  group: "fresh" | "reuse" | "batch" | "capture";
  engine: "chromium" | "blood-browser";
  workers: number;
  mode: string;
  capture?: "screenshot" | "screencast";
}

const playwright = (
  id: string,
  label: string,
  group: Variant["group"],
  mode: string,
  workers: number,
): Variant => ({
  id,
  label,
  runner: "playwright",
  group,
  engine: "chromium",
  workers,
  mode,
  ...(group === "capture" ? { capture: "screenshot" as const } : {}),
});
const spana = (
  id: string,
  label: string,
  group: Variant["group"],
  mode: string,
  workers: number,
  extra: Partial<Variant> = {},
): Variant => ({
  id,
  label,
  runner: "spana",
  group,
  engine: "chromium",
  workers,
  mode,
  ...extra,
});

/** One count below the machine's threads and one at it, e.g. BENCH_WORKERS=6,12 on 12 threads. */
const WORKERS = (process.env["BENCH_WORKERS"] ?? "16,32").split(",").map(Number);
const CAPTURE_WORKERS = Math.min(...WORKERS);
const blood = { engine: "blood-browser" } as const;
const VARIANTS: Variant[] = [
  ...WORKERS.flatMap((w) => [
    playwright(`pw-fresh-${w}`, "Playwright, new context per test", "fresh", "fresh", w),
    spana(`sp-fresh-${w}`, "Spana, new context per flow", "fresh", "fresh", w),
    spana(`bb-fresh-${w}`, "Spana on Blood Browser, new context", "fresh", "fresh", w, blood),
    playwright(`pw-reuse-${w}`, "Playwright, one page per worker", "reuse", "reuse", w),
    spana(`sp-hydrated-${w}`, "Spana, hydrated", "reuse", "hydrated", w),
    spana(`bb-hydrated-${w}`, "Spana on Blood Browser", "reuse", "hydrated", w, blood),
    playwright(`pw-batch-${w}`, "Playwright, hand-written evaluate", "batch", "batch", w),
    spana(`sp-batch-${w}`, "Spana app.batch()", "batch", "batch", w),
    spana(`bb-batch-${w}`, "Spana app.batch() on Blood Browser", "batch", "batch", w, blood),
  ]),
  playwright(
    "pw-shots",
    "Playwright, page.screenshot per step",
    "capture",
    "reuse",
    CAPTURE_WORKERS,
  ),
  spana("sp-shots", "Spana, screenshot per step", "capture", "hydrated", CAPTURE_WORKERS, {
    capture: "screenshot",
  }),
  spana(
    "bb-shots",
    "Spana on Blood Browser, screenshot per step",
    "capture",
    "hydrated",
    CAPTURE_WORKERS,
    {
      ...blood,
      capture: "screenshot",
    },
  ),
  playwright(
    "pw-fresh-shots",
    "Playwright, screenshot per step",
    "capture",
    "fresh",
    CAPTURE_WORKERS,
  ),
  spana(
    "bb-fresh-shots",
    "Spana on Blood Browser, screenshot per step",
    "capture",
    "fresh",
    CAPTURE_WORKERS,
    {
      engine: "blood-browser",
      capture: "screenshot",
    },
  ),
  spana("sp-cast", "Spana, screencast", "capture", "hydrated", CAPTURE_WORKERS, {
    capture: "screencast",
  }),
  spana("bb-cast", "Spana on Blood Browser, screencast", "capture", "hydrated", CAPTURE_WORKERS, {
    ...blood,
    capture: "screencast",
  }),
];

interface Run {
  wallMs: number;
  passed: number;
  failed: number;
  steps: number;
  load1: number;
  /** Frames in the filmstrip manifest; every step must have one. */
  frames?: number;
  firstError?: string;
}

function exec(cmd: string, args: string[], env: Record<string, string>) {
  return new Promise<{ wallMs: number; stdout: string; stderr: string }>((done) => {
    const t0 = performance.now();
    const child = spawn(cmd, args, { cwd: here, env: { ...process.env, CI: "", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", () => done({ wallMs: Math.round(performance.now() - t0), stdout, stderr }));
  });
}

/** Steps in `matrix-ops.mjs`. Spana reports 16,240: it also counts two launch steps per flow. */
const PLAYWRIGHT_STEPS = 14_640;

async function runPlaywright(v: Variant, url: string, out: string): Promise<Run> {
  const load1 = loadavg()[0] ?? 0;
  const res = await exec("node", [playwrightCli, "test"], {
    BENCH_URL: url,
    BENCH_OUT: out,
    BENCH_MODE: v.mode,
    BENCH_WORKERS: String(v.workers),
    BENCH_CAPTURE: v.capture ? "1" : "",
  });
  const report: unknown = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
  const stats = isRecord(report) && isRecord(report["stats"]) ? report["stats"] : {};
  const passed = Number(stats["expected"] ?? 0);
  const failed = Number(stats["unexpected"] ?? 0) + Number(stats["flaky"] ?? 0);
  const error = failed > 0 ? /"message": "(.{0,300})/.exec(JSON.stringify(report, null, 1)) : null;
  return {
    wallMs: res.wallMs,
    passed,
    failed,
    steps: passed === 800 ? PLAYWRIGHT_STEPS : 0,
    load1,
    ...(error?.[1] ? { firstError: error[1] } : {}),
  };
}

async function runSpana(v: Variant, url: string, out: string): Promise<Run> {
  const load1 = loadavg()[0] ?? 0;
  const config = {
    apps: { web: { url } },
    flowDir: matrixDir,
    platforms: ["web"],
    defaults: { waitTimeout: 5_000, workers: v.workers, maxWorkersPerProcess: v.workers },
    artifacts: {
      outputDir: out,
      screenshot: false,
      ...(v.capture
        ? {
            stepFrames: {
              enabled: true,
              mode: "all",
              captureMode: v.capture,
              format: "jpeg",
              quality: 70,
            },
          }
        : {}),
    },
    execution: {
      web: {
        engine: v.engine === "chromium" ? "cdp" : "blood-browser",
        headless: true,
        contextIsolation: v.mode === "fresh" ? "fresh" : "hydrated",
        freshContextPerFlow: true,
        readyExpression: "typeof window.__spanaBoot === 'function'",
        ...(v.engine === "chromium" ? { warmBrowser: false } : {}),
      },
    },
  };
  const configPath = `${out}.config.mjs`;
  writeFileSync(configPath, `export default ${JSON.stringify(config)};`);
  const flow = v.mode === "batch" ? "scale-matrix-compiled.flow.ts" : "scale-matrix.flow.ts";
  const res = await exec(
    "bun",
    [
      spanaCli,
      "test",
      join(matrixDir, flow),
      "--config",
      configPath,
      "--reporter",
      "json",
      "--workers",
      String(v.workers),
      ...(v.capture ? ["--filmstrip"] : []),
    ],
    {},
  );
  const run: Run = { wallMs: res.wallMs, passed: 0, failed: 0, steps: 0, load1 };
  const line = res.stdout.split("\n").findLast((l) => l.startsWith("{") && l.includes('"results"'));
  const report: unknown = line ? JSON.parse(line) : null;
  const results = isRecord(report) && Array.isArray(report["results"]) ? report["results"] : [];
  for (const r of results) {
    if (!isRecord(r)) continue;
    if (r["status"] === "passed") run.passed++;
    else {
      run.failed++;
      if (isRecord(r["error"])) run.firstError ??= String(r["error"]["message"]).slice(0, 300);
    }
    if (Array.isArray(r["steps"])) run.steps += r["steps"].length;
  }
  if (v.capture) {
    const manifest: unknown = JSON.parse(
      readFileSync(join(out, "filmstrip-manifest.json"), "utf8"),
    );
    run.frames = isRecord(manifest) ? Number(manifest["totalFrames"]) : 0;
  }
  if (results.length === 0) run.firstError = (res.stderr || res.stdout).slice(-300);
  return run;
}

const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

const spanaPkg: unknown = JSON.parse(
  readFileSync(resolve(here, "../../packages/spana/package.json"), "utf8"),
);
const spanaVersion = isRecord(spanaPkg) ? String(spanaPkg["version"]) : "unknown";

const server = await startScaleMatrixServer();
const temp = mkdtempSync(join(tmpdir(), "spana-vs-playwright-"));
const selected = VARIANTS.filter((v) => !only || only.some((o) => v.id.startsWith(o)));
const runs = new Map<string, Run[]>(selected.map((v) => [v.id, []]));
const startedAt = new Date().toISOString();
try {
  for (let round = 0; round < ROUNDS; round++) {
    // Rotate the order so no variant always follows the same neighbour.
    const order = selected.map((_, i) => selected[(i + round * 7) % selected.length]);
    for (const v of order) {
      if (!v || (v.group === "capture" && round >= CAPTURE_ROUNDS)) continue;
      server.emulator.reset();
      const out = join(temp, `${v.id}-${round}`);
      const run = await (v.runner === "playwright" ? runPlaywright : runSpana)(v, server.url, out);
      rmSync(out, { recursive: true, force: true });
      runs.get(v.id)?.push(run);
      console.log(
        `r${round} ${v.id.padEnd(16)} ${String(run.wallMs).padStart(6)} ms  ${run.passed}/800  steps=${run.steps}${run.frames === undefined ? "" : ` frames=${run.frames}`} load=${run.load1.toFixed(1)} ${run.firstError ?? ""}`,
      );
    }
  }
} finally {
  await server.close();
  rmSync(temp, { recursive: true, force: true });
}

const summary = {
  startedAt,
  finishedAt: new Date().toISOString(),
  host: { cpu: cpus()[0]?.model, threads: cpus().length, bun: Bun.version },
  versions: {
    playwright: "1.66.1",
    spana: spanaVersion,
    chromium: "161.0.8219.4 (headless shell r1260, both runners)",
    bloodBrowser: bloodBrowserVersion(),
  },
  workload: { flows: 800, steps: PLAYWRIGHT_STEPS },
  variants: selected.map((v) => {
    const list = runs.get(v.id) ?? [];
    const wall = list.map((r) => r.wallMs);
    return Object.assign({}, v, {
      medianMs: median(wall),
      minMs: Math.min(...wall),
      maxMs: Math.max(...wall),
      cleanRuns: `${list.filter((r) => r.passed === 800).length}/${list.length}`,
      runs: list,
    });
  }),
};
if (!only) writeFileSync(join(here, "results.json"), `${JSON.stringify(summary, null, 2)}\n`);
