import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildLastRunState,
  createLastRunStatePath,
  extractDurationHints,
  getGitChangedFiles,
  writeLastRunState,
} from "./iteration.js";
import { persistSingleProcessArtifacts } from "./test-command-run.js";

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
