#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { cpus, homedir, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { flow } from "../../packages/spana/src/api/flow.js";
import { executeFlow } from "../../packages/spana/src/core/engine.js";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { createApkSimTcpClient } from "../../packages/spana/src/drivers/apksim/driver.js";
import {
  createBidiBrowserDriver,
  resolveFirefoxExecutable,
} from "../../packages/spana/src/drivers/bidi-browser.js";
import {
  findBloodBrowserBinary,
  launchBloodBrowser,
} from "../../packages/spana/src/drivers/blood-browser.js";
import {
  createLightweightCdpDriver,
  launchDirectCdpBrowser,
} from "../../packages/spana/src/drivers/cdp-browser.js";
import { spawnMacNativeDaemonClient } from "../../packages/spana/src/drivers/macos/native-daemon.js";
import {
  createNativeBridgeDriver,
  generateNativeBridgeToken,
} from "../../packages/spana/src/drivers/native-bridge/index.js";
import { createONegativeDriver } from "../../packages/spana/src/drivers/o-negative/index.js";
import { createPlaywrightDriver } from "../../packages/spana/src/drivers/playwright.js";
import { createWasmDriver } from "../../packages/spana/src/drivers/wasm.js";
import { runEffectPromise } from "../../packages/spana/src/effect/runtime.js";
import type { Element } from "../../packages/spana/src/schemas/element.js";
import { startScaleMatrixServer } from "../scale-matrix/app-server.js";

const here = import.meta.dir;
const repoRoot = resolve(here, "../..");
const cli = resolve(repoRoot, "packages/spana/dist/cli.js");
const ONEG_DIST_DIR =
  process.env["ONEG_DIST_DIR"] ?? resolve(repoRoot, "../o-negative-2/dist/linux");
const BLOODVER_WASM_PATH =
  process.env["BLOODVER_WASM_PATH"] ?? resolve(repoRoot, "../bloodver/bloodver.wasm");

function stopWarmDaemons(): void {
  spawnSync("bun", [cli, "daemon", "stop"], { stdio: "ignore", timeout: 15_000 });
}

function getTcpPort(server: net.Server): number {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
  return addr.port;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return Math.round(hi * 100) / 100;
  const lo = sorted[mid - 1] ?? hi;
  return Math.round(((lo + hi) / 2) * 100) / 100;
}

function collectProcessTreePids(rootPid: number): number[] {
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.pop();
    if (!pid) continue;
    try {
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
        .trim()
        .split(/\s+/)
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isInteger(n) && n > 0);
      for (const child of children) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    } catch {
      // process exited or non-Linux
    }
  }
  return Array.from(seen);
}

function sampleTreeRssMbAndCpuMs(rootPid: number | undefined): { rssMb: number; cpuMs: number } {
  if (!rootPid || process.platform !== "linux") return { rssMb: 0, cpuMs: 0 };
  const pids = collectProcessTreePids(rootPid);
  let rssKb = 0;
  let totalTicks = 0;
  for (const pid of pids) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
      if (m?.[1]) rssKb += Number.parseInt(m[1], 10);
    } catch {
      // exited
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rp = stat.lastIndexOf(")");
      if (rp > 0) {
        const fields = stat.slice(rp + 2).split(/\s+/);
        const utime = Number.parseInt(fields[11] ?? "0", 10);
        const stime = Number.parseInt(fields[12] ?? "0", 10);
        if (Number.isFinite(utime)) totalTicks += utime;
        if (Number.isFinite(stime)) totalTicks += stime;
      }
    } catch {
      // exited
    }
  }
  // USER_HZ is 100 on standard Linux x64 kernels (10 ms per tick).
  return {
    rssMb: Math.round((rssKb / 1024) * 10) / 10,
    cpuMs: totalTicks * 10,
  };
}

function parseLastJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && Array.isArray(parsed["results"])) return parsed;
    } catch {
      // continue scanning upward
    }
  }
  return null;
}

interface CliBenchResult {
  status: number | null;
  wallMs: number;
  passed: number;
  failed: number;
  totalFlows: number;
  totalSteps: number;
  firstError?: string;
  stdout: string;
  stderr: string;
}

