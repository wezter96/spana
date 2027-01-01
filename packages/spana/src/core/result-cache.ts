import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FlowResult } from "../report/types.js";
import { isRecord } from "./type-guards.js";
import { collectTransitiveImports } from "./filters.js";

export interface ResultCacheConfig {
  /** Enable fail-closed content-addressed flow result caching (default: false). */
  enabled?: boolean;
  /** Directory storing cached passing flow verdicts (default: `".spana/result-cache"`). */
  dir?: string;
  /** Maximum cache entry age in ms (default: 7 days). */
  maxAgeMs?: number;
  /** Optional explicit seed/data version string folded into every key. */
  seedKey?: string;
  /** Extra files (e.g. built bundle/wasm/app binary) whose bytes invalidate cached flows. */
  watchFiles?: string[];
}

export interface FlowCacheKeyInput {
  flowName: string;
  flowFile: string;
  platform: string;
  engine?: string | undefined;
  browser?: string | undefined;
  project?: string;
  configDigest: string;
  lockfileDigest: string;
  spanaVersion: string;
  seedKey?: string | undefined;
  extraFiles?: readonly string[] | undefined;
  impactFiles?: readonly string[];
}

export interface CachedFlowEntry {
  version: 1;
  key: string;
  flowName: string;
  platform: string;
  storedAtMs: number;
  durationMs: number;
  stepsCount: number;
}

export interface FlowResultCache {
  readonly dir: string;
  readonly maxAgeMs: number;
  get(key: string): CachedFlowEntry | null;
  set(key: string, result: FlowResult): void;
}

const DEFAULT_CACHE_DIR = ".spana/result-cache";
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function hashFileSafe(filePath: string, memo: Map<string, string>): string {
  const abs = resolve(filePath);
  const hit = memo.get(abs);
  if (hit !== undefined) return hit;
  let digest = "missing";
  try {
    if (existsSync(abs)) {
      digest = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  } catch {
    digest = "unreadable";
  }
  memo.set(abs, digest);
  return digest;
}

export function hashFileContent(filePath: string): string {
  return hashFileSafe(filePath, new Map());
}

export interface FlowCacheKeyMemo {
  files: Map<string, string>;
  importSpecs: Map<string, string[]>;
  resolvedImports: Map<string, string[]>;
  fileSetDigests: Map<string, string>;
}

export function createFlowCacheKeyMemo(): FlowCacheKeyMemo {
  return {
    files: new Map(),
    importSpecs: new Map(),
    resolvedImports: new Map(),
    fileSetDigests: new Map(),
  };
}

/**
 * Compute a deterministic SHA-256 content-addressed cache key for one flow.
 * Any change to the flow, its transitive imports, covered impact-map sources, watched binaries,
 * config, lockfile, platform, engine, browser, project, seed key, or Spana version produces a miss.
 */
export function computeFlowCacheKey(
  input: FlowCacheKeyInput,
  fileDigestMemo: Map<string, string> | FlowCacheKeyMemo = new Map(),
): string {
  const memo: FlowCacheKeyMemo =
    fileDigestMemo instanceof Map
      ? {
          files: fileDigestMemo,
          importSpecs: new Map(),
          resolvedImports: new Map(),
          fileSetDigests: new Map(),
        }
      : fileDigestMemo;

  const h = createHash("sha256");
  h.update(
    JSON.stringify([
      "v1",
      input.spanaVersion,
      input.platform,
      input.engine ?? "",
      input.browser ?? "",
      input.project ?? "",
      input.seedKey ?? "",
      input.configDigest,
      input.lockfileDigest,
      input.flowName,
    ]),
  );

  const absFlow = input.flowFile ? resolve(input.flowFile) : "";
  const extraResolved = (input.extraFiles ?? []).map((p) => resolve(p));
  const impactResolved = (input.impactFiles ?? []).map((p) => resolve(p));
  const bundleKey = `${absFlow}\0${impactResolved.join("\0")}\0${extraResolved.join("\0")}`;
  let bundleDigest = memo.fileSetDigests.get(bundleKey);
  if (bundleDigest === undefined) {
    let imports = absFlow ? memo.resolvedImports.get(absFlow) : undefined;
    if (!imports) {
      const flowDir = absFlow ? dirname(absFlow) : "";
      imports =
        absFlow && existsSync(absFlow)
          ? Array.from(collectTransitiveImports(absFlow, flowDir, 8, memo.importSpecs))
              .map((p) => resolve(flowDir, p))
              .toSorted()
          : [];
      if (absFlow) memo.resolvedImports.set(absFlow, imports);
    }
    const allFiles = new Set<string>([
      ...(absFlow ? [absFlow] : []),
      ...imports,
      ...impactResolved,
      ...extraResolved,
    ]);
    const bh = createHash("sha256");
    for (const file of Array.from(allFiles).toSorted()) {
      bh.update(`${file}=${hashFileSafe(file, memo.files)}\n`);
    }
    bundleDigest = bh.digest("hex");
    memo.fileSetDigests.set(bundleKey, bundleDigest);
  }
  h.update(bundleDigest);
  return h.digest("hex");
}

function isCachedFlowEntry(val: unknown): val is CachedFlowEntry {
  return (
    isRecord(val) &&
    val["version"] === 1 &&
    typeof val["key"] === "string" &&
    typeof val["flowName"] === "string" &&
    typeof val["platform"] === "string" &&
    typeof val["storedAtMs"] === "number" &&
    Number.isFinite(val["storedAtMs"]) &&
    val["storedAtMs"] >= 0 &&
    typeof val["durationMs"] === "number" &&
    Number.isFinite(val["durationMs"]) &&
    val["durationMs"] >= 0 &&
    typeof val["stepsCount"] === "number" &&
    Number.isSafeInteger(val["stepsCount"]) &&
    val["stepsCount"] >= 0
  );
}

/**
 * Create a fail-closed content-addressed flow result cache.
 * Only passing results are ever stored or replayed.
 */
export function createFlowResultCache(config: ResultCacheConfig = {}): FlowResultCache {
  const dir = resolve(config.dir ?? DEFAULT_CACHE_DIR);
  const configuredMaxAge = config.maxAgeMs;
  const maxAgeMs =
    configuredMaxAge !== undefined && Number.isFinite(configuredMaxAge) && configuredMaxAge >= 0
      ? configuredMaxAge
      : DEFAULT_MAX_AGE_MS;
  const validKey = (key: string) => /^[0-9a-f]{64}$/.test(key);

  const entryPath = (key: string) => join(dir, key.slice(0, 2), `${key}.json`);

  return {
    dir,
    maxAgeMs,
    get(key) {
      if (!validKey(key)) return null;
      const path = entryPath(key);
      if (!existsSync(path)) return null;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (!isCachedFlowEntry(parsed) || parsed.key !== key) return null;
        const now = Date.now();
        if (parsed.storedAtMs > now || now - parsed.storedAtMs > maxAgeMs) return null;
        return parsed;
      } catch {
        return null;
      }
    },
    set(key, result) {
      if (result.status !== "passed" || !validKey(key)) return;
      try {
        const target = entryPath(key);
        mkdirSync(join(dir, key.slice(0, 2)), { recursive: true });
        const payload: CachedFlowEntry = {
          version: 1,
          key,
          flowName: result.name,
          platform: result.platform,
          storedAtMs: Date.now(),
          durationMs: result.durationMs,
          stepsCount: result.steps?.length ?? 0,
        };
        writeFileSync(target, JSON.stringify(payload), "utf8");
      } catch {
        // cache writes are best-effort
      }
    },
  };
}
