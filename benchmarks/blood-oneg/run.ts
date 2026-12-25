#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { benchmarkONegativeAppLatency, type OnegAppLatencyResult } from "./micro-latency.js";

const here = import.meta.dir;
const cli = resolve(here, "../../packages/spana/dist/cli.js");
const ONEG_DIST_DIR = process.env["ONEG_DIST_DIR"] ?? "../o-negative-2/dist/linux";
const BLOODVER_WASM_PATH = process.env["BLOODVER_WASM_PATH"] ?? "../bloodver/bloodver.wasm";

function parseLastJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && Array.isArray(parsed["results"])) return parsed;
    } catch {
      // continue scanning
    }
  }
  return null;
}

interface CliRunOutcome {
  status: number | null;
  wallMs: number;
  passed: number;
  failed: number;
  totalFlows: number;
  stdout: string;
  stderr: string;
  outDir: string;
}

async function runSpanaCli(
  flowFile: string,
  config: Record<string, unknown>,
  extraArgs: string[] = [],
): Promise<CliRunOutcome> {
  const dir = mkdtempSync(join(tmpdir(), "spana-blood-bench-"));
  const outDir = join(dir, "out");
  const rawArtifacts = config["artifacts"];
  const artifactsObj = isRecord(rawArtifacts) ? rawArtifacts : {};
  const fullConfig = {
    ...config,
    artifacts: { ...artifactsObj, outputDir: outDir },
  };
  const cfgPath = join(dir, "spana.config.mjs");
  writeFileSync(cfgPath, `export default ${JSON.stringify(fullConfig)};`);

  const t0 = performance.now();
  const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (done) => {
      const child = spawn(
        "bun",
        [cli, "test", flowFile, "--config", cfgPath, "--reporter", "json", ...extraArgs],
        { env: { ...process.env, CI: "" } },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (status) => done({ status, stdout, stderr }));
    },
  );
  const wallMs = Math.round(performance.now() - t0);
  const parsed = parseLastJson(res.stdout);
  const list = parsed && Array.isArray(parsed["results"]) ? parsed["results"] : [];
  let passed = 0;
  let failed = 0;
  for (const r of list) {
    if (!isRecord(r)) continue;
    if (r["status"] === "passed") passed++;
    else if (r["status"] === "failed") failed++;
  }
  const keepOut = extraArgs.includes("--filmstrip");
  if (!keepOut) {
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    status: res.status,
    wallMs,
    passed,
    failed,
    totalFlows: list.length,
    stdout: res.stdout,
    stderr: res.stderr,
    outDir,
  };
}

const onegLatency: OnegAppLatencyResult[] = [];
const onegParallel: Array<Record<string, unknown>> = [];
const onegAppsCli: Array<Record<string, unknown>> = [];
let onegFilmstrip: Record<string, unknown> | null = null;
let bloodverWasm: Record<string, unknown> | null = null;

