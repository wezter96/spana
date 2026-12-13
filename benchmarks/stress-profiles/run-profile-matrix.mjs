import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {object} DurationSummary
 * @property {number} count
 * @property {number} sumMs
 * @property {number} avgMs
 * @property {number} p50Ms
 * @property {number} p95Ms
 * @property {number} maxMs
 */

/**
 * @typedef {object} CommandRunOptions
 * @property {string} [cwd]
 * @property {Record<string, string>} [env]
 */

/**
 * @typedef {object} CommandRunResult
 * @property {number} exitCode
 * @property {number} wallMs
 * @property {number | null} peakRssMb
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {object} MatrixEntry
 * @property {string} id
 * @property {string} runtime
 * @property {string} bin
 * @property {string} isolation
 * @property {number} workers
 */

/**
 * @typedef {object} FlowReportEntry
 * @property {string} name
 * @property {string} status
 * @property {boolean} flaky
 * @property {number} durationMs
 * @property {string} errorMessage
 */

/**
 * @typedef {object} ProfileSummary
 * @property {number} passed
 * @property {number} failed
 * @property {number} count
 * @property {number} sumMs
 * @property {number} avgMs
 * @property {number} p50Ms
 * @property {number} p95Ms
 * @property {number} maxMs
 */

/**
 * @typedef {object} FailureDetail
 * @property {string} name
 * @property {string} error
 */

/**
 * @typedef {object} MatrixResult
 * @property {string} id
 * @property {string} runtime
 * @property {string} isolation
 * @property {number} workers
 * @property {number} exitCode
 * @property {number} wallMs
 * @property {number | null} peakRssMb
 * @property {number} approxLaunchOverheadMs
 * @property {number} orphanChromes
 * @property {number} total
 * @property {number} passed
 * @property {number} failed
 * @property {number} flaky
 * @property {DurationSummary} overall
 * @property {Record<string, ProfileSummary>} byProfile
 * @property {Array<FailureDetail>} failures
 */

/**
 * @typedef {object} ExtraCheck
 * @property {string} name
 * @property {boolean} ok
 * @property {string} detail
 * @property {string} [errorLog]
 */

/**
 * @typedef {object} ConcurrencyStats
 * @property {number} totalEntered
 * @property {number} peak
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const cliPath = resolve(repoRoot, "packages/spana/dist/cli.js");
const configPath = resolve(here, "spana.config.ts");
const resultsJsonOut = resolve(here, "results.json");
const PRIMARY_PORT = Number(process.env.STRESS_PORT || 4410);
const CROSS_ORIGIN_PORT = Number(process.env.STRESS_OOPIF_PORT || 4411);
// Dedicated short (<40 chars) TMPDIR so our orphan-Chrome audit catches 100% of leaks
// from this run without false-positives from concurrent Spana runs in sibling repos.
const runTmpDir = `/tmp/spb-${process.pid}`;
mkdirSync(runTmpDir, { recursive: true });

/**
 * @param {object} err
 * @returns {string}
 */
function formatErrorObject(err) {
  if ("message" in err && typeof err.message === "string" && err.message) {
    return err.message;
  }
  return JSON.stringify(err) || "unknown";
}

/**
 * @param {object} item
 * @returns {string}
 */
function extractReportErrorMessage(item) {
  if (!("error" in item) || item.error === undefined || item.error === null) {
    return "unknown";
  }
  const err = item.error;
  if (typeof err === "string") return err || "unknown";
  if (typeof err === "object") return formatErrorObject(err);
  if (typeof err === "number" || typeof err === "boolean") return String(err);
  return JSON.stringify(err) || "unknown";
}

/**
 * @param {object} item
 * @returns {FlowReportEntry}
 */
function parseReportEntry(item) {
  return {
    name: "name" in item && typeof item.name === "string" ? item.name : "",
    status: "status" in item && typeof item.status === "string" ? item.status : "",
    flaky: "flaky" in item && Boolean(item.flaky),
    durationMs: "durationMs" in item && typeof item.durationMs === "number" ? item.durationMs : 0,
    errorMessage: extractReportErrorMessage(item),
  };
}

