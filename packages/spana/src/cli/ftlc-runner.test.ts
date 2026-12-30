import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { flow } from "../api/flow.js";
import { findFtlcBinary } from "../core/ftlc-accel.js";
import { areFlowsFtlcEligible, isFtlcBatchConfigEligible } from "./ftlc-runner.js";
import { runTestCommandWithResult } from "./test-command.js";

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
