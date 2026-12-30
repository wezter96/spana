import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flow } from "../api/flow.js";
import { flowMatrix } from "../api/matrix.js";
import { checkResultCacheWithFtlc, findFtlcBinary, runCdpBatchWithFtlc } from "./ftlc-accel.js";
import { resolveCdpBrowserLaunchSpec } from "../drivers/cdp-browser-launch.js";
import { buildInjectedCallScript, SPANA_INJECTED_RUNTIME_SCRIPT } from "../channels/dom-channel.js";
import { computeFlowCacheKey, createFlowResultCache } from "./result-cache.js";

describe("ftlc-accel optional native helper", () => {
  test("returns null cleanly when binary is absent", () => {
    const out = checkResultCacheWithFtlc(
      {
        cacheDir: "/nonexistent",
        configDigest: "c",
        lockfileDigest: "l",
        spanaVersion: "0.46.0",
        flows: [],
      },
      "/nonexistent/spana-ftlc",
    );
    expect(out).toBeNull();
  });

  test("flow.batch and flowMatrix.batch attach static compiledPlan metadata", () => {
    const single = flow.batch("smoke", { url: "/home", defaults: { waitTimeout: 3_000 } }, (b) =>
      b.expectVisible({ testID: "hero" }).tap({ testID: "cta" }),
    );
    expect(single.compiledPlan?.url).toBe("/home");
    expect(single.compiledPlan?.timeoutMs).toBe(3_000);
    expect(single.compiledPlan?.ops).toHaveLength(2);

    const matrix = flowMatrix.batch(
      "Roles",
      {
        axes: { role: ["admin", "viewer"] as const },
        config: (c) => ({ url: `/${c.role}` }),
      },
      ({ case: c }, b) => b.expectText({ testID: "role" }, c.role, { exact: true }),
    );
    expect(matrix).toHaveLength(2);
    expect(matrix[0]?.compiledPlan?.url).toBe("/admin");
    expect(matrix[1]?.compiledPlan?.url).toBe("/viewer");
    expect(matrix[0]?.compiledPlan?.ops).toHaveLength(1);
    expect(matrix[1]?.compiledPlan?.ops).toHaveLength(1);
  });

  test("cache-check matches computeFlowCacheKey 1:1 with partial hits and keys over stdin", () => {
    const bin = findFtlcBinary();
    if (!bin) return;
    const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-parity-"));
    try {
      const flowA = join(dir, "a.flow.ts");
      const flowB = join(dir, "b.flow.ts");
      const assetFile = join(dir, "app.wasm");
      writeFileSync(flowA, "export default 1;\n", "utf8");
      writeFileSync(flowB, "export default 2;\n", "utf8");
      writeFileSync(assetFile, "wasm-v1", "utf8");

      const cacheDir = join(dir, "cache");
      const cache = createFlowResultCache({ dir: cacheDir });
      const keyA = computeFlowCacheKey({
        flowName: "flow-a",
        flowFile: flowA,
        platform: "web",
        engine: "blood-browser",
        browser: "chromium",
        project: "default",
        configDigest: "cfg-1",
        lockfileDigest: "lock-1",
        spanaVersion: "0.46.0",
        seedKey: "seed-1",
        extraFiles: [assetFile],
      });
      const keyB = computeFlowCacheKey({
        flowName: "flow-b",
        flowFile: flowB,
        platform: "web",
        engine: "blood-browser",
        browser: "chromium",
        project: "default",
        configDigest: "cfg-1",
        lockfileDigest: "lock-1",
        spanaVersion: "0.46.0",
        seedKey: "seed-1",
        extraFiles: [assetFile],
      });
      cache.set(keyA, {
        name: "flow-a",
        platform: "web",
        status: "passed",
        durationMs: 4,
        steps: [],
      });

      const partial = checkResultCacheWithFtlc(
        {
          cacheDir,
          configDigest: "cfg-1",
          lockfileDigest: "lock-1",
          spanaVersion: "0.46.0",
          engine: "blood-browser",
          browser: "chromium",
          project: "default",
          seedKey: "seed-1",
          includeKeys: true,
          sharedWatchFiles: [assetFile],
          flows: [
            { name: "flow-a", platform: "web", file: flowA },
            { name: "flow-b", platform: "web", file: flowB },
          ],
        },
        bin,
      );
      expect(partial?.ok).toBe(true);
      expect(partial?.allHit).toBe(false);
      expect(partial?.hits).toBe(1);
      expect(partial?.misses).toBe(1);
      expect(partial?.hitIndices).toEqual([0]);
      expect(partial?.missIndices).toEqual([1]);
      expect(partial?.keys).toEqual([keyA, keyB]);

      // Mutating watched file invalidates immediately.
      writeFileSync(assetFile, "wasm-v2", "utf8");
      const miss = checkResultCacheWithFtlc(
        {
          cacheDir,
          configDigest: "cfg-1",
          lockfileDigest: "lock-1",
          spanaVersion: "0.46.0",
          engine: "blood-browser",
          browser: "chromium",
          project: "default",
          seedKey: "seed-1",
          sharedWatchFiles: [assetFile],
          flows: [{ name: "flow-a", platform: "web", file: flowA }],
        },
        bin,
      );
      expect(miss?.allHit).toBe(false);
      expect(miss?.misses).toBe(1);
      expect(miss?.missIndices).toEqual([0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runCdpBatchWithFtlc runs hydrated, hot-cache, fresh, and bail over stdin", async () => {
    const bin = findFtlcBinary();
    if (!bin) return;
    const spec = await resolveCdpBrowserLaunchSpec({ headless: true });
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html><html><body>
            <button data-testid="btn" onclick="document.querySelector('[data-testid=out]').textContent='clicked'">Go</button>
            <div data-testid="out">ready</div>
          </body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const url = `http://127.0.0.1:${server.port}/`;
    try {
      const okExpr = buildInjectedCallScript(
        "runBatch",
        [
          { op: "expectText", selector: { testID: "out" }, text: "ready", exact: true },
          { op: "tap", selector: { testID: "btn" } },
          { op: "expectText", selector: { testID: "out" }, text: "clicked", exact: true },
        ],
        3_000,
      );
      for (const contextIsolation of ["hydrated", "hot-cache", "fresh"] as const) {
        const res = await runCdpBatchWithFtlc(
          {
            url,
            browserBin: spec.executablePath,
            browserArgs: spec.args,
            browsers: 1,
            workers: 2,
            contextIsolation,
            ...(contextIsolation === "hydrated"
              ? {
                  hydratedResetScript:
                    "document.querySelector('[data-testid=out]').textContent='ready'",
                }
              : {}),
            runtimeScript: SPANA_INJECTED_RUNTIME_SCRIPT,
            flows: [
              { id: 0, evalExpr: okExpr, stepCount: 3 },
              { id: 1, evalExpr: okExpr, stepCount: 3 },
            ],
          },
          bin,
        );
        expect(res?.ok).toBe(true);
        expect(res?.passed).toBe(2);
        expect(res?.failed).toBe(0);
        expect(res?.results).toHaveLength(2);
        expect(res?.results?.every((r) => r.ok && r.steps === 3)).toBe(true);
      }

      const failExpr = buildInjectedCallScript(
        "runBatch",
        [{ op: "expectText", selector: { testID: "out" }, text: "nope", exact: true }],
        120,
      );
      const bailed = await runCdpBatchWithFtlc(
        {
          url,
          browserBin: spec.executablePath,
          browserArgs: spec.args,
          browsers: 1,
          workers: 1,
          bail: 1,
          contextIsolation: "hydrated",
          runtimeScript: SPANA_INJECTED_RUNTIME_SCRIPT,
          flows: [
            { id: 0, evalExpr: failExpr, stepCount: 1 },
            { id: 1, evalExpr: okExpr, stepCount: 3 },
          ],
        },
        bin,
      );
      expect(bailed?.ok).toBe(false);
      expect(bailed?.failed).toBe(1);
      expect(bailed?.passed).toBe(0);
      expect(bailed?.results).toHaveLength(1);
      expect(bailed?.results?.[0]?.error).toContain("nope");
    } finally {
      await server.stop(true);
    }
  });
});