/**
 * @param {string} raw
 * @returns {Array<FlowReportEntry>}
 */
function parseReportResults(raw) {
  /** @type {unknown} */
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("results" in parsed)) {
    return [];
  }
  const rawResults = parsed.results;
  if (!Array.isArray(rawResults)) {
    return [];
  }
  /** @type {Array<FlowReportEntry>} */
  const entries = [];
  for (const rawItem of rawResults) {
    /** @type {unknown} */
    const item = rawItem;
    if (typeof item === "object" && item !== null) {
      entries.push(parseReportEntry(item));
    }
  }
  return entries;
}

/**
 * @param {string} url
 * @returns {Promise<ConcurrencyStats>}
 */
async function fetchConcurrencyStats(url) {
  const response = await fetch(url);
  /** @type {unknown} */
  const data = await response.json();
  const totalEntered =
    typeof data === "object" &&
    data !== null &&
    "totalEntered" in data &&
    typeof data.totalEntered === "number"
      ? data.totalEntered
      : 0;
  const peak =
    typeof data === "object" && data !== null && "peak" in data && typeof data.peak === "number"
      ? data.peak
      : 0;
  return { totalEntered, peak };
}

/**
 * @returns {number}
 */
function countOrphanSpanaChromes() {
  const res = spawnSync("pgrep", ["-fa", `${runTmpDir}/spana-cdp-`], {
    encoding: "utf8",
  });
  if (res.status !== 0) return 0;
  const out = res.stdout.trim();
  if (!out) return 0;
  return out.split("\n").filter((line) => line.trim() && !line.includes("pgrep")).length;
}

/**
 * @param {string} url
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server did not become healthy at ${url} within ${timeoutMs}ms`);
}

/**
 * @param {ReadonlyArray<number>} sorted
 * @param {number} p
 * @returns {number}
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

/**
 * @param {ReadonlyArray<number>} durations
 * @returns {DurationSummary}
 */
function summarizeDurations(durations) {
  if (durations.length === 0) return { count: 0, sumMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = durations.toSorted((a, b) => a - b);
  const sumMs = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    sumMs: Math.round(sumMs),
    avgMs: Math.round(sumMs / sorted.length),
    p50Ms: Math.round(percentile(sorted, 50)),
    p95Ms: Math.round(percentile(sorted, 95)),
    maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
  };
}

/**
 * @param {string} cmd
 * @param {ReadonlyArray<string>} args
 * @param {CommandRunOptions} [opts]
 * @returns {Promise<CommandRunResult>}
 */
