import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeFlowCacheKey,
  createFlowCacheKeyMemo,
  createFlowResultCache,
  hashFileContent,
} from "./result-cache.js";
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

  test("does not conflate delimiter-bearing browser, project, seed, or digest fields", () => {
    const base = {
      flowName: "login",
      flowFile: "/definitely/missing/login.flow.ts",
      platform: "web",
      engine: "cdp",
      configDigest: "cfg",
      lockfileDigest: "lock",
      spanaVersion: "1.0.0",
      seedKey: "seed",
    };
    expect(computeFlowCacheKey({ ...base, browser: "a|b", project: "p" })).not.toBe(
      computeFlowCacheKey({ ...base, browser: "a", project: "b|p" }),
    );
    expect(computeFlowCacheKey({ ...base, seedKey: "a|b", configDigest: "c" })).not.toBe(
      computeFlowCacheKey({ ...base, seedKey: "a", configDigest: "b|c" }),
    );
    expect(computeFlowCacheKey({ ...base, flowName: "a\n" })).not.toBe(
      computeFlowCacheKey({ ...base, flowName: "a" }),
    );
  });

  test("pins the canonical key format for a fileless input exactly", () => {
    expect(
      computeFlowCacheKey({
        flowName: "login",
        flowFile: "",
        platform: "web",
        engine: "cdp",
        browser: "chromium",
        project: "desktop",
        seedKey: "seed",
        configDigest: "cfg",
        lockfileDigest: "lock",
        spanaVersion: "1.0.0",
      }),
    ).toBe("a91009ffeb594b66c14b5291a2d9aa2e4d09fbad63fdebb1ee198e93feb78421");
  });

  test("every key identity field changes the cache key", () => {
    const base = {
      flowName: "login",
      flowFile: "/definitely/missing/login.flow.ts",
      platform: "web",
      engine: "cdp",
      browser: "chromium",
      project: "desktop",
      seedKey: "seed",
      configDigest: "cfg",
      lockfileDigest: "lock",
      spanaVersion: "1.0.0",
      extraFiles: ["/definitely/missing/app.wasm"],
      impactFiles: ["/definitely/missing/impact.ts"],
    };
    const key = computeFlowCacheKey(base);
    for (const patch of [
      { flowName: "other" },
      { flowFile: "/definitely/missing/other.flow.ts" },
      { platform: "ios" },
      { engine: "playwright" },
      { browser: "webkit" },
      { project: "mobile" },
      { seedKey: "other-seed" },
      { configDigest: "other-cfg" },
      { lockfileDigest: "other-lock" },
      { spanaVersion: "1.0.1" },
      { extraFiles: ["/definitely/missing/other.wasm"] },
      { impactFiles: ["/definitely/missing/other-impact.ts"] },
    ]) {
      expect(computeFlowCacheKey({ ...base, ...patch })).not.toBe(key);
    }
    expect(computeFlowCacheKey({ ...base, flowFile: "" })).not.toBe(key);
  });

  test("an explicit memo is a consistent snapshot for one keying pass", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-memo-"));
    try {
      const dep = join(dir, "dep.ts");
      const flowFile = join(dir, "login.flow.ts");
      writeFileSync(dep, "export const value = 1;\n", "utf8");
      writeFileSync(flowFile, 'import { value } from "./dep";\nexport default value;\n', "utf8");
      const input = {
        flowName: "login",
        flowFile,
        platform: "web",
        configDigest: "cfg",
        lockfileDigest: "lock",
        spanaVersion: "1.0.0",
      };
      const memo = createFlowCacheKeyMemo();
      const initial = computeFlowCacheKey(input, memo);
      writeFileSync(dep, "export const value = 2;\n", "utf8");
      expect(computeFlowCacheKey(input, memo)).toBe(initial);
      expect(computeFlowCacheKey(input)).not.toBe(initial);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hashes missing files, directories, and exact file bytes distinctly", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-hash-"));
    try {
      const file = join(dir, "asset.bin");
      writeFileSync(file, "asset-v1", "utf8");
      expect(hashFileContent(join(dir, "missing"))).toBe("missing");
      expect(hashFileContent(dir)).toBe("unreadable");
      expect(hashFileContent(file)).toBe(createHash("sha256").update("asset-v1").digest("hex"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transitive imports and impact files participate in the key", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-imports-"));
    try {
      const dep = join(dir, "dep.ts");
      const flowFile = join(dir, "login.flow.ts");
      const impact = join(dir, "impact.ts");
      writeFileSync(dep, "export const value = 1;\n", "utf8");
      writeFileSync(flowFile, 'import { value } from "./dep";\nexport default value;\n', "utf8");
      writeFileSync(impact, "export const impact = 1;\n", "utf8");
      const base = {
        flowName: "login",
        flowFile,
        platform: "web",
        configDigest: "cfg",
        lockfileDigest: "lock",
        spanaVersion: "1.0.0",
      };
      const initial = computeFlowCacheKey(base);
      expect(computeFlowCacheKey({ ...base, impactFiles: [impact] })).not.toBe(initial);
      writeFileSync(dep, "export const value = 2;\n", "utf8");
      expect(computeFlowCacheKey(base)).not.toBe(initial);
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

  test.each([
    ["version", { version: 0 }],
    ["key type", { key: 1 }],
    ["flow name type", { flowName: null }],
    ["platform type", { platform: null }],
    ["timestamp type", { storedAtMs: "now" }],
    ["non-finite timestamp", { storedAtMs: Number.NaN }],
    ["negative timestamp", { storedAtMs: -1 }],
    ["duration type", { durationMs: "slow" }],
    ["non-finite duration", { durationMs: Number.POSITIVE_INFINITY }],
    ["negative duration", { durationMs: -1 }],
    ["steps type", { stepsCount: "one" }],
    ["fractional steps", { stepsCount: 1.5 }],
    ["negative steps", { stepsCount: -1 }],
  ])("rejects corrupt cache entry metadata: %s", (_name, patch) => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-corrupt-"));
    try {
      const key = "c".repeat(64);
      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      cache.set(key, passing);
      const path = join(cache.dir, key.slice(0, 2), `${key}.json`);
      writeFileSync(path, JSON.stringify({ ...readJsonRecord(path), ...patch }), "utf8");
      expect(cache.get(key)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects malformed keys exactly", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-keys-"));
    try {
      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      for (const key of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)]) {
        cache.set(key, passing);
        expect(cache.get(key)).toBeNull();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("honors a finite custom maximum age", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-age-"));
    try {
      const key = "d".repeat(64);
      const cache = createFlowResultCache({ dir: join(dir, "cache"), maxAgeMs: 10 });
      cache.set(key, passing);
      const path = join(cache.dir, key.slice(0, 2), `${key}.json`);
      const valid = readJsonRecord(path);
      writeFileSync(path, JSON.stringify({ ...valid, storedAtMs: Date.now() - 5 }), "utf8");
      expect(cache.get(key)).not.toBeNull();
      writeFileSync(path, JSON.stringify({ ...valid, storedAtMs: Date.now() - 11 }), "utf8");
      expect(cache.get(key)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes maximum-age configuration exactly", () => {
    const fallback = 7 * 24 * 60 * 60 * 1000;
    expect(createFlowResultCache().dir).toBe(resolve(process.cwd(), ".spana/result-cache"));
    expect(createFlowResultCache().maxAgeMs).toBe(fallback);
    expect(createFlowResultCache({ maxAgeMs: Number.NaN }).maxAgeMs).toBe(fallback);
    expect(createFlowResultCache({ maxAgeMs: Number.POSITIVE_INFINITY }).maxAgeMs).toBe(fallback);
    expect(createFlowResultCache({ maxAgeMs: -1 }).maxAgeMs).toBe(fallback);
    expect(createFlowResultCache({ maxAgeMs: 0 }).maxAgeMs).toBe(0);
    expect(createFlowResultCache({ maxAgeMs: 10 }).maxAgeMs).toBe(10);
  });

  test("stores exact result metadata including zero durations and step counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-rcache-metadata-"));
    try {
      const key = "e".repeat(64);
      const cache = createFlowResultCache({ dir: join(dir, "cache") });
      cache.set(key, {
        ...passing,
        durationMs: 0,
        steps: [
          { command: "one", status: "passed", durationMs: 0 },
          { command: "two", status: "passed", durationMs: 0 },
        ],
      });
      const path = join(cache.dir, key.slice(0, 2), `${key}.json`);
      expect(readJsonRecord(path)).toMatchObject({
        version: 1,
        key,
        flowName: "login",
        platform: "web",
        durationMs: 0,
        stepsCount: 2,
      });
      expect(cache.get(key)).toMatchObject({ durationMs: 0, stepsCount: 2 });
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
