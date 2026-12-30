import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeFlowCacheKey, createFlowResultCache } from "./result-cache.js";
import { isRecord } from "./type-guards.js";

function readJsonRecord(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) throw new Error("Expected a JSON object");
  return parsed;
}

describe("content-addressed flow result cache", () => {
  const passing = {
    name: "login",
    platform: "web" as const,
    status: "passed" as const,
    durationMs: 120,
    steps: [],
  };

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

  test("rejects cache keys that could escape the cache directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-"));
    const outside = resolve(dir, "../evil.json");
    rmSync(outside, { force: true });
    try {
      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      cache.set("../evil", passing);
      expect(existsSync(outside)).toBe(false);
      expect(cache.get("../evil")).toBeNull();
    } finally {
      rmSync(outside, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects corrupt entries with future timestamps or invalid result metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-"));
    try {
      const key = "a".repeat(64);
      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      cache.set(key, passing);
      const path = join(cache.dir, key.slice(0, 2), `${key}.json`);
      const valid = readJsonRecord(path);

      writeFileSync(
        path,
        JSON.stringify({ ...valid, storedAtMs: Number.MAX_SAFE_INTEGER }),
        "utf8",
      );
      expect(cache.get(key)).toBeNull();

      writeFileSync(path, JSON.stringify({ ...valid, durationMs: -1 }), "utf8");
      expect(cache.get(key)).toBeNull();

      writeFileSync(path, JSON.stringify({ ...valid, stepsCount: 1.5 }), "utf8");
      expect(cache.get(key)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("non-finite maximum ages fall back instead of making entries immortal", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-"));
    try {
      const key = "b".repeat(64);
      const cache = createFlowResultCache({ dir: join(dir, "cache"), maxAgeMs: Number.NaN });
      cache.set(key, passing);
      const path = join(cache.dir, key.slice(0, 2), `${key}.json`);
      const valid = readJsonRecord(path);
      writeFileSync(
        path,
        JSON.stringify({ ...valid, storedAtMs: Date.now() - 8 * 24 * 60 * 60 * 1000 }),
        "utf8",
      );
      expect(cache.get(key)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