function runCommandWithRss(cmd, args, opts = {}) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const useTime = existsSync("/usr/bin/time");
    const timeOutFile = useTime
      ? resolve(
          here,
          `.time-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
        )
      : null;
    const spawnCmd = timeOutFile !== null ? "/usr/bin/time" : cmd;
    /** @type {Array<string>} */
    const spawnArgs = timeOutFile !== null ? ["-v", "-o", timeOutFile, cmd, ...args] : [...args];

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd || here,
      env: { ...process.env, TMPDIR: runTmpDir, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      const wallMs = Date.now() - startedAt;
      /** @type {number | null} */
      let peakRssKb = null;
      if (timeOutFile && existsSync(timeOutFile)) {
        try {
          const timeText = readFileSync(timeOutFile, "utf8");
          const m = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(timeText);
          if (m) peakRssKb = Number(m[1]);
        } finally {
          rmSync(timeOutFile, { force: true });
        }
      }
      resolvePromise({
        exitCode: code ?? -1,
        wallMs,
        peakRssMb: peakRssKb !== null ? Number((peakRssKb / 1024).toFixed(1)) : null,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * Give Chrome's subprocesses up to 1.5s to finish exiting before flagging true orphans.
 * @returns {Promise<number>}
 */
async function waitForOrphanChromeCount() {
  let orphanChromes = 0;
  for (let waitAttempt = 0; waitAttempt < 10; waitAttempt++) {
    await new Promise((r) => setTimeout(r, 150));
    orphanChromes = countOrphanSpanaChromes();
    if (orphanChromes === 0) break;
  }
  return orphanChromes;
}

/**
 * @param {ReadonlyArray<FlowReportEntry>} results
 * @returns {Record<string, ProfileSummary>}
 */
function summarizeByProfile(results) {
  /** @type {Record<string, ProfileSummary>} */
  const byProfile = {};
  for (let p = 1; p <= 12; p++) {
    const prefix = `P${p}-`;
    const profResults = results.filter((r) => r.name.includes(prefix));
    byProfile[`P${p}`] = {
      passed: profResults.filter((r) => r.status === "passed").length,
      failed: profResults.filter((r) => r.status === "failed").length,
      ...summarizeDurations(profResults.map((r) => r.durationMs || 0)),
    };
  }
  return byProfile;
}

/**
 * @param {MatrixResult} result
 * @param {CommandRunResult} run
 */
function logMatrixOutcome(result, run) {
  console.log(
    `Result [${result.id}]: ${result.passed}/${result.total} passed, ${result.failed} failed, wall=${(result.wallMs / 1000).toFixed(2)}s, avg=${result.overall.avgMs}ms, p50=${result.overall.p50Ms}ms, p95=${result.overall.p95Ms}ms, overhead~${result.approxLaunchOverheadMs}ms, peakRSS=${result.peakRssMb ?? "n/a"}MB, orphans=${result.orphanChromes}`,
  );
  for (const f of result.failures) {
    console.log(`  FAIL: ${f.name} -> ${f.error.slice(0, 240)}`);
  }
  if (run.exitCode !== 0 && result.failures.length === 0) {
    console.log(
      `  EXIT=${run.exitCode}\n  STDERR: ${run.stderr.slice(-1000)}\n  STDOUT: ${run.stdout.slice(-1000)}`,
    );
  }
}

/**
 * @param {MatrixEntry} entry
 * @returns {Promise<MatrixResult>}
 */
async function runMatrixEntry(entry) {
  const reportFile = resolve(here, `.report-${entry.id}.json`);
  rmSync(reportFile, { force: true });

  const cliArgs = [
    cliPath,
    "test",
    "--config",
    configPath,
    "--workers",
    String(entry.workers),
    "--reporter",
    `json:${reportFile}`,
  ];

  console.log(
    `\n=== Running [${entry.id}] (${entry.runtime} | ${entry.isolation} | ${entry.workers}w) ===`,
  );
  const run = await runCommandWithRss(entry.bin, cliArgs, {
    env: {
      STRESS_PORT: String(PRIMARY_PORT),
      STRESS_OOPIF_PORT: String(CROSS_ORIGIN_PORT),
      STRESS_ISOLATION: entry.isolation,
      STRESS_ENGINE: "cdp",
    },
  });

  const orphanChromes = await waitForOrphanChromeCount();
  const results = existsSync(reportFile)
    ? parseReportResults(readFileSync(reportFile, "utf8"))
    : [];
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const flaky = results.filter((r) => r.flaky).length;
  const failures = results
    .filter((r) => r.status === "failed")
    .map((r) => ({ name: r.name, error: r.errorMessage }));
  const overall = summarizeDurations(results.map((r) => r.durationMs || 0));
  const approxLaunchOverheadMs = Math.max(
    0,
    Math.round(run.wallMs - overall.sumMs / Math.max(1, entry.workers)),
  );

  /** @type {MatrixResult} */
  const matrixResult = {
    id: entry.id,
    runtime: entry.runtime,
    isolation: entry.isolation,
    workers: entry.workers,
    exitCode: run.exitCode,
    wallMs: run.wallMs,
    peakRssMb: run.peakRssMb,
    approxLaunchOverheadMs,
    orphanChromes,
    total: results.length,
    passed,
    failed,
    flaky,
    overall,
    byProfile: summarizeByProfile(results),
    failures,
  };
  logMatrixOutcome(matrixResult, run);
  return matrixResult;
}

/**
 * @param {string} label
 * @param {string} bin
 * @returns {Promise<ExtraCheck>}
 */
async function checkHelpCommand(label, bin) {
  const helpRes = await runCommandWithRss(bin, [cliPath, "test", "--help"]);
  return {
    name: `${label}: spana test --help`,
    ok: helpRes.exitCode === 0 && helpRes.stdout.includes("Usage: spana test"),
    detail: `exit=${helpRes.exitCode}`,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @param {string} projectsDir
 * @param {string} projectsCfg
 * @param {string} authStateFile
 * @returns {Promise<ExtraCheck>}
 */
async function checkSetupDependencyWithTag(label, bin, projectsDir, projectsCfg, authStateFile) {
  rmSync(authStateFile, { force: true });
  const depRes = await runCommandWithRss(
    bin,
    [cliPath, "test", "--config", projectsCfg, "--tag", "smoke"],
    { cwd: projectsDir, env: { STRESS_PORT: String(PRIMARY_PORT) } },
  );
  return {
    name: `${label}: dependencies:[setup] with --tag smoke`,
    ok:
      depRes.exitCode === 0 &&
      depRes.stdout.includes("auth.setup") &&
      depRes.stdout.includes("authed-smoke") &&
      !depRes.stdout.includes("authed-extra") &&
      depRes.stdout.includes("web (Direct CDP)"),
    detail: `exit=${depRes.exitCode}, hasDirectCdp=${depRes.stdout.includes("web (Direct CDP)")}`,
    errorLog: depRes.stdout + "\n" + depRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @returns {Promise<ExtraCheck>}
 */
async function checkMultiFileArgs(label, bin) {
  const multiRes = await runCommandWithRss(
    bin,
    [
      cliPath,
      "test",
      "--config",
      configPath,
      "flows/01-spa-hydration-text.flow.ts",
      "flows/03-hover-focus-visibility.flow.ts",
      "--grep",
      "P1-01|P3-01",
    ],
    { env: { STRESS_PORT: String(PRIMARY_PORT), STRESS_ISOLATION: "fresh" } },
  );
  return {
    name: `${label}: multi-file positional CLI args`,
    ok:
      multiRes.exitCode === 0 &&
      multiRes.stdout.includes("P1-01") &&
      multiRes.stdout.includes("P3-01"),
    detail: `exit=${multiRes.exitCode}`,
    errorLog: multiRes.stdout + "\n" + multiRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @returns {Promise<ExtraCheck>}
 */
async function checkDeepTmpdirLaunch(label, bin) {
  const deepTmp = `/tmp/spana-deep-tmpdir-${"a".repeat(95)}`;
  mkdirSync(deepTmp, { recursive: true });
  const deepRes = await runCommandWithRss(
    bin,
    [
      cliPath,
      "test",
      "--config",
      configPath,
      "flows/10-resilience-chaos.flow.ts",
      "--grep",
      "P10-01",
    ],
    {
      env: {
        TMPDIR: deepTmp,
        STRESS_PORT: String(PRIMARY_PORT),
        STRESS_ISOLATION: "fresh",
      },
    },
  );
  rmSync(deepTmp, { recursive: true, force: true });
  return {
    name: `${label}: deep TMPDIR (>108B) Chromium launch`,
    ok: deepRes.exitCode === 0 && deepRes.stdout.includes("P10-01"),
    detail: `exit=${deepRes.exitCode}`,
    errorLog: deepRes.stdout + "\n" + deepRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @returns {Promise<ExtraCheck>}
 */
async function checkValidateReadsConfig(label, bin) {
  const valRes = await runCommandWithRss(bin, [cliPath, "validate"], { cwd: here });
  return {
    name: `${label}: spana validate reads config.flowDir`,
    ok: valRes.exitCode === 0 && valRes.stdout.includes("12 flow(s) valid"),
    detail: `exit=${valRes.exitCode}, out=${valRes.stdout.trim()}`,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @returns {Promise<ExtraCheck>}
 */
async function checkRuntimeSkip(label, bin) {
  const skipFlowPath = resolve(here, `.tmp-skip-${label}.flow.ts`);
  writeFileSync(
    skipFlowPath,
    `import { flow } from "../../packages/spana/dist/index.js";
export default flow("runtime-skip-check", async (ctx) => {
  ctx.skip("feature disabled in stress check");
});
`,
  );
  const skipRes = await runCommandWithRss(
    bin,
    [cliPath, "test", "--config", configPath, skipFlowPath],
    { env: { STRESS_PORT: String(PRIMARY_PORT), STRESS_ISOLATION: "fresh" } },
  );
  rmSync(skipFlowPath, { force: true });
  return {
    name: `${label}: runtime ctx.skip() exits 0 & reports skipped`,
    ok:
      skipRes.exitCode === 0 &&
      skipRes.stdout.includes("1 skipped") &&
      skipRes.stdout.includes("feature disabled in stress check"),
    detail: `exit=${skipRes.exitCode}`,
    errorLog: skipRes.stdout + "\n" + skipRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @param {string} projectsDir
 * @returns {Promise<ExtraCheck>}
 */
async function checkWaveConcurrencyCap(label, bin, projectsDir) {
  const waveCapDir = resolve(projectsDir, "wave-cap");
  const waveCapCfg = resolve(waveCapDir, "spana-wavecap.config.ts");
  await fetch(`http://127.0.0.1:${PRIMARY_PORT}/api/concurrency/reset`);
  const waveRes = await runCommandWithRss(
    bin,
    [cliPath, "test", "--config", waveCapCfg, "--workers", "2"],
    { cwd: waveCapDir, env: { STRESS_PORT: String(PRIMARY_PORT) } },
  );
  const concStats = await fetchConcurrencyStats(
    `http://127.0.0.1:${PRIMARY_PORT}/api/concurrency/stats`,
  );
  return {
    name: `${label}: 5-project wave caps concurrency to --workers 2`,
    ok:
      waveRes.exitCode === 0 &&
      concStats.totalEntered === 5 &&
      concStats.peak >= 1 &&
      concStats.peak <= 2,
    detail: `exit=${waveRes.exitCode}, entered=${concStats.totalEntered}, peak=${concStats.peak}`,
    errorLog: waveRes.stdout + "\n" + waveRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @param {string} projectsDir
 * @returns {Promise<ExtraCheck>}
 */
async function checkUnbalancedWaveSaturation(label, bin, projectsDir) {
  const unbalancedDir = resolve(projectsDir, "wave-unbalanced");
  const unbalancedCfg = resolve(unbalancedDir, "spana-unbalanced.config.ts");
  await fetch(`http://127.0.0.1:${PRIMARY_PORT}/api/concurrency/reset`);
  const unbalRes = await runCommandWithRss(
    bin,
    [cliPath, "test", "--config", unbalancedCfg, "--workers", "4"],
    { cwd: unbalancedDir, env: { STRESS_PORT: String(PRIMARY_PORT) } },
  );
  const unbalStats = await fetchConcurrencyStats(
    `http://127.0.0.1:${PRIMARY_PORT}/api/concurrency/stats`,
  );
  return {
    name: `${label}: unbalanced 5-project wave dynamically saturates --workers 4`,
    ok:
      unbalRes.exitCode === 0 &&
      unbalStats.totalEntered === 20 &&
      unbalStats.peak >= 3 &&
      unbalStats.peak <= 4 &&
      unbalRes.wallMs < 6_800,
    detail: `exit=${unbalRes.exitCode}, entered=${unbalStats.totalEntered}, peak=${unbalStats.peak}, wall=${(unbalRes.wallMs / 1000).toFixed(2)}s`,
    errorLog: unbalRes.stdout + "\n" + unbalRes.stderr,
  };
}

/**
 * @param {string} label
 * @param {string} bin
 * @param {string} projectsDir
 * @param {string} projectsCfg
 * @param {string} authStateFile
 * @returns {Promise<Array<ExtraCheck>>}
 */
async function runRuntimeExtraChecks(label, bin, projectsDir, projectsCfg, authStateFile) {
  return [
    await checkHelpCommand(label, bin),
    await checkSetupDependencyWithTag(label, bin, projectsDir, projectsCfg, authStateFile),
    await checkMultiFileArgs(label, bin),
    await checkDeepTmpdirLaunch(label, bin),
    await checkValidateReadsConfig(label, bin),
    await checkRuntimeSkip(label, bin),
    await checkWaveConcurrencyCap(label, bin, projectsDir),
    await checkUnbalancedWaveSaturation(label, bin, projectsDir),
  ];
}

/**
 * @returns {Promise<Array<ExtraCheck>>}
 */
async function runExtraChecks() {
  /** @type {Array<ExtraCheck>} */
  const checks = [];
  const projectsDir = resolve(here, "projects-test");
  const projectsCfg = resolve(projectsDir, "spana-projects.config.ts");
  const authStateFile = resolve(projectsDir, ".auth-state.json");

  /** @type {ReadonlyArray<readonly [string, string]>} */
  const runtimes = [
    ["node", process.execPath],
    ["bun", "bun"],
  ];

  for (const [label, bin] of runtimes) {
    checks.push(
      ...(await runRuntimeExtraChecks(label, bin, projectsDir, projectsCfg, authStateFile)),
    );
  }

  await new Promise((r) => setTimeout(r, 350));
  const orphanAfterExtra = countOrphanSpanaChromes();
  checks.push({
    name: "orphan-check after extra checks",
    ok: orphanAfterExtra === 0,
    detail: `orphans=${orphanAfterExtra}`,
  });

  console.log("\n=== Extra CLI & Resilience Checks ===");
  for (const c of checks) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.name} (${c.detail})`);
    if (!c.ok && c.errorLog) {
      console.log(`    LOG: ${c.errorLog.slice(-600).replaceAll("\n", "\n    ")}`);
    }
  }
  return checks;
}

const server = spawn(process.execPath, [resolve(here, "server.mjs")], {
  env: {
    ...process.env,
    STRESS_PORT: String(PRIMARY_PORT),
    STRESS_OOPIF_PORT: String(CROSS_ORIGIN_PORT),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  await waitForHealth(`http://127.0.0.1:${PRIMARY_PORT}/health`);
  console.log(`Stress server ready on :${PRIMARY_PORT} and :${CROSS_ORIGIN_PORT}`);

  const matrixFilter = process.env.STRESS_MATRIX_FILTER || "";
  /** @type {Array<MatrixEntry>} */
  const fullMatrix = [
    { id: "node-fresh-1w", runtime: "node", bin: process.execPath, isolation: "fresh", workers: 1 },
    {
      id: "node-hot-1w",
      runtime: "node",
      bin: process.execPath,
      isolation: "hot-cache",
      workers: 1,
    },
    { id: "node-fresh-4w", runtime: "node", bin: process.execPath, isolation: "fresh", workers: 4 },
    {
      id: "node-hot-4w",
      runtime: "node",
      bin: process.execPath,
      isolation: "hot-cache",
      workers: 4,
    },
    { id: "bun-fresh-1w", runtime: "bun", bin: "bun", isolation: "fresh", workers: 1 },
    { id: "bun-hot-1w", runtime: "bun", bin: "bun", isolation: "hot-cache", workers: 1 },
    { id: "bun-fresh-4w", runtime: "bun", bin: "bun", isolation: "fresh", workers: 4 },
    { id: "bun-hot-4w", runtime: "bun", bin: "bun", isolation: "hot-cache", workers: 4 },
  ].filter((e) => !matrixFilter || e.id.includes(matrixFilter));

  /** @type {Array<MatrixResult>} */
  const matrixResults = [];
  for (const entry of fullMatrix) {
    matrixResults.push(await runMatrixEntry(entry));
  }

  const extraChecks = process.env.SKIP_EXTRA_CHECKS ? [] : await runExtraChecks();

  const summary = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    bunVersion: execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(),
    matrix: matrixResults,
    extraChecks,
  };
  writeFileSync(resultsJsonOut, JSON.stringify(summary, null, 2));
  console.log(`\nWrote profiling results to ${resultsJsonOut}`);

  const anyFail =
    matrixResults.some(
      (m) => m.exitCode !== 0 || m.failed > 0 || m.passed !== 120 || m.orphanChromes > 0,
    ) || extraChecks.some((c) => !c.ok);
  process.exitCode = anyFail ? 1 : 0;
} finally {
  server.kill("SIGTERM");
  rmSync(runTmpDir, { recursive: true, force: true });
}
