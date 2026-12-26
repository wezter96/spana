import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkResultCacheWithFtlc, findFtlcBinary } from "./ftlc-accel.js";
import { computeFlowCacheKey, createFlowResultCache } from "./result-cache.js";

describe("ftlc-accel optional native helper", () => {
  test("returns null cleanly when binary is absent", () => {
    const out = checkResultCacheWithFtlc(
      {
        cacheDir: "/nonexistent",
        configDigest: "c",
        lockfileDigest: "l",
        spanaVersion: "0.45.0",
        flows: [],
      },
      "/nonexistent/spana-ftlc",
    );
    expect(out).toBeNull();
  });

  test("cache-check matches Spana TypeScript computeFlowCacheKey 1:1 when spana-ftlc is built", () => {
    const bin = findFtlcBinary();
    if (!bin) return;
    const dir = mkdtempSync(join(tmpdir(), "spana-ftlc-parity-"));
    try {
      const flowFile = join(dir, "sample.flow.ts");
      const assetFile = join(dir, "app.wasm");
      writeFileSync(flowFile, "export default 1;\n", "utf8");
      writeFileSync(assetFile, "wasm-v1", "utf8");

      const cacheDir = join(dir, "cache");
      const cache = createFlowResultCache({ dir: cacheDir });
      const key = computeFlowCacheKey({
        flowName: "sample-flow",
        flowFile,
        platform: "web",
        engine: "blood-browser",
        browser: "chromium",
        project: "default",
        configDigest: "cfg-1",
        lockfileDigest: "lock-1",
        spanaVersion: "0.45.0",
        seedKey: "seed-1",
        extraFiles: [assetFile],
      });
      cache.set(key, {
        name: "sample-flow",
        platform: "web",
        status: "passed",
        durationMs: 4,
        steps: [],
      });

      const hit = checkResultCacheWithFtlc(
        {
          cacheDir,
          configDigest: "cfg-1",
          lockfileDigest: "lock-1",
          spanaVersion: "0.45.0",
          engine: "blood-browser",
          browser: "chromium",
          project: "default",
          seedKey: "seed-1",
          flows: [
            { name: "sample-flow", platform: "web", file: flowFile, watchFiles: [assetFile] },
          ],
        },
        bin,
      );
      expect(hit?.ok).toBe(true);
      expect(hit?.allHit).toBe(true);
      expect(hit?.hits).toBe(1);
      expect(hit?.misses).toBe(0);

      // Mutating watched file invalidates immediately.
      writeFileSync(assetFile, "wasm-v2", "utf8");
      const miss = checkResultCacheWithFtlc(
        {
          cacheDir,
          configDigest: "cfg-1",
          lockfileDigest: "lock-1",
          spanaVersion: "0.45.0",
          engine: "blood-browser",
          browser: "chromium",
          project: "default",
          seedKey: "seed-1",
          flows: [
            { name: "sample-flow", platform: "web", file: flowFile, watchFiles: [assetFile] },
          ],
        },
        bin,
      );
      expect(miss?.allHit).toBe(false);
      expect(miss?.misses).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
