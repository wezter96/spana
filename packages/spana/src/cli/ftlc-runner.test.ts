import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { flow } from "../api/flow.js";
import { findFtlcBinary } from "../core/ftlc-accel.js";
import {
  areFlowsFtlcEligible,
  buildStepPlaceholders,
  classifyBatchError,
  isFtlcBatchConfigEligible,
  resolveBaseWebUrl,
  resolveFlowUrl,
  runFtlcBatchFlows,
} from "./ftlc-runner.js";
import { runTestCommandWithResult } from "./test-command.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { ProvConfig } from "../schemas/config.js";
import type { TestCommandOptions } from "./test-command-types.js";

const flowApiPath = resolve(import.meta.dir, "../api/flow.ts");
const matrixApiPath = resolve(import.meta.dir, "../api/matrix.ts");

describe("FTLC native test runner", () => {
  test("eligibility checks respect incompatible flags and compiledPlan presence", () => {
    const baseCfg = {
      platforms: ["web" as const],
      execution: { web: { engine: "cdp" as const, headless: true } },
    };
    expect(isFtlcBatchConfigEligible({ platforms: ["web"] }, baseCfg, ["web"])).toBe(true);
    expect(
      isFtlcBatchConfigEligible({ platforms: ["web"], filmstrip: true }, baseCfg, ["web"]),
    ).toBe(false);
    expect(isFtlcBatchConfigEligible({ platforms: ["web"], trace: true }, baseCfg, ["web"])).toBe(
      false,
    );
    expect(
      isFtlcBatchConfigEligible(
        { platforms: ["web"], ftlc: false },
        {
          ...baseCfg,
          execution: { ...baseCfg.execution, ftlc: { enabled: false } },
        },
        ["web"],
      ),
    ).toBe(false);
    expect(isFtlcBatchConfigEligible({ platforms: ["android"] }, baseCfg, ["android"])).toBe(false);

    const compiled = flow.batch("ok", (b) => b.expectVisible({ testID: "x" }));
    const dynamic = flow("dyn", async () => {});
    expect(areFlowsFtlcEligible([compiled])).toBe(true);
    expect(areFlowsFtlcEligible([compiled, dynamic])).toBe(false);
    expect(areFlowsFtlcEligible([])).toBe(false);
    expect(
      areFlowsFtlcEligible([{ ...compiled, config: { ...compiled.config, fail: true } }]),
    ).toBe(false);
    expect(
      areFlowsFtlcEligible([{ ...compiled, config: { ...compiled.config, retries: 1 } }]),
    ).toBe(false);
    expect(
      areFlowsFtlcEligible([{ ...compiled, config: { ...compiled.config, retries: 0 } }]),
    ).toBe(true);
  });

  test("eligibility rejects every incompatible web, artifact, retry, and hook configuration", () => {
    const baseCfg = {
      platforms: ["web" as const],
      execution: { web: { engine: "cdp" as const, headless: true } },
    };
    const webCfg = (web: object) => ({
      ...baseCfg,
      execution: { ...baseCfg.execution, web: { ...baseCfg.execution.web, ...web } },
    });
    const cases: Array<readonly [TestCommandOptions, ProvConfig]> = [
      [{ platforms: ["web"] }, webCfg({ engine: "playwright" })],
      [{ platforms: ["web"] }, webCfg({ engine: "obscura" })],
      [{ platforms: ["web"] }, webCfg({ headless: false })],
      [{ platforms: ["web"] }, webCfg({ cdpPipe: true })],
      [{ platforms: ["web"] }, webCfg({ profiling: true })],
      [{ platforms: ["web"], device: "phone" }, baseCfg],
      [{ platforms: ["web"], debugOnFailure: true }, baseCfg],
      [{ platforms: ["web"], profile: true }, baseCfg],
      [{ platforms: ["web"], jsCoverage: true }, baseCfg],
      [{ platforms: ["web"], recordImpact: true }, baseCfg],
      [{ platforms: ["web"], virtualClock: true }, baseCfg],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { stepFrames: { enabled: true } } }],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { trace: true } }],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { jsCoverage: true } }],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { recordImpact: true } }],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { har: true } }],
      [{ platforms: ["web"] }, { ...baseCfg, artifacts: { video: "on" } }],
      [{ platforms: ["web"] }, { ...baseCfg, profiling: { enabled: true } }],
      [{ platforms: ["web"] }, { ...baseCfg, defaults: { virtualClock: true } }],
      [{ platforms: ["web"], retries: 1 }, baseCfg],
      [{ platforms: ["web"] }, { ...baseCfg, defaults: { retries: 1 } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { beforeAll: async () => {} } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { afterAll: async () => {} } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { beforeEach: async () => {} } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { afterEach: async () => {} } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { beforeWorker: async () => {} } }],
      [{ platforms: ["web"] }, { ...baseCfg, hooks: { afterWorker: async () => {} } }],
    ];
    for (const [opts, config] of cases) {
      expect(isFtlcBatchConfigEligible(opts, config, ["web"])).toBe(false);
    }
    expect(isFtlcBatchConfigEligible({ platforms: [] }, baseCfg, [])).toBe(false);
    expect(isFtlcBatchConfigEligible({ platforms: ["web"] }, baseCfg, ["web", "android"])).toBe(
      false,
    );
  });

  test("pure plan helper boundaries are exact", () => {
    expect(resolveBaseWebUrl({})).toBe("about:blank");
    expect(resolveBaseWebUrl({ apps: { web: { url: "https://app.test/base" } } })).toBe(
      "https://app.test/base",
    );
    expect(
      resolveBaseWebUrl({
        apps: {
          web: {
            url: ({ workerIndex, parallelIndex }) =>
              `https://app.test/${workerIndex}/${parallelIndex}`,
          },
        },
      }),
    ).toBe("https://app.test/0/0");

    expect(resolveFlowUrl("https://app.test/base/", undefined)).toBe("https://app.test/base/");
    expect(resolveFlowUrl("https://app.test/base/", "child")).toBe("https://app.test/base/child");
    expect(resolveFlowUrl("about:blank", "https://other.test/x")).toBe("https://other.test/x");
    expect(resolveFlowUrl("about:blank", "/relative")).toBe("/relative");

    expect(classifyBatchError("Element is not visible")).toBe("element-not-visible");
    expect(classifyBatchError("Element still visible")).toBe("element-not-visible");
    expect(classifyBatchError("Element not found")).toBe("element-not-found");
    expect(classifyBatchError("operation timeout")).toBe("timeout");
    expect(classifyBatchError("page never ready")).toBe("timeout");
    expect(classifyBatchError("unknown failure")).toBe("driver-error");

    expect(buildStepPlaceholders(0, false)).toEqual([]);
    expect(buildStepPlaceholders(-1, false)).toEqual([]);
    expect(buildStepPlaceholders(3, true)).toEqual([
      { command: "batch-op", status: "passed", durationMs: 0 },
      { command: "batch-op", status: "passed", durationMs: 0 },
      { command: "batch-op", status: "passed", durationMs: 0 },
    ]);
    expect(buildStepPlaceholders(3, false)).toEqual([
      { command: "batch-op", status: "passed", durationMs: 0 },
      { command: "batch-op", status: "passed", durationMs: 0 },
      { command: "batch", status: "failed", durationMs: 0 },
    ]);
  });

  test("queued runs are never FTLC eligible", () => {
    const previous = process.env["SPANA_QUEUE_URL"];
    process.env["SPANA_QUEUE_URL"] = "https://queue.test";
    try {
      expect(
        isFtlcBatchConfigEligible(
          { platforms: ["web"] },
          {
            platforms: ["web"],
            execution: { web: { engine: "cdp", headless: true } },
          },
          ["web"],
        ),
      ).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env["SPANA_QUEUE_URL"];
      } else {
        process.env["SPANA_QUEUE_URL"] = previous;
      }
    }
  });

  test("executes flow.batch and flowMatrix.batch with parity between FTLC and JS runner plus --result-cache", async () => {
    const bin = findFtlcBinary();
    if (!bin) return;
    const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-cli-"));
    const cacheDir = join(dir, ".result-cache");
    const outDir = join(dir, "out");
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        return new Response(
          `<!doctype html><html><body>
            <div data-testid="path">${path}</div>
            <button data-testid="inc" onclick="const n=document.querySelector('[data-testid=count]');n.textContent=String(Number(n.textContent)+1)">+</button>
            <div data-testid="count">0</div>
          </body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    try {
      const flowFile = join(dir, "suite.flow.ts");
      writeFileSync(
        flowFile,
        `import { flow } from ${JSON.stringify(flowApiPath)};
import { flowMatrix } from ${JSON.stringify(matrixApiPath)};
export default [
  flow.batch("home-inc", { url: "/" }, (b) =>
    b.expectText({ testID: "path" }, "/", { exact: true })
     .tap({ testID: "inc" })
     .expectText({ testID: "count" }, "1", { exact: true })
  ),
  ...flowMatrix.batch(
    "Paths",
    { axes: { route: ["/a", "/b"] as const }, config: (c) => ({ url: c.route }) },
    ({ case: c }, b) => b.expectText({ testID: "path" }, c.route, { exact: true })
  ),
];
`,
        "utf8",
      );
      const cfgPath = join(dir, "spana.config.mjs");
      writeFileSync(
        cfgPath,
        `export default ${JSON.stringify({
          apps: { web: { url: baseUrl } },
          flowDir: dir,
          platforms: ["web"],
          defaults: { workers: 2, waitTimeout: 2_000 },
          artifacts: { outputDir: outDir, screenshot: false },
          execution: {
            web: { engine: "cdp", headless: true, contextIsolation: "fresh" },
            resultCache: { enabled: true, dir: cacheDir },
          },
        })};`,
        "utf8",
      );

      const ftlcRun = await runTestCommandWithResult({
        platforms: ["web"],
        configPath: cfgPath,
        cwd: dir,
        reporter: "json",
        ftlc: true,
        quiet: true,
      });
      expect(ftlcRun.success).toBe(true);
      expect(ftlcRun.passed).toBe(3);
      expect(ftlcRun.failed).toBe(0);

      // Second run with FTLC result-cache hits all 3 flows cleanly.
      const cachedRun = await runTestCommandWithResult({
        platforms: ["web"],
        configPath: cfgPath,
        cwd: dir,
        reporter: "json",
        ftlc: true,
        quiet: true,
      });
      expect(cachedRun.success).toBe(true);
      expect(cachedRun.passed).toBe(3);
      expect(cachedRun.failed).toBe(0);

      // JS fallback with --no-ftlc and --no-result-cache achieves identical parity.
      const jsRun = await runTestCommandWithResult({
        platforms: ["web"],
        configPath: cfgPath,
        cwd: dir,
        reporter: "json",
        ftlc: false,
        resultCache: false,
        quiet: true,
      });
      expect(jsRun.success).toBe(true);
      expect(jsRun.passed).toBe(3);
      expect(jsRun.failed).toBe(0);

      // Failing flow reports failure accurately and honors --bail 1.
      const failFile = join(dir, "fail.flow.ts");
      writeFileSync(
        failFile,
        `import { flow } from ${JSON.stringify(flowApiPath)};
export default [
  flow.batch("must-fail", { url: "/" }, (b) =>
    b.expectText({ testID: "path" }, "/wrong", { exact: true, timeoutMs: 120 })
  ),
  flow.batch("skipped-by-bail", { url: "/" }, (b) =>
    b.expectText({ testID: "path" }, "/", { exact: true })
  ),
];
`,
        "utf8",
      );
      const failRun = await runTestCommandWithResult({
        platforms: ["web"],
        configPath: cfgPath,
        flowPath: failFile,
        cwd: dir,
        reporter: "json",
        ftlc: true,
        resultCache: false,
        workers: 1,
        bail: 1,
        quiet: true,
      });
      expect(failRun.success).toBe(false);
      expect(failRun.failed).toBe(1);
      expect(failRun.passed).toBe(0);
      expect(failRun.results[0]?.error?.message).toContain("/wrong");
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runFtlcBatchFlows contracts", () => {
  function fakeBinary(dir: string, payload: string): { bin: string; capture: string } {
    const bin = join(dir, "spana-ftlc");
    const capture = join(dir, "captured-plan.json");
    writeFileSync(bin, `#!/bin/sh\ncat > ${capture}\ncat <<'JSON'\n${payload}\nJSON\n`, "utf8");
    chmodSync(bin, 0o755);
    return { bin, capture };
  }

  function batchFlows() {
    return [
      flow.batch("relative", { url: "/relative" }, (b) => b.expectVisible({ testID: "relative" })),
      flow.batch("absolute", { url: "https://example.test/absolute" }, (b) =>
        b.expectVisible({ testID: "absolute" }),
      ),
    ];
  }

  test("builds the exact native plan and maps outcome results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-contract-"));
    try {
      const { bin, capture } = fakeBinary(
        dir,
        JSON.stringify({
          ok: false,
          wallMs: 12.4,
          results: [
            { id: 0, ok: true, durationMs: 3.2, steps: 1, error: "" },
            { id: 1, ok: false, durationMs: 4.8, steps: 1, error: "Expected exact text" },
          ],
        }),
      );
      const outcome = await runFtlcBatchFlows({
        opts: { platforms: ["web"], workers: 3, bail: 2 },
        config: {
          apps: { web: { url: "https://base.test/root/" } },
          execution: {
            ftlc: { enabled: true, binaryPath: bin, browsers: 2 },
            web: {
              engine: "cdp",
              cdpUrl: "ws://cdp.test/devtools/browser/1",
              contextIsolation: "hot-cache",
              hydratedResetScript: "reset()",
              navigationTimeout: 1234,
              readyExpression: "window.ready === true",
            },
          },
          defaults: { workers: 2, waitTimeout: 1111 },
        },
        configDir: dir,
        flows: batchFlows(),
      });

      expect(outcome).toMatchObject({
        kind: "ran",
        passed: 1,
        failed: 1,
        totalDurationMs: 12,
        bailedOut: false,
      });
      if (outcome?.kind !== "ran") throw new Error("expected native batch to run");
      expect(outcome.results).toMatchObject([
        {
          name: "relative",
          platform: "web",
          status: "passed",
          durationMs: 3.2,
          steps: [{ command: "batch-op", status: "passed", durationMs: 0 }],
        },
        {
          name: "absolute",
          platform: "web",
          status: "failed",
          durationMs: 4.8,
          steps: [{ command: "batch", status: "failed", durationMs: 0 }],
          error: { message: "Expected exact text", category: "text-mismatch" },
        },
      ]);

      const plan = uncheckedCast<{
        cdpUrls: string[];
        browsers: number;
        workers: number;
        bail: number;
        contextIsolation: string;
        hydratedResetScript: string;
        readyExpression: string;
        readyTimeoutMs: number;
        flows: Array<{ id: number; url?: string; stepCount: number; evalExpr: string }>;
      }>(JSON.parse(readFileSync(capture, "utf8")));
      expect(plan).toMatchObject({
        cdpUrls: ["ws://cdp.test/devtools/browser/1"],
        browsers: 2,
        workers: 3,
        bail: 2,
        contextIsolation: "hot-cache",
        hydratedResetScript: "reset()",
        readyExpression: "window.ready === true",
        readyTimeoutMs: 1234,
      });
      expect(plan.flows).toHaveLength(2);
      expect(plan.flows[0]).toMatchObject({
        id: 0,
        url: "https://base.test/relative",
        stepCount: 1,
      });
      expect(plan.flows[1]).toMatchObject({
        id: 1,
        url: "https://example.test/absolute",
        stepCount: 1,
      });
      expect(plan.flows[0]?.evalExpr).toContain("runBatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports missing outcomes according to bail and invalid payloads as unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-bail-"));
    try {
      const { bin } = fakeBinary(
        dir,
        JSON.stringify({
          ok: false,
          firstError: "worker exploded",
          results: [{ id: 0, ok: false, durationMs: 5, steps: 1, error: "element not found" }],
        }),
      );
      const outcome = await runFtlcBatchFlows({
        opts: { platforms: ["web"], workers: 1, bail: 1 },
        config: {
          apps: { web: { url: "https://base.test/" } },
          execution: {
            ftlc: { enabled: true, binaryPath: bin },
            web: { engine: "cdp", cdpUrl: "ws://cdp.test" },
          },
        },
        configDir: dir,
        flows: batchFlows(),
      });
      expect(outcome).toMatchObject({ kind: "ran", passed: 0, failed: 1, bailedOut: true });
      if (outcome?.kind !== "ran") throw new Error("expected native batch to run");
      expect(outcome.results).toHaveLength(1);
      expect(outcome.results[0]).toMatchObject({
        status: "failed",
        error: { message: "element not found", category: "element-not-found" },
      });

      const invalidDir = join(dir, "invalid");
      const invalid = fakeBinary(dir, "not json");
      const invalidOutcome = await runFtlcBatchFlows({
        opts: { platforms: ["web"] },
        config: {
          execution: {
            ftlc: { enabled: true, binaryPath: invalid.bin },
            web: { engine: "cdp", cdpUrl: "ws://cdp.test" },
          },
        },
        configDir: invalidDir,
        flows: batchFlows(),
      });
      expect(invalidOutcome).toEqual({
        kind: "unavailable",
        required: true,
        message: "FTLC runner exited without a valid result payload.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
