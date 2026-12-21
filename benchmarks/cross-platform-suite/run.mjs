#!/usr/bin/env node
// Unified real-CLI cross-platform benchmark runner:
// Spana vs Playwright Test vs WebdriverIO across Web (40 flows), Electron (10 flows), Android (6 flows), iOS (5 flows).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, arch, release } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startCrossPlatformServer } from "./app/server.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dir, "../..");
const spanaCli = resolve(repoRoot, "packages/spana/dist/cli.js");

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
};
const targetPlatform = getArg("--platform", "web");
const runs = Number(getArg("--runs", "3"));
const outPath = getArg("--out", resolve(__dir, `results-${platform()}-${targetPlatform}.json`));

function detectChromium() {
  if (process.env.BENCH_CHROMIUM && existsSync(process.env.BENCH_CHROMIUM)) {
    return process.env.BENCH_CHROMIUM;
  }
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function runTimed(cmd, cmdArgs, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const start = performance.now();
  return new Promise((resolveRun) => {
    const child = spawn(cmd, cmdArgs, {
      cwd: __dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));
    child.on("close", (code) => {
      resolveRun({
        exitCode: code ?? 1,
        wallMs: Math.round(performance.now() - start),
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    child.on("error", (err) => {
      resolveRun({
        exitCode: 1,
        wallMs: Math.round(performance.now() - start),
        stdout: "",
        stderr: String(err),
      });
    });
  });
}

function parsePassCount(tool, out) {
  if (tool.startsWith("spana")) {
    const m = /(\d+)\/(\d+)\s+passed,\s+(\d+)\s+failed/.exec(out);
    if (m) return { passed: Number(m[1]), total: Number(m[2]), failed: Number(m[3]) };
  }
  if (tool === "playwright") {
    const p = /(\d+)\s+passed/.exec(out);
    const f = /(\d+)\s+failed/.exec(out);
    const passed = p ? Number(p[1]) : 0;
    const failed = f ? Number(f[1]) : 0;
    return { passed, total: passed + failed, failed };
  }
  if (tool === "wdio") {
    const matches = [...out.matchAll(/(\d+)\s+passing/g)];
    const fails = [...out.matchAll(/(\d+)\s+failing/g)];
    const passed = matches.reduce((s, m) => s + Number(m[1]), 0);
    const failed = fails.reduce((s, m) => s + Number(m[1]), 0);
    return { passed, total: passed + failed, failed };
  }
  return { passed: 0, total: 0, failed: 0 };
}

async function measureSeries(label, tool, cmd, cmdArgs, env, numRuns) {
  const samples = [];
  let lastPass = { passed: 0, total: 0, failed: 0 };
  for (let i = 0; i < numRuns; i++) {
    const res = await runTimed(cmd, cmdArgs, env);
    const counts = parsePassCount(tool, `${res.stdout}\n${res.stderr}`);
    lastPass = counts;
    if (res.exitCode !== 0 || counts.failed > 0) {
      console.error(`  ✗ ${label} run ${i + 1} FAILED (exit=${res.exitCode}, ${res.wallMs}ms)`);
      console.error(`${res.stdout}\n${res.stderr}`.slice(-1200));
      return {
        label,
        tool,
        ok: false,
        runs: samples,
        medianMs: null,
        minMs: null,
        maxMs: null,
        ...counts,
      };
    }
    samples.push(res.wallMs);
    console.log(
      `  · ${label} [${i + 1}/${numRuns}]: ${res.wallMs} ms (${counts.passed}/${counts.total})`,
    );
  }
  return {
    label,
    tool,
    ok: true,
    runs: samples,
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    ...lastPass,
  };
}

function getVersion(cmd, vArgs) {
  try {
    return execFileSync(cmd, vArgs, { cwd: __dir, encoding: "utf8" }).trim().split("\n")[0];
  } catch {
    return "unknown";
  }
}

const chromium = detectChromium();
const meta = {
  timestamp: new Date().toISOString(),
  host: `${platform()}-${arch()} (${release()})`,
  cpu: cpus()[0]?.model ?? "unknown",
  cores: cpus().length,
  runs,
  versions: {
    bun: getVersion("bun", ["--version"]),
    node: process.version,
    chromium: chromium ? getVersion(chromium, ["--version"]) : "auto",
    playwright: getVersion("npx", ["playwright", "--version"]),
    wdio: getVersion("npx", ["wdio", "--version"]),
  },
};

const results = { meta, suites: {} };

if (targetPlatform === "web" || targetPlatform === "all") {
  const srv = await startCrossPlatformServer(0);
  console.log(`\n=== WEB SUITE (40 flows) · ${srv.url} · ${meta.versions.chromium} ===`);
  const baseEnv = {
    BENCH_URL: srv.url,
    ...(chromium ? { BENCH_CHROMIUM: chromium } : {}),
  };
  const webRows = [];
  for (const w of [1, 4]) {
    console.log(`\n-- Web (${w} worker${w > 1 ? "s" : ""}) --`);
    webRows.push(
      await measureSeries(
        `Spana CDP fresh (${w}w)`,
        "spana",
        "bun",
        [
          spanaCli,
          "test",
          "--config",
          "./spana.web.config.mjs",
          "--platform",
          "web",
          "--workers",
          String(w),
        ],
        { ...baseEnv, BENCH_ISOLATION: "fresh", BENCH_WORKERS: String(w) },
        runs,
      ),
    );
    webRows.push(
      await measureSeries(
        `Spana CDP hot-cache (${w}w)`,
        "spana",
        "bun",
        [
          spanaCli,
          "test",
          "--config",
          "./spana.web.config.mjs",
          "--platform",
          "web",
          "--workers",
          String(w),
        ],
        { ...baseEnv, BENCH_ISOLATION: "hot-cache", BENCH_WORKERS: String(w) },
        runs,
      ),
    );
    webRows.push(
      await measureSeries(
        `Spana CDP hydrated (${w}w)`,
        "spana",
        "bun",
        [
          spanaCli,
          "test",
          "--config",
          "./spana.web.config.mjs",
          "--platform",
          "web",
          "--workers",
          String(w),
        ],
        { ...baseEnv, BENCH_ISOLATION: "hydrated", BENCH_WORKERS: String(w) },
        runs,
      ),
    );
    webRows.push(
      await measureSeries(
        `Playwright Test (${w}w)`,
        "playwright",
        "npx",
        ["playwright", "test", "--config", "./playwright.config.mjs"],
        { ...baseEnv, BENCH_WORKERS: String(w) },
        runs,
      ),
    );
    webRows.push(
      await measureSeries(
        `WebdriverIO (${w}w)`,
        "wdio",
        "npx",
        ["wdio", "run", "./wdio.web.conf.mjs"],
        { ...baseEnv, BENCH_WORKERS: String(w) },
        runs,
      ),
    );
  }
  results.suites.web = webRows;
  await srv.close();
}

if (targetPlatform === "electron" || targetPlatform === "all") {
  const srv = await startCrossPlatformServer(0);
  console.log(`\n=== ELECTRON SUITE (10 flows) · ${srv.url} ===`);
  const baseEnv = { BENCH_URL: srv.url };
  results.suites.electron = [
    await measureSeries(
      "Spana Electron Direct CDP (1w)",
      "spana",
      "bun",
      [
        spanaCli,
        "test",
        "--config",
        "./spana.electron.config.mjs",
        "--platform",
        "electron",
        "--workers",
        "1",
      ],
      baseEnv,
      runs,
    ),
    await measureSeries(
      "WebdriverIO @wdio/electron-service (1w)",
      "wdio",
      "npx",
      ["wdio", "run", "./wdio.electron.conf.mjs"],
      baseEnv,
      runs,
    ),
  ];
  await srv.close();
}

if (targetPlatform === "android-apksim") {
  console.log("\n=== ANDROID SUITE (6 flows) — apksim ===");
  results.suites.androidApksim = [
    await measureSeries(
      "Spana Android (apksim, 1w)",
      "spana",
      "bun",
      [
        spanaCli,
        "test",
        "--config",
        "./spana.android.config.mjs",
        "--platform",
        "android",
        "--workers",
        "1",
      ],
      { BENCH_ANDROID_ENGINE: "apksim" },
      runs,
    ),
  ];
}

if (targetPlatform === "ios-agentsim") {
  console.log("\n=== iOS SUITE (5 flows) — agent-sim (x86Sim) ===");
  results.suites.iosAgentSim = [
    await measureSeries(
      "Spana iOS (agent-sim / x86Sim, 1w)",
      "spana",
      "bun",
      [
        spanaCli,
        "test",
        "--config",
        "./spana.ios.config.mjs",
        "--platform",
        "ios",
        "--workers",
        "1",
      ],
      { BENCH_IOS_ENGINE: "agent-sim" },
      runs,
    ),
  ];
}

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, "utf8");
console.log(`\nSaved benchmark results to ${outPath}`);