// 1. O-negative protocol v1 latency micro-benchmark across real Blood binaries
const onegApps = ["gallery", "notes", "workbench"];
const availableApps = onegApps.filter((a) => existsSync(join(ONEG_DIST_DIR, a, a)));
if (availableApps.length === 0) {
  console.log(`Skipping O-negative benchmarks: no binaries found under ${ONEG_DIST_DIR}`);
} else {
  for (const app of availableApps) {
    const bin = join(ONEG_DIST_DIR, app, app);
    console.log(`\n[oneg latency] ${app} (${bin})...`);
    const lat = await benchmarkONegativeAppLatency(app, bin, 8);
    onegLatency.push(lat);
    console.log(
      `  launch=${lat.launchMs}ms tree=${lat.metrics["tree"]?.medianMs}ms tap=${lat.metrics["tap"]?.medianMs}ms dark=${lat.metrics["dark"]?.medianMs}ms shot=${lat.metrics["shot"]?.medianMs}ms reset=${lat.metrics["reset"]?.medianMs}ms doubled=${lat.doubledTestIds} frames=${lat.profiler.frameCount}`,
    );
  }

  // 2. Multi-flow parallel scaling on gallery (1w / 4w / 8w sharing 1 headless Xvfb)
  const galleryBin = join(ONEG_DIST_DIR, "gallery", "gallery");
  if (existsSync(galleryBin)) {
    for (const workers of [1, 4, 8]) {
      console.log(`\n[oneg cli] gallery.flow.ts workers=${workers}...`);
      const run = await runSpanaCli(
        resolve(here, "gallery.flow.ts"),
        {
          apps: {
            linux: {
              appPath: galleryBin,
              engine: "o-negative",
              headless: true,
              xvfb: true,
              reuseRunningApp: true,
            },
          },
          platforms: ["linux"],
          defaults: { waitTimeout: 10_000, workers },
        },
        ["--workers", String(workers)],
      );
      onegParallel.push({
        app: "gallery",
        workers,
        wallMs: run.wallMs,
        passed: run.passed,
        failed: run.failed,
        totalFlows: run.totalFlows,
      });
      console.log(
        `  status=${run.status} wall=${run.wallMs}ms flows=${run.passed}/${run.totalFlows}`,
      );
      if (run.status !== 0) console.error(run.stderr.slice(-800), run.stdout.slice(-800));
    }

    // 3. Every-step filmstrip on live Blood gallery app
    console.log(`\n[oneg filmstrip] gallery.flow.ts...`);
    const film = await runSpanaCli(
      resolve(here, "gallery.flow.ts"),
      {
        apps: {
          linux: {
            appPath: galleryBin,
            engine: "o-negative",
            headless: true,
            xvfb: true,
            reuseRunningApp: true,
          },
        },
        platforms: ["linux"],
        defaults: { waitTimeout: 10_000, workers: 1 },
        artifacts: {
          screenshot: false,
          stepFrames: {
            enabled: true,
            mode: "all",
            format: "png",
            deduplicate: true,
            annotate: true,
            appLabel: "O-negative Gallery",
          },
        },
      },
      ["--filmstrip"],
    );
    let totalFrames = 0;
    let dedupedFrames = 0;
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(join(film.outDir, "filmstrip-manifest.json"), "utf8"),
      );
      if (isRecord(parsed)) {
        totalFrames = typeof parsed["totalFrames"] === "number" ? parsed["totalFrames"] : 0;
        dedupedFrames = typeof parsed["dedupedFrames"] === "number" ? parsed["dedupedFrames"] : 0;
      }
    } catch {
      // ignore if manifest missing
    }
    onegFilmstrip = {
      app: "gallery",
      wallMs: film.wallMs,
      passed: film.passed,
      failed: film.failed,
      totalFrames,
      dedupedFrames,
    };
    console.log(
      `  status=${film.status} wall=${film.wallMs}ms frames=${totalFrames} deduped=${dedupedFrames}`,
    );
    rmSync(resolve(film.outDir, ".."), { recursive: true, force: true });
  }

  // 4. Real Spana CLI runs on notes and workbench
  for (const appName of ["notes", "workbench"]) {
    const bin = join(ONEG_DIST_DIR, appName, appName);
    const flowPath = resolve(here, `${appName}.flow.ts`);
    if (!existsSync(bin) || !existsSync(flowPath)) continue;
    console.log(`\n[oneg cli] ${appName}.flow.ts workers=1...`);
    const run = await runSpanaCli(
      flowPath,
      {
        apps: {
          linux: {
            appPath: bin,
            engine: "o-negative",
            headless: true,
            xvfb: true,
            reuseRunningApp: true,
          },
        },
        platforms: ["linux"],
        defaults: { waitTimeout: 10_000, workers: 1 },
      },
      ["--workers", "1"],
    );
    onegAppsCli.push({
      app: appName,
      workers: 1,
      wallMs: run.wallMs,
      passed: run.passed,
      failed: run.failed,
      totalFlows: run.totalFlows,
    });
    console.log(
      `  status=${run.status} wall=${run.wallMs}ms flows=${run.passed}/${run.totalFlows}`,
    );
    if (run.status !== 0) console.error(run.stderr.slice(-800), run.stdout.slice(-800));
  }
}

// 5. Blood WASM matrix suite (576 SemVer cases with linear-memory snapshots)
if (!existsSync(BLOODVER_WASM_PATH)) {
  console.log(`Skipping Bloodver WASM benchmark: missing ${BLOODVER_WASM_PATH}`);
} else {
  console.log(`\n[blood wasm] bloodver.flow.ts (576 cases, ${BLOODVER_WASM_PATH})...`);
  const wasmRun = await runSpanaCli(
    resolve(here, "bloodver.flow.ts"),
    {
      apps: {
        wasm: {
          modulePath: BLOODVER_WASM_PATH,
          runtime: "in-process",
          entryExport: "__wasm_call_ctors",
          snapshotMemory: true,
        },
      },
      platforms: ["wasm"],
      defaults: { waitTimeout: 5_000, workers: 1 },
    },
    ["--workers", "1"],
  );
  const fps =
    wasmRun.wallMs > 0 ? Number((wasmRun.passed / (wasmRun.wallMs / 1000)).toFixed(1)) : 0;
  bloodverWasm = {
    modulePath: BLOODVER_WASM_PATH,
    wallMs: wasmRun.wallMs,
    passed: wasmRun.passed,
    failed: wasmRun.failed,
    totalFlows: wasmRun.totalFlows,
    flowsPerSec: fps,
  };
  console.log(
    `  status=${wasmRun.status} wall=${wasmRun.wallMs}ms flows=${wasmRun.passed}/${wasmRun.totalFlows} (${fps} flows/s)`,
  );
  if (wasmRun.status !== 0) console.error(wasmRun.stderr.slice(-800), wasmRun.stdout.slice(-800));
}

const results = {
  recordedAt: new Date().toISOString(),
  host: { cpus: cpus().length, runtime: `bun ${Bun.version}`, os: process.platform },
  onegLatency,
  onegParallel,
  onegAppsCli,
  onegFilmstrip,
  bloodverWasm,
};

writeFileSync(resolve(here, "results.json"), JSON.stringify(results, null, 2) + "\n", "utf8");
console.log(`\nWrote ${resolve(here, "results.json")}`);