async function runCli(
  flowTarget: string | string[],
  configPath: string,
  extraArgs: string[] = [],
): Promise<CliBenchResult> {
  const targets = Array.isArray(flowTarget) ? flowTarget : [flowTarget];
  const args = [
    cli,
    "test",
    ...targets,
    "--config",
    configPath,
    "--reporter",
    "json",
    ...extraArgs,
  ];
  const t0 = performance.now();
  const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (done) => {
      const child = spawn("bun", args, { env: { ...process.env, CI: "" } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (status) => done({ status, stdout, stderr }));
    },
  );
  const wallMs = Math.round(performance.now() - t0);
  const parsed = parseLastJson(res.stdout);
  const results = parsed && Array.isArray(parsed["results"]) ? parsed["results"] : [];
  let passed = 0;
  let failed = 0;
  let totalSteps = 0;
  let firstError: string | undefined;
  for (const r of results) {
    if (!isRecord(r)) continue;
    if (r["status"] === "passed") passed += 1;
    else if (r["status"] === "failed") {
      failed += 1;
      if (!firstError && isRecord(r["error"]) && typeof r["error"]["message"] === "string") {
        firstError = r["error"]["message"];
      }
    }
    if (Array.isArray(r["steps"])) totalSteps += r["steps"].length;
  }
  return {
    status: res.status,
    wallMs,
    passed,
    failed,
    totalFlows: results.length,
    totalSteps,
    ...(firstError ? { firstError } : {}),
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function startMiniWebApp() {
  const html = `<!doctype html><html><body>
    <h1 data-testid="heading">Dashboard</h1>
    <input data-testid="search" placeholder="Filter" />
    <button data-testid="inc">Inc</button>
    <span data-testid="count">0</span>
    <span data-testid="status">Ready</span>
    <script>
      document.querySelector("[data-testid=inc]").addEventListener("click", () => {
        const c = document.querySelector("[data-testid=count]");
        c.textContent = String(Number(c.textContent) + 1);
      });
    </script>
  </body></html>`;
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: async () => server.stop(true),
  };
}

const dummyParse = (): Element => ({
  id: "root",
  bounds: { x: 0, y: 0, width: 1280, height: 720 },
  visible: true,
  enabled: true,
  clickable: false,
  children: [],
});

async function runBrowserSuite(
  label: string,
  driverFactory: () => ReturnType<typeof createBidiBrowserDriver>,
  url: string,
  flowCount: number,
  batched: boolean,
  pidToSample?: () => number | undefined,
) {
  const t0 = performance.now();
  const driver = await runEffectPromise(driverFactory());
  let passed = 0;
  let failed = 0;
  let screenshotMs = 0;
  let screenshotBytes = 0;
  let peakRssMb = 0;
  let cpuStartMs = 0;
  let cpuEndMs = 0;
  try {
    await runEffectPromise(driver.launchApp(url));
    const rootPid = pidToSample?.();
    if (rootPid) cpuStartMs = sampleTreeRssMbAndCpuMs(rootPid).cpuMs;
    const ts0 = performance.now();
    const shot = await runEffectPromise(driver.takeScreenshot);
    screenshotMs = Math.round((performance.now() - ts0) * 100) / 100;
    screenshotBytes = shot.byteLength;

    for (let i = 0; i < flowCount; i++) {
      const f = flow(`${label} #${i}`, async ({ app, expect }) => {
        await app.openLink(url);
        if (batched) {
          await app.batch((b) =>
            b
              .expectVisible({ testID: "heading" })
              .expectText({ testID: "heading" }, "Dashboard", { exact: true })
              .fill({ testID: "search" }, `query-${i}`)
              .tap({ testID: "inc" })
              .tap({ testID: "inc" })
              .expectText({ testID: "count" }, "2", { exact: true })
              .expectVisible({ testID: "status" })
              .expectText({ testID: "status" }, "Ready", { exact: true })
              .fill({ testID: "search" }, `done-${i}`)
              .tap({ testID: "inc" })
              .expectText({ testID: "count" }, "3", { exact: true })
              .expectVisible({ testID: "heading" }),
          );
        } else {
          await expect({ testID: "heading" }).toBeVisible();
          await expect({ testID: "heading" }).toHaveText("Dashboard");
          await app.fill({ testID: "search" }, `query-${i}`);
          await app.tap({ testID: "inc" });
          await app.tap({ testID: "inc" });
          await expect({ testID: "count" }).toHaveText("2");
          await expect({ testID: "status" }).toBeVisible();
          await expect({ testID: "status" }).toHaveText("Ready");
          await app.fill({ testID: "search" }, `done-${i}`);
          await app.tap({ testID: "inc" });
          await expect({ testID: "count" }).toHaveText("3");
          await expect({ testID: "heading" }).toBeVisible();
        }
      });
      const res = await executeFlow(f, driver, {
        appId: url,
        platform: "web",
        coordinatorConfig: { parse: dummyParse, platform: "web" },
        autoLaunch: false,
        flowTimeout: 20_000,
      });
      if (res.status === "passed") passed += 1;
      else {
        failed += 1;
        console.error(`[${label}] flow #${i} failed:`, res.error?.message);
      }
      if (rootPid && (i === 0 || i % 5 === 0 || i === flowCount - 1)) {
        const s = sampleTreeRssMbAndCpuMs(rootPid);
        if (s.rssMb > peakRssMb) peakRssMb = s.rssMb;
        cpuEndMs = Math.max(cpuEndMs, s.cpuMs);
      }
    }
  } finally {
    await runEffectPromise(driver.killApp(url)).catch(() => {});
  }
  const wallMs = Math.round(performance.now() - t0);
  return {
    wallMs,
    passed,
    failed,
    totalFlows: flowCount,
    totalSteps: flowCount * 12,
    screenshotMs,
    screenshotBytes,
    ...(pidToSample ? { peakRssMb, cpuMs: Math.max(0, cpuEndMs - cpuStartMs) } : {}),
  };
}

function findPlaywrightFirefox(): string | null {
  try {
    const pwDir = join(homedir(), ".cache", "ms-playwright");
    if (existsSync(pwDir)) {
      const ffDirs = readdirSync(pwDir)
        .filter((d) => d.startsWith("firefox-"))
        .toSorted()
        .toReversed();
      for (const d of ffDirs) {
        const candidate = join(pwDir, d, "firefox", "firefox");
        if (existsSync(candidate)) return candidate;
      }
    }
    return resolveFirefoxExecutable();
  } catch {
    return null;
  }
}

const hostInfo: Record<string, unknown> = {
  cpus: cpus().length,
  runtime: `bun ${Bun.version}`,
  os: process.platform,
  loadAverageStart: Math.round((loadavg()[0] ?? 0) * 100) / 100,
};
const benchmarks: Record<string, unknown> = {};
const results: Record<string, unknown> = {
  recordedAt: new Date().toISOString(),
  host: hostInfo,
  benchmarks,
};

const tempRoot = mkdtempSync(join(tmpdir(), "spana-platform-speedups-"));

try {
  // 1. Chromium every-step --filmstrip: screenshot vs screencast
  console.log("\n[1/10] Chromium every-step --filmstrip (screenshot vs screencast)...");
  const scaleServer = await startScaleMatrixServer();
  try {
    const runMatrixCli = async (
      label: string,
      engine: "cdp" | "blood-browser",
      flowFile: string,
      workers: number,
      maxCtx: number,
      captureMode: "none" | "screenshot" | "screencast",
      grep?: string,
    ) => {
      scaleServer.emulator.reset();
      const outDir = join(tempRoot, `m-${label}`);
      const cfgPath = join(tempRoot, `m-${label}.config.mjs`);
      writeFileSync(
        cfgPath,
        `export default ${JSON.stringify({
          apps: { web: { url: scaleServer.url } },
          flowDir: resolve(repoRoot, "benchmarks/scale-matrix"),
          platforms: ["web"],
          defaults: { waitTimeout: 5_000, workers, maxWorkersPerProcess: workers },
          artifacts: {
            outputDir: outDir,
            screenshot: false,
            ...(captureMode !== "none"
              ? {
                  stepFrames: {
                    enabled: true,
                    mode: "all",
                    captureMode,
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
              engine,
              headless: true,
              contextIsolation: "hydrated",
              freshContextPerFlow: true,
              maxContextsPerBrowser: maxCtx,
              ...(engine === "cdp" ? { warmBrowser: false } : {}),
            },
          },
        })};`,
      );
      const res = await runCli(resolve(repoRoot, "benchmarks/scale-matrix", flowFile), cfgPath, [
        "--workers",
        String(workers),
        ...(captureMode !== "none" ? ["--filmstrip"] : []),
        ...(grep ? ["--grep", grep] : []),
      ]);
      return {
        engine,
        flowFile,
        captureMode,
        workers,
        maxContextsPerBrowser: maxCtx,
        wallMs: res.wallMs,
        passed: res.passed,
        failed: res.failed,
        totalFlows: res.totalFlows,
        totalSteps: res.totalSteps,
        stepsPerSec:
          res.wallMs > 0 ? Math.round((res.totalSteps / (res.wallMs / 1000)) * 10) / 10 : 0,
        ...(res.firstError ? { firstError: res.firstError } : {}),
        status: res.status,
      };
    };

    const shot50 = await runMatrixCli(
      "shot50",
      "cdp",
      "scale-matrix.flow.ts",
      12,
      12,
      "screenshot",
      "CM #0[0-4]",
    );
    const cast50 = await runMatrixCli(
      "cast50",
      "cdp",
      "scale-matrix.flow.ts",
      12,
      12,
      "screencast",
      "CM #0[0-4]",
    );
    const cast800 = await runMatrixCli(
      "cast800",
      "cdp",
      "scale-matrix.flow.ts",
      16,
      16,
      "screencast",
    );
    console.log(
      "  chromium screenshot 50:",
      shot50.wallMs,
      "ms",
      `${shot50.passed}/${shot50.totalFlows}`,
    );
    console.log(
      "  chromium screencast 50:",
      cast50.wallMs,
      "ms",
      `${cast50.passed}/${cast50.totalFlows}`,
    );
    console.log(
      "  chromium screencast 800:",
      cast800.wallMs,
      "ms",
      `${cast800.passed}/${cast800.totalFlows}`,
    );
    benchmarks["chromiumFilmstrip"] = {
      slice50Screenshot: shot50,
      slice50Screencast: cast50,
      slice50Speedup:
        cast50.wallMs > 0 ? Math.round((shot50.wallMs / cast50.wallMs) * 100) / 100 : null,
      full800Screencast: cast800,
    };

    // 2. Content-addressed --result-cache
    console.log(
      "\n[2/10] Content-addressed --result-cache (800-flow cold vs warm + partial 1/10)...",
    );
    const cacheDir800 = join(tempRoot, "rcache-800");
    const cfgCache800 = join(tempRoot, "rcache-800.config.mjs");
    writeFileSync(
      cfgCache800,
      `export default ${JSON.stringify({
        apps: { web: { url: scaleServer.url } },
        flowDir: resolve(repoRoot, "benchmarks/scale-matrix"),
        platforms: ["web"],
        defaults: { waitTimeout: 5_000, workers: 16, maxWorkersPerProcess: 16 },
        artifacts: { outputDir: join(tempRoot, "rcache-800-out"), screenshot: false },
        execution: {
          resultCache: { enabled: true, dir: cacheDir800 },
          web: {
            engine: "cdp",
            headless: true,
            contextIsolation: "hydrated",
            freshContextPerFlow: true,
            maxContextsPerBrowser: 16,
            warmBrowser: false,
          },
        },
      })};`,
    );
    scaleServer.emulator.reset();
    const cold800 = await runCli(
      resolve(repoRoot, "benchmarks/scale-matrix/scale-matrix-compiled.flow.ts"),
      cfgCache800,
      ["--workers", "16", "--result-cache"],
    );
    const warm800 = await runCli(
      resolve(repoRoot, "benchmarks/scale-matrix/scale-matrix-compiled.flow.ts"),
      cfgCache800,
      ["--workers", "16", "--result-cache"],
    );

    const partialDir = join(tempRoot, "rcache-partial-flows");
    const partialCache = join(tempRoot, "rcache-partial-cache");
    mkdirSync(partialDir, { recursive: true });
    for (let i = 0; i < 10; i++) {
      writeFileSync(
        join(partialDir, `p${i}.flow.ts`),
        `import { flow } from ${JSON.stringify(resolve(repoRoot, "packages/spana/src/api/flow.ts"))};
export default flow("Partial #${i}", async ({ app, expect }) => {
  await app.openLink(${JSON.stringify(`${scaleServer.url}/?workspace=weyland&role=admin&data=seeded&slot=p${i}`)});
  await expect({ testID: "cm-title" }).toBeVisible();
});\n`,
      );
    }
    const cfgPartial = join(tempRoot, "rcache-partial.config.mjs");
    writeFileSync(
      cfgPartial,
      `export default ${JSON.stringify({
        apps: { web: { url: scaleServer.url } },
        flowDir: partialDir,
        platforms: ["web"],
        defaults: { waitTimeout: 5_000, workers: 4, maxWorkersPerProcess: 4 },
        artifacts: { outputDir: join(tempRoot, "rcache-partial-out"), screenshot: false },
        execution: {
          resultCache: { enabled: true, dir: partialCache },
          web: { engine: "cdp", headless: true, contextIsolation: "hydrated", warmBrowser: false },
        },
      })};`,
    );
    const partialCold = await runCli(partialDir, cfgPartial, ["--result-cache"]);
    writeFileSync(
      join(partialDir, "p0.flow.ts"),
      `${readFileSync(join(partialDir, "p0.flow.ts"), "utf8")}// invalidated\n`,
    );
    const partialOneChanged = await runCli(partialDir, cfgPartial, ["--result-cache"]);
    console.log(
      `  800-flow cold=${cold800.wallMs}ms (${cold800.passed}/${cold800.totalFlows}) warm=${warm800.wallMs}ms (${warm800.passed}/${warm800.totalFlows})`,
    );
    console.log(
      `  10-flow partial cold=${partialCold.wallMs}ms (${partialCold.passed}/${partialCold.totalFlows}), 1-changed=${partialOneChanged.wallMs}ms (${partialOneChanged.passed}/${partialOneChanged.totalFlows})`,
    );
    benchmarks["resultCache"] = {
      cold800: {
        wallMs: cold800.wallMs,
        passed: cold800.passed,
        failed: cold800.failed,
        totalFlows: cold800.totalFlows,
      },
      warm800: {
        wallMs: warm800.wallMs,
        passed: warm800.passed,
        failed: warm800.failed,
        totalFlows: warm800.totalFlows,
      },
      speedup800:
        warm800.wallMs > 0 ? Math.round((cold800.wallMs / warm800.wallMs) * 100) / 100 : null,
      partial10ColdMs: partialCold.wallMs,
      partial10OneChangedMs: partialOneChanged.wallMs,
      partial10OneChangedPassed: partialOneChanged.passed,
      partial10OneChangedTotal: partialOneChanged.totalFlows,
      partial10StdoutHits: partialOneChanged.stdout.includes("9 hit(s), running 1 uncached"),
    };

    // 10. Blood Browser vs Headless Chromium Direct CDP on Context Manager 800-flow / 16,240-state matrix
    console.log(
      "\n[10/10] Blood Browser vs Headless Chromium Direct CDP (scale-matrix + mini web app)...",
    );
    const bbBin = findBloodBrowserBinary();
    if (bbBin) {
      const bbBatch800Max16 = await runMatrixCli(
        "bb-batch800-max16",
        "blood-browser",
        "scale-matrix-compiled.flow.ts",
        16,
        16,
        "none",
      );
      const bbBatch800Max1 = await runMatrixCli(
        "bb-batch800-max1",
        "blood-browser",
        "scale-matrix-compiled.flow.ts",
        16,
        1,
        "none",
      );
      const bbStep800 = await runMatrixCli(
        "bb-step800",
        "blood-browser",
        "scale-matrix.flow.ts",
        16,
        16,
        "none",
      );
      const bbFilm800Shot = await runMatrixCli(
        "bb-film800-shot",
        "blood-browser",
        "scale-matrix.flow.ts",
        16,
        16,
        "screenshot",
      );
      const bbFilm800Cast = await runMatrixCli(
        "bb-film800-cast",
        "blood-browser",
        "scale-matrix.flow.ts",
        16,
        16,
        "screencast",
      );
      const crStep800 = await runMatrixCli(
        "cr-step800",
        "cdp",
        "scale-matrix.flow.ts",
        16,
        16,
        "none",
      );
      console.log(
        "  BB batch 800 (16ctx):",
        bbBatch800Max16.wallMs,
        "ms",
        `${bbBatch800Max16.passed}/${bbBatch800Max16.totalFlows}`,
      );
      console.log(
        "  BB batch 800 (1ctx):",
        bbBatch800Max1.wallMs,
        "ms",
        `${bbBatch800Max1.passed}/${bbBatch800Max1.totalFlows}`,
      );
      console.log(
        "  BB step 800:",
        bbStep800.wallMs,
        "ms",
        `${bbStep800.passed}/${bbStep800.totalFlows}`,
      );
      console.log(
        "  BB filmstrip screenshot 800:",
        bbFilm800Shot.wallMs,
        "ms",
        `${bbFilm800Shot.passed}/${bbFilm800Shot.totalFlows}`,
      );
      console.log(
        "  BB filmstrip screencast 800:",
        bbFilm800Cast.wallMs,
        "ms",
        `${bbFilm800Cast.passed}/${bbFilm800Cast.totalFlows}`,
      );
      console.log(
        "  Chromium step 800:",
        crStep800.wallMs,
        "ms",
        `${crStep800.passed}/${crStep800.totalFlows}`,
      );
      console.log(
        "  Chromium batch 800:",
        cold800.wallMs,
        "ms",
        `${cold800.passed}/${cold800.totalFlows}`,
      );
      benchmarks["bloodBrowserMatrix"] = {
        binary: "blood-browser v0.1.1",
        chromiumBatch800: {
          wallMs: cold800.wallMs,
          passed: cold800.passed,
          failed: cold800.failed,
          totalFlows: cold800.totalFlows,
        },
        chromiumStep800: crStep800,
        bloodBrowserBatch800Max16: bbBatch800Max16,
        bloodBrowserBatch800Max1: bbBatch800Max1,
        bloodBrowserStep800: bbStep800,
        bloodBrowserFilmstripScreenshot800: bbFilm800Shot,
        bloodBrowserFilmstripScreencast800: bbFilm800Cast,
        batchSpeedupVsChromium:
          bbBatch800Max1.wallMs > 0
            ? Math.round((cold800.wallMs / bbBatch800Max1.wallMs) * 100) / 100
            : null,
        stepSpeedupVsChromium:
          bbStep800.wallMs > 0
            ? Math.round((crStep800.wallMs / bbStep800.wallMs) * 100) / 100
            : null,
        screencastFilmstripSpeedupVsChromium:
          bbFilm800Cast.wallMs > 0
            ? Math.round((cast800.wallMs / bbFilm800Cast.wallMs) * 100) / 100
            : null,
      };
    } else {
      benchmarks["bloodBrowserMatrix"] = { skipped: "blood-browser not installed" };
    }
  } finally {
    await scaleServer.close();
  }

  // 3. Firefox Direct W3C BiDi & 4. Playwright WebKit & 10b. Blood Browser vs Chromium mini-app (RSS + CPU)
  console.log("\n[3/10] Firefox Direct W3C BiDi (cold step-by-step vs warm + app.batch)...");
  const miniWeb = startMiniWebApp();
  try {
    const firefoxExe = findPlaywrightFirefox();
    if (firefoxExe) {
      const ffScope = `bench-ff-${process.pid}`;
      const ffCold = await runBrowserSuite(
        "ff-cold",
        () => createBidiBrowserDriver({ headless: true, executablePath: firefoxExe }),
        miniWeb.url,
        20,
        false,
      );
      const ffWarmPopulate = await runBrowserSuite(
        "ff-warm-seed",
        () =>
          createBidiBrowserDriver({
            headless: true,
            executablePath: firefoxExe,
            warmBrowser: true,
            warmBrowserScope: ffScope,
          }),
        miniWeb.url,
        1,
        true,
      );
      const ffWarmBatch = await runBrowserSuite(
        "ff-warm-batch",
        () =>
          createBidiBrowserDriver({
            headless: true,
            executablePath: firefoxExe,
            warmBrowser: true,
            warmBrowserScope: ffScope,
          }),
        miniWeb.url,
        20,
        true,
      );
      stopWarmDaemons();
      console.log("  firefox cold:", ffCold.wallMs, "ms, warm+batch:", ffWarmBatch.wallMs, "ms");
      benchmarks["firefoxBidi"] = {
        executable: firefoxExe,
        coldStepByStep: ffCold,
        warmSeedMs: ffWarmPopulate.wallMs,
        warmBatch: ffWarmBatch,
        speedup:
          ffWarmBatch.wallMs > 0
            ? Math.round((ffCold.wallMs / ffWarmBatch.wallMs) * 100) / 100
            : null,
      };
    } else {
      benchmarks["firefoxBidi"] = { skipped: "Firefox executable not found" };
    }

    console.log("\n[4/10] Playwright WebKit (step-by-step vs app.batch)...");
    try {
      const wkStep = await runBrowserSuite(
        "wk-step",
        () => createPlaywrightDriver({ browser: "webkit", headless: true }),
        miniWeb.url,
        20,
        false,
      );
      const wkBatch = await runBrowserSuite(
        "wk-batch",
        () => createPlaywrightDriver({ browser: "webkit", headless: true }),
        miniWeb.url,
        20,
        true,
      );
      console.log("  webkit step:", wkStep.wallMs, "ms, batch:", wkBatch.wallMs, "ms");
      benchmarks["playwrightWebkit"] = {
        stepByStep: wkStep,
        batch: wkBatch,
        speedup:
          wkBatch.wallMs > 0 ? Math.round((wkStep.wallMs / wkBatch.wallMs) * 100) / 100 : null,
      };
    } catch (err) {
      benchmarks["playwrightWebkit"] = { skipped: String(err) };
    }

    // Mini web app head-to-head: wall time, screenshot, peak RSS MiB, and CPU time
    const bbBin = findBloodBrowserBinary();
    if (bbBin) {
      console.log("\n[10b/10] Head-to-head mini app: Blood Browser vs Chromium CDP (RSS & CPU)...");
      const crHandle = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
      let crStepRes: Awaited<ReturnType<typeof runBrowserSuite>>;
      let crBatchRes: Awaited<ReturnType<typeof runBrowserSuite>>;
      try {
        crStepRes = await runBrowserSuite(
          "cr-mini-step",
          () =>
            createLightweightCdpDriver({
              cdpUrl: crHandle.browserWsUrl,
              engineLabel: "cdp",
              baseUrl: miniWeb.url,
            }),
          miniWeb.url,
          20,
          false,
          () => crHandle.pid,
        );
        crBatchRes = await runBrowserSuite(
          "cr-mini-batch",
          () =>
            createLightweightCdpDriver({
              cdpUrl: crHandle.browserWsUrl,
              engineLabel: "cdp",
              baseUrl: miniWeb.url,
            }),
          miniWeb.url,
          20,
          true,
          () => crHandle.pid,
        );
      } finally {
        await crHandle.close();
      }

      const bbT0 = performance.now();
      const bbHandle = await launchBloodBrowser({ executablePath: bbBin });
      const bbLaunchMs = Math.round((performance.now() - bbT0) * 100) / 100;
      let bbStepRes: Awaited<ReturnType<typeof runBrowserSuite>>;
      let bbBatchRes: Awaited<ReturnType<typeof runBrowserSuite>>;
      try {
        bbStepRes = await runBrowserSuite(
          "bb-mini-step",
          () =>
            createLightweightCdpDriver({
              cdpUrl: bbHandle.browserWsUrl,
              engineLabel: "blood-browser",
              baseUrl: miniWeb.url,
            }),
          miniWeb.url,
          20,
          false,
          () => bbHandle.pid,
        );
        bbBatchRes = await runBrowserSuite(
          "bb-mini-batch",
          () =>
            createLightweightCdpDriver({
              cdpUrl: bbHandle.browserWsUrl,
              engineLabel: "blood-browser",
              baseUrl: miniWeb.url,
            }),
          miniWeb.url,
          20,
          true,
          () => bbHandle.pid,
        );
      } finally {
        await bbHandle.close();
      }

      console.log(
        `  Chromium mini: step=${crStepRes.wallMs}ms batch=${crBatchRes.wallMs}ms shot=${crStepRes.screenshotMs}ms rss=${crStepRes.peakRssMb}MiB cpu=${crStepRes.cpuMs}ms`,
      );
      console.log(
        `  BloodBrowser mini: launch=${bbLaunchMs}ms step=${bbStepRes.wallMs}ms batch=${bbBatchRes.wallMs}ms shot=${bbStepRes.screenshotMs}ms rss=${bbStepRes.peakRssMb}MiB cpu=${bbStepRes.cpuMs}ms`,
      );
      benchmarks["bloodBrowserMiniApp"] = {
        bloodBrowserLaunchMs: bbLaunchMs,
        chromiumStep: crStepRes,
        chromiumBatch: crBatchRes,
        bloodBrowserStep: bbStepRes,
        bloodBrowserBatch: bbBatchRes,
        stepSpeedup:
          bbStepRes.wallMs > 0
            ? Math.round((crStepRes.wallMs / bbStepRes.wallMs) * 100) / 100
            : null,
        batchSpeedup:
          bbBatchRes.wallMs > 0
            ? Math.round((crBatchRes.wallMs / bbBatchRes.wallMs) * 100) / 100
            : null,
        memoryReductionPct:
          (crStepRes.peakRssMb ?? 0) > 0
            ? Math.round((1 - (bbStepRes.peakRssMb ?? 0) / (crStepRes.peakRssMb ?? 1)) * 1000) / 10
            : null,
      };
    }
  } finally {
    await miniWeb.stop();
  }

  // 5. Blood WASM (apples-to-apples isolated flows: cold instantiate vs snapshotMemory + runBatch)
  console.log("\n[5/10] Blood WASM (apples-to-apples isolated flows + 16w shared compile)...");
  if (existsSync(BLOODVER_WASM_PATH)) {
    const wasmBytes = new Uint8Array(readFileSync(BLOODVER_WASM_PATH));
    const runWasmColdIsolated = async (flows: number) => {
      const driver = await runEffectPromise(
        createWasmDriver({ wasmBytes, wasmPath: BLOODVER_WASM_PATH, snapshotMemory: false }),
      );
      const t0 = performance.now();
      for (let i = 0; i < flows; i++) {
        await runEffectPromise(driver.launchApp("bloodver.wasm"));
        const ver = `${i % 10}.${(i >> 2) % 8}.${(i >> 4) % 5}`;
        await runEffectPromise(
          driver.evaluate(`(() => {
            const p = exports.blood_alloc(4096, 16) >>> 0;
            const n = wasm.writeUtf8(p, ${JSON.stringify(ver)});
            const t = exports.bv_tag(p, n);
            const c = exports.bv_compare(p, n, p, n);
            if (t <= 0 || c !== 0) throw new Error("bv failed");
            return c;
          })()`),
        );
        await runEffectPromise(driver.dumpHierarchy);
        await runEffectPromise(driver.stopApp("bloodver.wasm"));
      }
      await runEffectPromise(driver.killApp("bloodver.wasm"));
      const wallMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        flows,
        wallMs,
        flowsPerSec: wallMs > 0 ? Math.round((flows / (wallMs / 1000)) * 10) / 10 : 0,
      };
    };

    const runWasmSnapshotBatch = async (flows: number) => {
      const driver = await runEffectPromise(
        createWasmDriver({ wasmBytes, wasmPath: BLOODVER_WASM_PATH, snapshotMemory: true }),
      );
      const t0 = performance.now();
      await runEffectPromise(driver.launchApp("bloodver.wasm"));
      for (let i = 0; i < flows; i++) {
        if (i > 0 && driver.beginFlow) await runEffectPromise(driver.beginFlow(`bv-${i}`));
        const ver = `${i % 10}.${(i >> 2) % 8}.${(i >> 4) % 5}`;
        const res = await runEffectPromise(
          driver.runBatch!([
            {
              op: "evaluate",
              expr: `(() => {
                const p = exports.blood_alloc(4096, 16) >>> 0;
                const n = wasm.writeUtf8(p, ${JSON.stringify(ver)});
                const t = exports.bv_tag(p, n);
                const c = exports.bv_compare(p, n, p, n);
                if (t <= 0 || c !== 0) throw new Error("bv failed");
                return c;
              })()`,
            },
            { op: "expectVisible", selector: { testID: "wasm-root" } },
          ]),
        );
        if (!res.ok) throw new Error(`WASM batch failed: ${res.error}`);
      }
      await runEffectPromise(driver.killApp("bloodver.wasm"));
      const wallMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        flows,
        wallMs,
        flowsPerSec: wallMs > 0 ? Math.round((flows / (wallMs / 1000)) * 10) / 10 : 0,
      };
    };

    const s16t0 = performance.now();
    const w16 = await Promise.all(
      Array.from({ length: 16 }, () =>
        runEffectPromise(
          createWasmDriver({ wasmBytes, wasmPath: BLOODVER_WASM_PATH, snapshotMemory: true }),
        ),
      ),
    );
    await Promise.all(w16.map((d) => runEffectPromise(d.launchApp("bloodver.wasm"))));
    const shared16CreateLaunchMs = Math.round((performance.now() - s16t0) * 100) / 100;
    await Promise.all(w16.map((d) => runEffectPromise(d.killApp("bloodver.wasm"))));

    const c576 = await runWasmColdIsolated(576);
    const f576 = await runWasmSnapshotBatch(576);
    const c2000 = await runWasmColdIsolated(2000);
    const f10k = await runWasmSnapshotBatch(10_000);
    const projC10kMs = Math.round(c2000.wallMs * 5 * 100) / 100;
    console.log(
      `  576 isolated: cold=${c576.wallMs}ms fast=${f576.wallMs}ms (${Math.round((c576.wallMs / Math.max(0.01, f576.wallMs)) * 10) / 10}x)`,
    );
    console.log(
      `  10k isolated: coldProjected=${projC10kMs}ms (5x 2000-flow=${c2000.wallMs}ms) fast=${f10k.wallMs}ms (${f10k.flowsPerSec} flows/s), 16w shared startup=${shared16CreateLaunchMs}ms`,
    );
    benchmarks["bloodWasm"] = {
      wasmPath: "bloodver.wasm",
      shared16WorkersCreateLaunchMs: shared16CreateLaunchMs,
      flows576ColdIsolated: c576,
      flows576SnapshotBatch: f576,
      speedup576: f576.wallMs > 0 ? Math.round((c576.wallMs / f576.wallMs) * 100) / 100 : null,
      flows2000ColdIsolated: c2000,
      flows10kSnapshotBatch: f10k,
      estimatedSpeedup10k:
        f10k.wallMs > 0 ? Math.round((projC10kMs / f10k.wallMs) * 100) / 100 : null,
      note: "Single-process JS event loop; pair with multi-process --workers for multi-core WASM compute.",
    };
  } else {
    benchmarks["bloodWasm"] = { skipped: `missing ${BLOODVER_WASM_PATH}` };
  }

  // 6. Blood / O-negative (real gallery binary): cold vs warmApp + step-by-step vs coalesced runBatch
  console.log(
    "\n[6/10] Blood / O-negative gallery (cold vs warmApp + step-by-step vs runBatch)...",
  );
  const galleryBin = join(ONEG_DIST_DIR, "gallery", "gallery");
  if (existsSync(galleryBin)) {
    const scope = `bench-oneg-${process.pid}`;
    const coldT0 = performance.now();
    const coldDrv = await runEffectPromise(
      createONegativeDriver({
        platform: "linux",
        appPath: galleryBin,
        headless: true,
        xvfb: true,
        warmApp: false,
      }),
    );
    await runEffectPromise(coldDrv.launchApp(galleryBin));
    const coldLaunchMs = Math.round(performance.now() - coldT0);
    await runEffectPromise(coldDrv.killApp(galleryBin));

    const warmSeedDrv = await runEffectPromise(
      createONegativeDriver({
        platform: "linux",
        appPath: galleryBin,
        headless: true,
        xvfb: true,
        warmApp: true,
        warmAppScope: scope,
      }),
    );
    await runEffectPromise(warmSeedDrv.launchApp(galleryBin));
    await runEffectPromise(warmSeedDrv.killApp(galleryBin));

    const warmT0 = performance.now();
    const warmDrv = await runEffectPromise(
      createONegativeDriver({
        platform: "linux",
        appPath: galleryBin,
        headless: true,
        xvfb: true,
        warmApp: true,
        warmAppScope: scope,
      }),
    );
    await runEffectPromise(warmDrv.launchApp(galleryBin));
    const warmLaunchMs = Math.round(performance.now() - warmT0);

    const rawTree = await runEffectPromise(warmDrv.dumpHierarchy);
    const parsedTree: unknown = JSON.parse(rawTree);
    const nodes =
      isRecord(parsedTree) && Array.isArray(parsedTree["nodes"]) ? parsedTree["nodes"] : [];
    const seenNodes = nodes.filter(
      (n): n is Record<string, unknown> =>
        isRecord(n) && n["seen"] === true && typeof n["name"] === "string" && n["name"].length > 0,
    );
    const targetBtn =
      seenNodes.find((n) => n["role"] === "button" && n["on"] === true) ?? seenNodes[0];
    const targetId = typeof targetBtn?.["name"] === "string" ? targetBtn["name"] : "";

    const stepTimes: number[] = [];
    const batchTimes: number[] = [];
    if (targetId) {
      for (let r = 0; r < 6; r++) {
        const s0 = performance.now();
        await runEffectPromise(warmDrv.findNativeElement!({ testID: targetId }));
        await runEffectPromise(warmDrv.dumpHierarchy);
        await runEffectPromise(warmDrv.dumpHierarchy);
        await runEffectPromise(warmDrv.dumpHierarchy);
        stepTimes.push(performance.now() - s0);

        const b0 = performance.now();
        const bRes = await runEffectPromise(
          warmDrv.runBatch!([
            { op: "expectVisible", selector: { testID: targetId } },
            { op: "expectEnabled", selector: { testID: targetId } },
            { op: "expectVisible", selector: { testID: targetId } },
          ]),
        );
        if (!bRes.ok) throw new Error(`O-negative batch failed: ${bRes.error}`);
        batchTimes.push(performance.now() - b0);
      }
    }
    await runEffectPromise(warmDrv.killApp(galleryBin));
    stopWarmDaemons();

    const stepMed = median(stepTimes);
    const batchMed = median(batchTimes);
    console.log(
      `  oneg coldLaunch=${coldLaunchMs}ms warmAttach=${warmLaunchMs}ms (${Math.round((coldLaunchMs / Math.max(1, warmLaunchMs)) * 10) / 10}x) 3-assert step=${stepMed}ms batch=${batchMed}ms`,
    );
    benchmarks["oNegative"] = {
      app: "gallery",
      coldLaunchMs,
      warmAttachMs: warmLaunchMs,
      launchSpeedup: Math.round((coldLaunchMs / Math.max(1, warmLaunchMs)) * 100) / 100,
      targetElementId: targetId,
      assertionsStepByStepMedianMs: stepMed,
      assertionsBatchMedianMs: batchMed,
      assertionsBatchSpeedup: batchMed > 0 ? Math.round((stepMed / batchMed) * 100) / 100 : null,
    };
  } else {
    benchmarks["oNegative"] = { skipped: `missing ${galleryBin}` };
  }

  // 7. In-app native-bridge loopback TCP NDJSON transport latency
  console.log("\n[7/10] native-bridge loopback TCP NDJSON transport latency...");
  const nbToken = generateNativeBridgeToken();
  const nbServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    const rl = createInterface({ input: socket });
    rl.on("line", (line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) return;
      const op = typeof parsed["op"] === "string" ? parsed["op"] : "";
      const id = parsed["id"];
      if (op === "hello") {
        socket.write(`${JSON.stringify({ id, ok: parsed["token"] === nbToken, v: 1 })}\n`);
      } else if (op === "tree") {
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            screen: { w: 390, h: 844 },
            root: {
              id: "root",
              visible: true,
              bounds: { x: 0, y: 0, width: 390, height: 844 },
              children: [
                {
                  id: "cta",
                  text: "Continue",
                  visible: true,
                  enabled: true,
                  clickable: true,
                  bounds: { x: 20, y: 100, width: 200, height: 48 },
                },
              ],
            },
          })}\n`,
        );
      } else if (op === "batch") {
        const ops = Array.isArray(parsed["ops"]) ? parsed["ops"] : [];
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            steps: ops.map((sub) => ({
              command: isRecord(sub) && typeof sub["op"] === "string" ? sub["op"] : "op",
              status: "passed",
              durationMs: 0.05,
            })),
          })}\n`,
        );
      } else {
        socket.write(`${JSON.stringify({ id, ok: true })}\n`);
      }
    });
  });
  await new Promise<void>((r) => nbServer.listen(0, "127.0.0.1", r));
  const nbPort = getTcpPort(nbServer);
  try {
    const nbDrv = await runEffectPromise(
      createNativeBridgeDriver({ platform: "ios", port: nbPort, token: nbToken }),
    );
    await runEffectPromise(nbDrv.launchApp("com.example.bench"));
    const treeMs: number[] = [];
    const tapMs: number[] = [];
    const batch10Ms: number[] = [];
    for (let i = 0; i < 40; i++) {
      let t = performance.now();
      await runEffectPromise(nbDrv.dumpHierarchy);
      treeMs.push(performance.now() - t);

      t = performance.now();
      await runEffectPromise(nbDrv.tapAtCoordinate(100, 120));
      tapMs.push(performance.now() - t);

      t = performance.now();
      await runEffectPromise(
        nbDrv.runBatch!([
          { op: "tap", selector: { testID: "cta" } },
          { op: "expectVisible", selector: { testID: "cta" } },
          { op: "expectText", selector: { testID: "cta" }, text: "Continue", exact: true },
          { op: "tap", selector: { testID: "cta" } },
          { op: "expectVisible", selector: { testID: "cta" } },
          { op: "tap", selector: { testID: "cta" } },
          { op: "expectVisible", selector: { testID: "cta" } },
          { op: "tap", selector: { testID: "cta" } },
          { op: "expectVisible", selector: { testID: "cta" } },
          { op: "expectEnabled", selector: { testID: "cta" } },
        ]),
      );
      batch10Ms.push(performance.now() - t);
    }
    await runEffectPromise(nbDrv.killApp("com.example.bench"));
    benchmarks["nativeBridgeTransport"] = {
      caveat:
        "Loopback NDJSON TypeScript driver benchmark only (Swift/Kotlin adapters not compiled on Linux)",
      treeMedianMs: median(treeMs),
      tapMedianMs: median(tapMs),
      batch10MedianMs: median(batch10Ms),
    };
    console.log("  native-bridge transport:", benchmarks["nativeBridgeTransport"]);
  } finally {
    await new Promise<void>((r) => nbServer.close(() => r()));
  }

  // 8. Desktop persistent NDJSON daemon vs 50 cold subprocess spawns
  console.log("\n[8/10] Desktop persistent NDJSON daemon vs 50 cold subprocess spawns...");
  const spawnStart = performance.now();
  for (let i = 0; i < 50; i++) {
    await new Promise<void>((done, reject) => {
      const child = spawn("bun", ["-e", "console.log('{\"ok\":true}')"]);
      child.once("error", reject);
      child.once("exit", () => done());
    });
  }
  const coldSpawn50Ms = Math.round((performance.now() - spawnStart) * 100) / 100;

  const workerScript = `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const p = JSON.parse(line);
      process.stdout.write(JSON.stringify({ id: p.id, ok: true }) + "\\n");
    });
  `;
  const daemonClient = spawnMacNativeDaemonClient("bun", ["-e", workerScript]);
  const daemonStart = performance.now();
  for (let i = 0; i < 50; i++) {
    await daemonClient.request({ op: "tap", x: 10, y: 20 });
  }
  const daemon50Ms = Math.round((performance.now() - daemonStart) * 100) / 100;
  await daemonClient.close();
  benchmarks["desktopPersistentDaemon"] = {
    caveat:
      "Mock NDJSON stdio worker on Linux (SpanaMacDaemon.swift and Windows PowerShell UIA require macOS/Windows)",
    cold50SubprocessSpawnsMs: coldSpawn50Ms,
    persistentDaemon50OpsMs: daemon50Ms,
    speedup: daemon50Ms > 0 ? Math.round((coldSpawn50Ms / daemon50Ms) * 100) / 100 : null,
  };
  console.log("  desktop daemon:", benchmarks["desktopPersistentDaemon"]);

  // 9. apksim persistent keep-alive TCP vs ephemeral TCP (100 commands)
  console.log("\n[9/10] apksim persistent keep-alive TCP vs ephemeral TCP (100 commands)...");
  const apkServer = net.createServer((socket) => {
    socket.setNoDelay(true);
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        buf = buf.slice(nl + 1);
        socket.write('{"ok":true,"rev":1}\n');
        nl = buf.indexOf("\n");
      }
    });
  });
  await new Promise<void>((r) => apkServer.listen(0, "127.0.0.1", r));
  const apkPort = getTcpPort(apkServer);
  try {
    const ephStart = performance.now();
    for (let i = 0; i < 100; i++) {
      await new Promise<void>((done, reject) => {
        const s = net.createConnection(apkPort, "127.0.0.1");
        s.setNoDelay(true);
        let d = "";
        s.once("error", reject);
        s.on("data", (chunk) => {
          d += chunk.toString("utf8");
          if (d.includes("\n")) {
            s.destroy();
            done();
          }
        });
        s.write("ui rev\n");
      });
    }
    const eph100Ms = Math.round((performance.now() - ephStart) * 100) / 100;

    const persistent = createApkSimTcpClient(apkPort);
    const persStart = performance.now();
    for (let i = 0; i < 100; i++) {
      await persistent.send("ui rev");
    }
    const pers100Ms = Math.round((performance.now() - persStart) * 100) / 100;
    persistent.close();

    benchmarks["apksimTcp"] = {
      caveat: "Loopback mock TCP server on Linux (apksim binary not installed on Linux)",
      ephemeral100CmdsMs: eph100Ms,
      persistent100CmdsMs: pers100Ms,
      speedup: pers100Ms > 0 ? Math.round((eph100Ms / pers100Ms) * 100) / 100 : null,
    };
    console.log("  apksim TCP:", benchmarks["apksimTcp"]);
  } finally {
    await new Promise<void>((r) => apkServer.close(() => r()));
  }
} finally {
  stopWarmDaemons();
  rmSync(tempRoot, { recursive: true, force: true });
}

hostInfo["loadAverageEnd"] = Math.round((loadavg()[0] ?? 0) * 100) / 100;

const outPath = resolve(here, "results.json");
writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, "utf8");
console.log(`\nWrote ${outPath}`);
process.exit(0);
