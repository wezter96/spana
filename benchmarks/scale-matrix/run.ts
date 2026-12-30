#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { startScaleMatrixServer } from "./app-server.js";

const here = import.meta.dir;
const cli = resolve(here, "../../packages/spana/dist/cli.js");
const REPEATS = Number(process.env["BENCH_REPEATS"] ?? 1);
const WORKERS = Number(process.env["BENCH_WORKERS"] ?? 24);
const MAX_WPP = Number(process.env["BENCH_MAX_WPP"] ?? 12);
const ISOLATION = process.env["BENCH_ISOLATION"] ?? "hydrated";
const REPORTER = process.env["BENCH_REPORTER"] ?? "json";
const EXTRA_ARGS = (process.env["BENCH_EXTRA_ARGS"] ?? "").split(/\s+/).filter(Boolean);
const FILMSTRIP = process.env["BENCH_FILMSTRIP"] === "1";
const PROFILE = process.env["BENCH_PROFILE"] === "1";
const FLOW_FILE = process.env["BENCH_FLOW_FILE"] ?? "scale-matrix.flow.ts";
const WARM_BROWSER = process.env["BENCH_WARM_BROWSER"] === "1";
const MAX_CTX = Number(process.env["BENCH_MAX_CTX"] ?? 16);
const TAP_MODE = process.env["BENCH_TAP_MODE"];
const ENGINE = process.env["BENCH_ENGINE"] ?? "cdp";
const FTLC_MODE = process.env["BENCH_FTLC"] ?? "auto";

function parseJsonReportFromStdout(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const candidate: unknown = JSON.parse(line);
      if (isRecord(candidate) && Array.isArray(candidate["results"])) return candidate;
    } catch {
      // keep scanning upward
    }
  }
  return null;
}

const server = await startScaleMatrixServer();
const tempRoot = mkdtempSync(join(tmpdir(), "spana-scale-matrix-"));
const outDir = join(tempRoot, "out");

try {
  const config: Record<string, unknown> = {
    apps: { web: { url: server.url } },
    flowDir: here,
    platforms: ["web"],
    defaults: {
      waitTimeout: 5_000,
      workers: WORKERS,
      maxWorkersPerProcess: MAX_WPP,
      ...(TAP_MODE ? { tapMode: TAP_MODE } : {}),
    },
    artifacts: {
      outputDir: outDir,
      screenshot: false,
      ...(FILMSTRIP
        ? {
            stepFrames: {
              enabled: true,
              mode: "all",
              format: "jpeg",
              quality: 70,
              deduplicate: true,
              appLabel: "Profound Matrix",
            },
          }
        : {}),
    },
    execution: {
      web: {
        engine: ENGINE,
        headless: true,
        contextIsolation: ISOLATION,
        freshContextPerFlow: true,
        maxContextsPerBrowser: MAX_CTX,
        readyExpression: "typeof window.__spanaBoot === 'function'",
        ...(WARM_BROWSER ? { warmBrowser: true } : {}),
      },
      ...(FTLC_MODE === "0" ? { ftlc: { enabled: false } } : {}),
      ...(FTLC_MODE === "1" ? { ftlc: { enabled: true } } : {}),
    },
  };
  const configPath = join(tempRoot, "spana.config.mjs");
  writeFileSync(configPath, `export default ${JSON.stringify(config)};`);

  const runs: Array<{
    wallMs: number;
    totalFlows: number;
    passed: number;
    failed: number;
    totalSteps: number;
  }> = [];
  for (let i = 0; i < REPEATS; i++) {
    server.emulator.reset();
    const ftlcArgs: string[] = [];
    if (FTLC_MODE === "0") ftlcArgs.push("--no-ftlc");
    else if (FTLC_MODE === "1") ftlcArgs.push("--ftlc");
    const args = [
      cli,
      "test",
      resolve(here, FLOW_FILE),
      "--config",
      configPath,
      "--workers",
      String(WORKERS),
      "--reporter",
      REPORTER,
      ...(FILMSTRIP ? ["--filmstrip"] : []),
      ...(PROFILE ? ["--profile"] : []),
      ...ftlcArgs,
      ...EXTRA_ARGS,
    ];
    const t0 = performance.now();
    const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (done) => {
        const child = spawn("bun", args, {
          env: { ...process.env, CI: "" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (status) => done({ status, stdout, stderr }));
      },
    );
    const wallMs = Math.round(performance.now() - t0);
    if (res.status !== 0) {
      console.error(`Run ${i + 1} failed (exit ${res.status}):`);
      console.error(res.stdout.slice(-2000));
      console.error(res.stderr.slice(-2000));
      process.exitCode = 1;
      break;
    }

    let totalFlows = 0;
    let passed = 0;
    let failed = 0;
    let totalSteps = 0;
    let timeSinks: Record<string, unknown> | undefined;
    if (REPORTER === "json") {
      try {
        const jsonPath = join(outDir, "results.json");
        let parsed: Record<string, unknown> | null = null;
        try {
          const rawParsed: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
          if (isRecord(rawParsed)) parsed = rawParsed;
        } catch {
          parsed = parseJsonReportFromStdout(res.stdout);
        }
        const list = parsed && Array.isArray(parsed["results"]) ? parsed["results"] : [];
        totalFlows = list.length;
        for (const r of list) {
          if (!isRecord(r)) continue;
          if (r["status"] === "passed") passed++;
          else if (r["status"] === "failed") failed++;
          totalSteps += Array.isArray(r["steps"]) ? r["steps"].length : 0;
        }
        if (parsed && isRecord(parsed["timeSinks"])) {
          timeSinks = parsed["timeSinks"];
        }
        if (totalFlows === 0) {
          console.error("DEBUG stdout tail:", res.stdout.slice(-600));
          console.error("DEBUG stderr:", res.stderr.slice(-600));
        }
      } catch (err) {
        console.error("DEBUG parse error:", err);
      }
    } else {
      console.log(res.stdout.slice(-4000));
    }

    runs.push({ wallMs, totalFlows, passed, failed, totalSteps });
    console.log(
      `[run ${i + 1}/${REPEATS}] isolation=${ISOLATION} workers=${WORKERS} maxWpp=${MAX_WPP} wall=${wallMs}ms flows=${passed}/${totalFlows} steps=${totalSteps} (${(totalFlows / (wallMs / 1000)).toFixed(1)} flows/s, ${(totalSteps / (wallMs / 1000)).toFixed(1)} states/s)`,
    );
    if (timeSinks) {
      console.log(`  timeSinks: ${JSON.stringify(timeSinks)}`);
    }
  }

  if (runs.length > 0 && REPORTER === "json") {
    const sorted = runs.map((r) => r.wallMs).toSorted((a, b) => a - b);
    const medianMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const summary = {
      host: { cpus: cpus().length, runtime: `bun ${Bun.version}` },
      config: {
        isolation: ISOLATION,
        workers: WORKERS,
        maxWorkersPerProcess: MAX_WPP,
        filmstrip: FILMSTRIP,
        profile: PROFILE,
      },
      medianMs,
      runs,
    };
    console.log(JSON.stringify(summary, null, 2));
  }
} finally {
  await server.close();
  rmSync(tempRoot, { recursive: true, force: true });
}
