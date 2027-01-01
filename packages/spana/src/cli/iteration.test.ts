import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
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
} from "./iteration.js";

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
});

describe("getGitChangedFiles", () => {
  let dir = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-git-paths-"));
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(dir, " leading.flow.ts"), "");
    writeFileSync(join(dir, "trailing.flow.ts "), "");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("preserves leading and trailing whitespace in untracked filenames", () => {
    expect(getGitChangedFiles(dir)).toEqual([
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
