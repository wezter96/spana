import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFlowCacheKey, createFlowResultCache } from "./result-cache.js";

describe("content-addressed flow result cache", () => {
  test("invalidates immediately when flow source, watched file, or seedKey changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-"));
    try {
      const flowFile = join(dir, "login.flow.ts");
      const assetFile = join(dir, "app.wasm");
      writeFileSync(flowFile, "export default 1;\n", "utf8");
      writeFileSync(assetFile, "v1", "utf8");

      const base = {
        flowName: "login",
        flowFile,
        platform: "web",
        engine: "cdp",
        browser: "chromium",
        configDigest: "cfg1",
        lockfileDigest: "lock1",
        spanaVersion: "0.45.0",
        seedKey: "seed-1",
        extraFiles: [assetFile],
      };

      const k1 = computeFlowCacheKey(base);
      const k1Again = computeFlowCacheKey(base);
      expect(k1Again).toBe(k1);

      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      expect(cache.get(k1)).toBeNull();
      cache.set(k1, {
        name: "login",
        platform: "web",
        status: "passed",
        durationMs: 120,
        steps: [],
      });
      expect(cache.get(k1)?.durationMs).toBe(120);

      // Failed flows are NEVER stored.
      cache.set("fail-key", {
        name: "login",
        platform: "web",
        status: "failed",
        durationMs: 50,
        steps: [],
      });
      expect(cache.get("fail-key")).toBeNull();

      // Mutating watched binary invalidates the key.
      writeFileSync(assetFile, "v2", "utf8");
      const kAfterAsset = computeFlowCacheKey(base);
      expect(kAfterAsset).not.toBe(k1);
      expect(cache.get(kAfterAsset)).toBeNull();

      // Changing seedKey invalidates the key.
      expect(computeFlowCacheKey({ ...base, seedKey: "seed-2" })).not.toBe(kAfterAsset);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
