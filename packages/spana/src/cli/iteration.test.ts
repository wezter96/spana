import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFinalizerScope } from "../core/finalizer-scope.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { FlowResult } from "../report/types.js";
import {
  buildLastRunState,
  createLastRunStatePath,
  extractDurationHints,
  getGitChangedFiles,
  readDurationHintsFile,
  readLastRunState,
  selectChangedFlowPaths,
  writeDurationHintsFile,
  writeLastRunState,
  type LastRunState,
} from "./iteration.js";
import { persistSingleProcessArtifacts, registerSignalCleanup } from "./test-command-run.js";

function flowResult(
  name: string,
  status: FlowResult["status"],
  durationMs: number,
  platform: FlowResult["platform"] = "web",
): FlowResult {
  return { name, platform, status, durationMs };
}

function lastRunState(overrides: Partial<LastRunState> = {}): LastRunState {
  return {
    schemaVersion: 1,
    flowDir: "/repo/flows",
    platforms: ["web"],
    failedFlowNames: [],
    failedSourcePaths: [],
    flows: [],
    ...overrides,
  };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("iteration duration hints", () => {
  test("persists per-flow durationMs and extracts max duration hints for longest-first scheduling", () => {
    const state = buildLastRunState({
      flowDir: "/repo/flows",
      platforms: ["web", "ios"],
      results: [
        { name: "fast-login", platform: "web", status: "passed", durationMs: 180 },
        { name: "slow-checkout", platform: "web", status: "passed", durationMs: 4200 },
        { name: "slow-checkout", platform: "ios", status: "failed", durationMs: 5100 },
      ],
      sourcePathsByFlowName: new Map([
        ["fast-login", "/repo/flows/login.flow.ts"],
        ["slow-checkout", "/repo/flows/checkout.flow.ts"],
      ]),
    });

    expect(state.flows.map((f) => f.durationMs)).toEqual([180, 4200, 5100]);
    expect(extractDurationHints(state)).toEqual({
      "fast-login": 180,
      "slow-checkout": 5100,
    });
    expect(extractDurationHints(null)).toEqual({});
  });

  test("records only failed statuses in last-failed state and deduplicates names/paths", () => {
    const state = buildLastRunState({
      flowDir: "/repo/flows",
      platforms: ["web", "ios"],
      results: [
        flowResult("passed", "passed", 10),
        flowResult("failed", "failed", 20),
        flowResult("skipped", "skipped", 30),
        flowResult("failed", "failed", 40, "ios"),
      ],
      sourcePathsByFlowName: new Map([
        ["passed", "/repo/flows/passed.flow.ts"],
        ["failed", "/repo/flows/failed.flow.ts"],
        ["skipped", "/repo/flows/skipped.flow.ts"],
      ]),
    });

    expect(state.failedFlowNames).toEqual(["failed"]);
    expect(state.failedSourcePaths).toEqual(["/repo/flows/failed.flow.ts"]);
    expect(state.flows.map((item) => item.passed)).toEqual([true, false, false, false]);
  });

  test("extractDurationHints ignores non-finite and non-positive corrupt durations", () => {
    const state = lastRunState({
      flows: [
        { name: "infinite", platform: "web", passed: true, durationMs: Number.POSITIVE_INFINITY },
        { name: "nan", platform: "web", passed: true, durationMs: Number.NaN },
        { name: "zero", platform: "web", passed: true, durationMs: 0 },
        { name: "negative", platform: "web", passed: true, durationMs: -1 },
        { name: "slow", platform: "web", passed: true, durationMs: 4 },
        { name: "slow", platform: "ios", passed: true, durationMs: 8 },
      ],
    });

    expect(extractDurationHints(state)).toEqual({ slow: 8 });
  });
});

describe("last-run state persistence", () => {
  test("round-trips exact state and creates missing parent directories", async () => {
    const root = tempDir("spana-last-run-");
    try {
      const filePath = join(root, "nested", ".spana", "last-run.json");
      const state = lastRunState({
        failedFlowNames: ["failed"],
        failedSourcePaths: ["/repo/flows/failed.flow.ts"],
        flows: [
          {
            name: "failed",
            platform: "web",
            passed: false,
            durationMs: 12,
            sourcePath: "/repo/flows/failed.flow.ts",
          },
        ],
      });

      await writeLastRunState(filePath, state);
      expect(await readLastRunState(filePath)).toEqual(state);
      expect(createLastRunStatePath(join(root, "output"))).toBe(
        join(root, "output", ".spana", "last-run.json"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns null for missing, malformed, and wrong-envelope state files", async () => {
    const root = tempDir("spana-last-run-corrupt-");
    try {
      expect(await readLastRunState(join(root, "missing.json"))).toBeNull();

      const malformed = join(root, "malformed.json");
      writeFileSync(malformed, "{bad json");
      expect(await readLastRunState(malformed)).toBeNull();

      const wrong = join(root, "wrong.json");
      writeFileSync(wrong, JSON.stringify({ schemaVersion: 999 }));
      expect(await readLastRunState(wrong)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("drops corrupt flow records while preserving valid envelope fields", async () => {
    const root = tempDir("spana-last-run-partial-");
    try {
      const filePath = join(root, "last-run.json");
      writeFileSync(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          flowDir: "/repo/flows",
          platforms: ["web", "ios"],
          failedFlowNames: ["valid"],
          failedSourcePaths: ["/repo/flows/valid.flow.ts"],
          flows: [
            null,
            { name: "missing-platform", passed: true },
            { name: "valid", platform: "web", passed: false },
            { name: "wrong-passed", platform: "web", passed: "yes" },
          ],
        }),
      );

      expect(await readLastRunState(filePath)).toEqual({
        schemaVersion: 1,
        flowDir: "/repo/flows",
        platforms: ["web", "ios"],
        failedFlowNames: ["valid"],
        failedSourcePaths: ["/repo/flows/valid.flow.ts"],
        flows: [{ name: "valid", platform: "web", passed: false }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("portable duration hints", () => {
  test("reads map, nested durations, and last-run flow-array formats with max rounding", async () => {
    const root = tempDir("spana-duration-formats-");
    try {
      const mapPath = join(root, "map.json");
      writeFileSync(mapPath, JSON.stringify({ good: 10.6, zero: 0, negative: -2, string: "bad" }));
      expect(await readDurationHintsFile(mapPath)).toEqual({ good: 11 });

      const nestedPath = join(root, "nested.json");
      writeFileSync(nestedPath, JSON.stringify({ durations: { alpha: 2.2, beta: 0 } }));
      expect(await readDurationHintsFile(nestedPath)).toEqual({ alpha: 2 });

      const flowsPath = join(root, "flows.json");
      writeFileSync(
        flowsPath,
        JSON.stringify({
          durations: { ignored: 99 },
          flows: [
            { name: "alpha", durationMs: 3.6 },
            { name: "alpha", durationMs: 2 },
            { name: "zero", durationMs: 0 },
            { name: "bad", durationMs: Number.NaN },
            "corrupt",
          ],
        }),
      );
      expect(await readDurationHintsFile(flowsPath)).toEqual({ alpha: 4 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("merges every JSON file in a directory deterministically and ignores corrupt files", async () => {
    const root = tempDir("spana-duration-dir-");
    try {
      mkdirSync(join(root, "timings"));
      writeFileSync(join(root, "timings", "b.json"), JSON.stringify({ shared: 30, beta: 2 }));
      writeFileSync(join(root, "timings", "a.json"), JSON.stringify({ shared: 10, alpha: 1 }));
      writeFileSync(join(root, "timings", "bad.json"), "{bad json");
      writeFileSync(join(root, "timings", "ignored.txt"), JSON.stringify({ ignored: 99 }));

      expect(await readDurationHintsFile(join(root, "timings"))).toEqual({
        alpha: 1,
        beta: 2,
        shared: 30,
      });
      expect(await readDurationHintsFile(join(root, "missing"))).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writes sorted hints, preserves untouched entries, and maxes duplicate current flows", async () => {
    const root = tempDir("spana-duration-write-");
    try {
      const filePath = join(root, "nested", "timings.json");
      mkdirSync(join(root, "nested"), { recursive: true });
      writeFileSync(filePath, JSON.stringify({ keep: 7, victim: 50 }));

      const written = await writeDurationHintsFile(filePath, [
        flowResult("victim", "passed", 10),
        flowResult("victim", "passed", 20, "ios"),
        flowResult("zulu", "passed", 3.4),
        flowResult("infinite", "passed", Number.POSITIVE_INFINITY),
        flowResult("zero", "passed", 0),
      ]);

      expect(written).toEqual({ keep: 7, victim: 20, zulu: 3 });
      expect(Object.keys(written)).toEqual(["keep", "victim", "zulu"]);
      expect(readFileSync(filePath, "utf8")).toBe(`${JSON.stringify(written, null, 2)}
`);
      expect(await readDurationHintsFile(filePath)).toEqual(written);

      const createdPath = join(root, "created", "timings.json");
      await writeDurationHintsFile(createdPath, [flowResult("created", "passed", 2)]);
      expect(await readDurationHintsFile(createdPath)).toEqual({ created: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("selectChangedFlowPaths", () => {
  const flowPaths = [resolve("/repo/flows/a.flow.ts"), resolve("/repo/flows/b.feature")];
  const stepPaths = [resolve("/repo/flows/steps/steps.ts"), resolve("/repo/flows/steps/other.ts")];

  test("config changes select every flow before any narrower targeting", () => {
    const configPath = resolve("/repo/spana.config.ts");
    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: [configPath, flowPaths[0] ?? ""],
        stepPaths,
        configPath,
      }),
    ).toEqual({
      mode: "all",
      reason: "Config changed — running all flows.",
      flowPaths,
    });
  });

  test("step changes target feature flows only", () => {
    expect(
      selectChangedFlowPaths({ flowPaths, changedFiles: [stepPaths[0] ?? ""], stepPaths }),
    ).toEqual({
      mode: "targeted",
      reason: "Step definitions changed — running 1 feature flow(s).",
      flowPaths: [flowPaths[1] ?? ""],
    });

    expect(
      selectChangedFlowPaths({
        flowPaths: [flowPaths[0] ?? ""],
        changedFiles: stepPaths,
        stepPaths,
      }),
    ).toEqual({ mode: "none", reason: "No changed flow files detected.", flowPaths: [] });
  });

  test("changed flow files select exact paths and unrelated changes select none", () => {
    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: [flowPaths[0] ?? ""],
        stepPaths,
      }),
    ).toEqual({
      mode: "targeted",
      reason: "Running 1 changed flow(s).",
      flowPaths: [flowPaths[0] ?? ""],
    });
    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: [resolve("/repo/src/unrelated.ts")],
        stepPaths,
      }),
    ).toEqual({ mode: "none", reason: "No changed flow files detected.", flowPaths: [] });
  });
});

describe("getGitChangedFiles", () => {
  let dir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-git-paths-"));
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "spana@test.local"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Spana Test"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(dir, "tracked.flow.ts"), "initial");
    execFileSync("git", ["add", "tracked.flow.ts"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
    appendFileSync(join(dir, "tracked.flow.ts"), "changed");
    writeFileSync(join(dir, " leading.flow.ts"), "");
    writeFileSync(join(dir, "trailing.flow.ts "), "");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("preserves leading and trailing whitespace in untracked filenames", () => {
    expect(getGitChangedFiles(dir)).toEqual([
      resolve(dir, "tracked.flow.ts"),
      resolve(dir, " leading.flow.ts"),
      resolve(dir, "trailing.flow.ts "),
    ]);
  });
});

describe("last-run state persistence", () => {
  test("deduplicates failed names and source paths without treating passes as failures", () => {
    const state = buildLastRunState({
      flowDir: "/repo/flows",
      platforms: ["web"],
      results: [
        { name: "fail", platform: "web", status: "failed", durationMs: 10 },
        { name: "fail", platform: "ios", status: "failed", durationMs: 20 },
        { name: "pass", platform: "web", status: "passed", durationMs: 30 },
      ],
      sourcePathsByFlowName: new Map([
        ["fail", "/repo/flows/fail.flow.ts"],
        ["pass", "/repo/flows/pass.flow.ts"],
      ]),
    });
    expect(state.failedFlowNames).toEqual(["fail"]);
    expect(state.failedSourcePaths).toEqual(["/repo/flows/fail.flow.ts"]);
    expect(state.flows).toEqual([
      {
        name: "fail",
        platform: "web",
        passed: false,
        durationMs: 10,
        sourcePath: "/repo/flows/fail.flow.ts",
      },
      {
        name: "fail",
        platform: "ios",
        passed: false,
        durationMs: 20,
        sourcePath: "/repo/flows/fail.flow.ts",
      },
      {
        name: "pass",
        platform: "web",
        passed: true,
        durationMs: 30,
        sourcePath: "/repo/flows/pass.flow.ts",
      },
    ]);
  });

  test("round-trips exact state and filters malformed flow records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-last-run-"));
    try {
      const filePath = createLastRunStatePath(join(dir, "out"));
      expect(filePath).toBe(join(dir, "out", ".spana", "last-run.json"));
      const state = buildLastRunState({
        flowDir: "/repo/flows",
        platforms: ["web", "ios"],
        results: [{ name: "fail", platform: "web", status: "failed", durationMs: 10 }],
        sourcePathsByFlowName: new Map([["fail", "/repo/flows/fail.flow.ts"]]),
      });
      await writeLastRunState(filePath, state);
      expect(await readLastRunState(filePath)).toEqual(state);

      const raw = uncheckedCast<{ flows: unknown[]; schemaVersion: number }>(
        JSON.parse(readFileSync(filePath, "utf8")),
      );
      raw.flows.push(
        { name: "missing-platform", passed: false },
        { platform: "web", passed: false },
        { name: "bad-passed", platform: "web", passed: "false" },
        "not-a-record",
        null,
      );
      writeFileSync(filePath, JSON.stringify(raw));
      expect(await readLastRunState(filePath)).toEqual(state);

      raw.schemaVersion = 2;
      writeFileSync(filePath, JSON.stringify(raw));
      expect(await readLastRunState(filePath)).toBeNull();
      writeFileSync(filePath, "not json");
      expect(await readLastRunState(filePath)).toBeNull();
      expect(await readLastRunState(join(dir, "missing.json"))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("duration extraction keeps the maximum positive duration per flow", () => {
    expect(
      extractDurationHints({
        schemaVersion: 1,
        flowDir: "/repo/flows",
        platforms: [],
        failedFlowNames: [],
        failedSourcePaths: [],
        flows: [
          { name: "zero", platform: "web", passed: true, durationMs: 0 },
          { name: "negative", platform: "web", passed: true, durationMs: -1 },
          { name: "missing", platform: "web", passed: true },
          { name: "slow", platform: "web", passed: true, durationMs: 10 },
          { name: "slow", platform: "ios", passed: true, durationMs: 30 },
          { name: "slow", platform: "android", passed: true, durationMs: 20 },
        ],
      }),
    ).toEqual({ slow: 30 });
  });
});

describe("portable duration hints", () => {
  test("writes integer-like flow names in lexicographic manifest order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-timings-order-"));
    try {
      const filePath = join(dir, "timings.json");
      await writeDurationHintsFile(filePath, [
        { name: "a", platform: "web", status: "passed", durationMs: 1 },
        { name: "2", platform: "web", status: "passed", durationMs: 2 },
        { name: "10", platform: "web", status: "passed", durationMs: 10 },
      ]);
      expect(readFileSync(filePath, "utf8")).toBe('{\n  "10": 10,\n  "2": 2,\n  "a": 1\n}\n');

      const alphaPath = join(dir, "alpha.json");
      await writeDurationHintsFile(alphaPath, [
        { name: "c", platform: "web", status: "passed", durationMs: 3 },
        { name: "b", platform: "web", status: "passed", durationMs: 2 },
        { name: "a", platform: "web", status: "passed", durationMs: 1 },
      ]);
      expect(readFileSync(alphaPath, "utf8")).toBe('{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps the maximum duration across platforms and normalizes existing hints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-timings-write-"));
    try {
      const filePath = join(dir, "nested", "deeper", "timings.json");
      const written = await writeDurationHintsFile(
        filePath,
        [
          { name: "flow", platform: "web", status: "passed", durationMs: 20.4 },
          { name: "flow", platform: "ios", status: "passed", durationMs: 30.6 },
          { name: "zero", platform: "web", status: "passed", durationMs: 0 },
          { name: "infinite", platform: "web", status: "passed", durationMs: Infinity },
        ],
        { existing: 4.6, flow: 100, negative: -1, zero: 0, infinite: Infinity, nan: Number.NaN },
      );
      expect(written).toEqual({ existing: 5, flow: 31 });
      expect(await readDurationHintsFile(filePath)).toEqual({ existing: 5, flow: 31 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads portable maps, last-run flow arrays, and shard directories with exact rounding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-timings-read-"));
    try {
      const mapPath = join(dir, "map.json");
      writeFileSync(
        mapPath,
        JSON.stringify({ alpha: 1.4, beta: 1.5, zero: 0, negative: -2, text: "bad" }),
      );
      expect(await readDurationHintsFile(mapPath)).toEqual({ alpha: 1, beta: 2 });

      const durationsPath = join(dir, "durations.json");
      writeFileSync(
        durationsPath,
        JSON.stringify({ durations: { nested: 7.6 }, schemaVersion: 1 }),
      );
      expect(await readDurationHintsFile(durationsPath)).toEqual({ nested: 8 });

      const lastRunPath = join(dir, "last-run.json");
      writeFileSync(
        lastRunPath,
        JSON.stringify({
          flows: [
            { name: "flow", durationMs: 4.4 },
            { name: "flow", durationMs: 4.6 },
            { name: "ignored", durationMs: 0 },
            { name: "bad", durationMs: "12" },
            { durationMs: 12 },
            { name: "missing-duration" },
            "bad",
            null,
          ],
        }),
      );
      expect(await readDurationHintsFile(lastRunPath)).toEqual({ flow: 5 });

      const shardDir = join(dir, "shards");
      mkdirSync(shardDir);
      writeFileSync(join(shardDir, "b.json"), JSON.stringify({ flow: 10, other: 3 }));
      writeFileSync(join(shardDir, "a.json"), JSON.stringify({ flow: 20 }));
      writeFileSync(join(shardDir, "broken.json"), "not json");
      writeFileSync(join(shardDir, "ignored.txt"), JSON.stringify({ flow: 99 }));
      expect(await readDurationHintsFile(shardDir)).toEqual({ flow: 20, other: 3 });

      const emptyPath = join(dir, "empty", "timings.json");
      expect(await writeDurationHintsFile(emptyPath, [])).toEqual({});
      expect(readFileSync(emptyPath, "utf8")).toBe("{}\n");
      expect(await readDurationHintsFile(join(dir, "missing.json"))).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("selectChangedFlowPaths", () => {
  const flowPaths = ["/repo/flows/a.flow.ts", "/repo/flows/b.flow.ts", "/repo/flows/c.feature"];
  const stepPaths = ["/repo/steps/steps.ts"];

  test("prioritizes config, step, direct-flow, and no-change selections exactly", () => {
    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: [resolve("/repo/spana.config.ts"), "/repo/flows/a.flow.ts"],
        stepPaths,
        configPath: "/repo/spana.config.ts",
      }),
    ).toEqual({ mode: "all", reason: "Config changed — running all flows.", flowPaths });

    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: ["/repo/steps/steps.ts", "/repo/flows/a.flow.ts"],
        stepPaths,
      }),
    ).toEqual({
      mode: "targeted",
      reason: "Step definitions changed — running 1 feature flow(s).",
      flowPaths: ["/repo/flows/c.feature"],
    });

    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: ["/repo/flows/a.flow.ts", "/repo/flows/b.flow.ts"],
        stepPaths,
      }),
    ).toEqual({
      mode: "targeted",
      reason: "Running 2 changed flow(s).",
      flowPaths: ["/repo/flows/a.flow.ts", "/repo/flows/b.flow.ts"],
    });

    expect(
      selectChangedFlowPaths({ flowPaths, changedFiles: ["/repo/docs/readme.md"], stepPaths }),
    ).toEqual({ mode: "none", reason: "No changed flow files detected.", flowPaths: [] });

    expect(
      selectChangedFlowPaths({
        flowPaths,
        changedFiles: ["/repo/steps/steps.ts"],
        stepPaths: ["/repo/steps/steps.ts", "/repo/steps/other.ts"],
      }),
    ).toEqual({
      mode: "targeted",
      reason: "Step definitions changed — running 1 feature flow(s).",
      flowPaths: ["/repo/flows/c.feature"],
    });

    expect(
      selectChangedFlowPaths({
        flowPaths: ["/repo/flows/a.flow.ts"],
        changedFiles: ["/repo/steps/steps.ts"],
        stepPaths,
      }),
    ).toEqual({ mode: "none", reason: "No changed flow files detected.", flowPaths: [] });

    expect(
      selectChangedFlowPaths({ flowPaths, changedFiles: ["/repo/steps/steps.ts"], stepPaths: [] }),
    ).toEqual({ mode: "none", reason: "No changed flow files detected.", flowPaths: [] });
  });
});

describe("persistSingleProcessArtifacts", () => {
  test("preserves prior last-run failures when a run is interrupted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-interrupted-state-"));
    try {
      const outputDir = join(dir, "artifacts");
      const statePath = createLastRunStatePath(outputDir);
      const prior = buildLastRunState({
        flowDir: join(dir, "flows"),
        platforms: ["web"],
        results: [{ name: "failed-flow", platform: "web", status: "failed", durationMs: 12 }],
        sourcePathsByFlowName: new Map(),
      });
      await writeLastRunState(statePath, prior);

      await persistSingleProcessArtifacts({
        opts: { platforms: [] },
        outputDir,
        flowDir: join(dir, "flows"),
        platforms: [],
        results: [],
        selectedLoadedFlows: [],
        interrupted: true,
      });

      expect(readFileSync(statePath, "utf8")).toBe(JSON.stringify(prior, null, 2));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("registerSignalCleanup", () => {
  const signalListener = (signal: "SIGTERM" | "SIGINT", before: Set<unknown>) => {
    const listener = process.listeners(signal).find((candidate) => !before.has(candidate));
    if (!listener) throw new Error(`missing ${signal} cleanup listener`);
    return listener;
  };

  test("falls back to exiting when runtime cleanup never settles", () => {
    jest.useFakeTimers();
    const scope = createFinalizerScope();
    scope.add(() => new Promise<void>(() => {}));
    const exits: number[] = [];
    const before = new Set(process.listeners("SIGTERM"));
    const registered = registerSignalCleanup(scope, [], async () => {}, {
      exit: (code) => {
        exits.push(code);
      },
      timeoutMs: 20,
    });
    try {
      const listener = signalListener("SIGTERM", before);
      Reflect.apply(listener, undefined, ["SIGTERM"]);
      expect(exits).toEqual([]);
      jest.advanceTimersByTime(20);
      expect(exits).toEqual([1]);
    } finally {
      registered.unregister();
      jest.useRealTimers();
    }
  });

  test("a repeated signal forces exit while cleanup is still pending", () => {
    const scope = createFinalizerScope();
    scope.add(() => new Promise<void>(() => {}));
    const exits: number[] = [];
    const before = new Set(process.listeners("SIGTERM"));
    const registered = registerSignalCleanup(scope, [], async () => {}, {
      exit: (code) => {
        exits.push(code);
      },
      timeoutMs: 60_000,
    });
    try {
      const listener = signalListener("SIGTERM", before);
      Reflect.apply(listener, undefined, ["SIGTERM"]);
      expect(exits).toEqual([]);
      Reflect.apply(listener, undefined, ["SIGTERM"]);
      expect(exits).toEqual([1]);
    } finally {
      registered.unregister();
    }
  });
});
