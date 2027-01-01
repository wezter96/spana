import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathRuleFilter } from "../core/filters.js";
import type { Platform } from "../schemas/selector.js";
import {
  discoverAndFilterFlows,
  handleListOnlyMode,
  type FlowDiscoveryInput,
} from "./test-command-discovery.js";

interface FlowSpec {
  readonly file: string;
  readonly name: string;
  readonly tags?: readonly string[];
  readonly platforms?: readonly Platform[];
  readonly only?: boolean;
  readonly skip?: boolean;
  readonly fixme?: boolean;
}

function flowSource(spec: FlowSpec): string {
  const config = {
    ...objectOrEmpty(spec.tags, (tags) => ({ tags })),
    ...objectOrEmpty(spec.platforms, (platforms) => ({ platforms })),
    ...objectOrEmpty(spec.only, (only) => ({ only })),
    ...objectOrEmpty(spec.skip, (skip) => ({ skip })),
    ...objectOrEmpty(spec.fixme, (fixme) => ({ fixme })),
  };
  return `export default { name: ${JSON.stringify(spec.name)}, fn: async () => {}, config: ${JSON.stringify(config)} };\n`;
}

function objectOrEmpty<T, R extends object>(
  value: T | undefined,
  make: (value: T) => R,
): R | object {
  return value === undefined ? {} : make(value);
}

function setupFlows(specs: readonly FlowSpec[]): { root: string; dir: string; paths: string[] } {
  const root = mkdtempSync(join(tmpdir(), "spana-discovery-test-"));
  const dir = join(root, "flows");
  mkdirSync(dir, { recursive: true });
  const paths: string[] = [];
  for (const spec of specs) {
    const path = join(dir, spec.file);
    writeFileSync(path, flowSource(spec));
    paths.push(path);
  }
  return { root, dir, paths };
}

function input(
  dir: string,
  root: string,
  overrides: Partial<FlowDiscoveryInput> = {},
): FlowDiscoveryInput {
  return {
    flowDir: dir,
    cwd: root,
    platforms: ["web"],
    outputDir: join(root, "output"),
    ...overrides,
  };
}

function names(flows: ReadonlyArray<{ name: string }>): string[] {
  return flows.map((flow) => flow.name).toSorted();
}

type DiscoveryResult = Awaited<ReturnType<typeof discoverAndFilterFlows>>;

function requireOk(result: DiscoveryResult): Extract<DiscoveryResult, { ok: true }> {
  if (!result.ok) throw new Error("Discovery unexpectedly exited early");
  return result;
}

type FlowFixture = ReturnType<typeof setupFlows>;

function requireFixture<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`Missing ${name} fixture`);
  return value;
}

function commitAll(root: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd: root, stdio: "ignore" });
}

function initGitRepo(root: string): void {
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "spana@test.local"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Spana Test"], { cwd: root, stdio: "ignore" });
}

describe("test command flow discovery contracts", () => {
  let changedSinceFixture: FlowFixture | undefined;
  let changedModeFixture: FlowFixture | undefined;

  beforeAll(() => {
    changedSinceFixture = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    initGitRepo(changedSinceFixture.root);
    commitAll(changedSinceFixture.root, "initial");
    appendFileSync(changedSinceFixture.paths[0] ?? "", "// alpha changed\n");
    commitAll(changedSinceFixture.root, "change alpha");

    changedModeFixture = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    initGitRepo(changedModeFixture.root);
    commitAll(changedModeFixture.root, "initial");
    appendFileSync(changedModeFixture.paths[0] ?? "", "// alpha changed\n");
  });

  afterAll(() => {
    rmSync(changedSinceFixture?.root ?? "", { recursive: true, force: true });
    rmSync(changedModeFixture?.root ?? "", { recursive: true, force: true });
  });

  test("discovers multiple search targets exactly once and preserves source paths", async () => {
    const { root, dir, paths } = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    try {
      const result = requireOk(
        await discoverAndFilterFlows(input(dir, root, { flowDirs: [dir, paths[0] ?? ""] })),
      );
      expect(names(result.selectedFlows)).toEqual(["alpha", "beta"]);
      expect(
        result.selectedLoadedFlows.find((item) => item.flow.name === "alpha")?.sourcePath,
      ).toBe(paths[0]);
      expect(result.selectedFlows.every((flow) => typeof flow.fn === "function")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("applies tags, grep, inverse grep, platform, and only filtering in order", async () => {
    const { root, dir } = setupFlows([
      { file: "alpha.flow.ts", name: "alpha smoke", tags: ["smoke"], platforms: ["web"] },
      { file: "beta.flow.ts", name: "beta regression", tags: ["regression"], platforms: ["web"] },
      { file: "gamma.flow.ts", name: "gamma smoke", tags: ["smoke"], platforms: ["ios"] },
      {
        file: "focus.flow.ts",
        name: "focused smoke",
        tags: ["smoke"],
        platforms: ["web"],
        only: true,
      },
    ]);
    try {
      const smoke = requireOk(await discoverAndFilterFlows(input(dir, root, { tags: ["smoke"] })));
      expect(names(smoke.selectedFlows)).toEqual(["focused smoke"]);

      const grep = requireOk(await discoverAndFilterFlows(input(dir, root, { grep: "beta" })));
      expect(names(grep.selectedFlows)).toEqual(["beta regression"]);

      const inverse = requireOk(
        await discoverAndFilterFlows(input(dir, root, { grepInvert: "smoke" })),
      );
      expect(names(inverse.selectedFlows)).toEqual(["beta regression"]);

      const ios = requireOk(await discoverAndFilterFlows(input(dir, root, { platforms: ["ios"] })));
      expect(names(ios.selectedFlows)).toEqual(["gamma smoke"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses passWithNoTests only when filters leave no flows", async () => {
    const { root, dir } = setupFlows([{ file: "alpha.flow.ts", name: "alpha" }]);
    try {
      const failing = await discoverAndFilterFlows(input(dir, root, { grep: "missing" }));
      expect(failing).toMatchObject({ ok: false, success: false });

      const passing = await discoverAndFilterFlows(
        input(dir, root, { grep: "missing", passWithNoTests: true }),
      );
      expect(passing).toMatchObject({ ok: false, success: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("narrows to last-failed flow names from the exact output state file", async () => {
    const { root, dir } = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    try {
      const outputDir = join(root, "output");
      mkdirSync(join(outputDir, ".spana"), { recursive: true });
      writeFileSync(
        join(outputDir, ".spana", "last-run.json"),
        JSON.stringify({
          schemaVersion: 1,
          flowDir: dir,
          platforms: ["web"],
          failedFlowNames: ["beta"],
          failedSourcePaths: [],
          flows: [
            { name: "alpha", platform: "web", passed: true, durationMs: 3 },
            { name: "beta", platform: "web", passed: false, durationMs: 5 },
          ],
        }),
      );

      const result = requireOk(
        await discoverAndFilterFlows(input(dir, root, { lastFailed: true })),
      );
      expect(names(result.selectedFlows)).toEqual(["beta"]);

      const missingState = await discoverAndFilterFlows(
        input(dir, root, { lastFailed: true, outputDir: join(root, "other-output") }),
      );
      expect(missingState).toMatchObject({ ok: false, success: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("shard selection is deterministic and partitions flows without loss", async () => {
    const { root, dir } = setupFlows([
      { file: "a.flow.ts", name: "flow-a" },
      { file: "b.flow.ts", name: "flow-b" },
      { file: "c.flow.ts", name: "flow-c" },
      { file: "d.flow.ts", name: "flow-d" },
    ]);
    try {
      const first = await discoverAndFilterFlows(
        input(dir, root, { shard: { current: 1, total: 2 } }),
      );
      const firstAgain = await discoverAndFilterFlows(
        input(dir, root, { shard: { current: 1, total: 2 } }),
      );
      const second = await discoverAndFilterFlows(
        input(dir, root, { shard: { current: 2, total: 2 } }),
      );
      const firstOk = requireOk(first);
      const firstAgainOk = requireOk(firstAgain);
      const secondOk = requireOk(second);

      expect(names(firstOk.selectedFlows)).toEqual(names(firstAgainOk.selectedFlows));
      const union = [...names(firstOk.selectedFlows), ...names(secondOk.selectedFlows)].toSorted();
      expect(union).toEqual(["flow-a", "flow-b", "flow-c", "flow-d"]);
      expect(new Set(union).size).toBe(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("list mode emits exact escaped text rows and successful empty summaries", async () => {
    const { root, dir, paths } = setupFlows([
      {
        file: "hostile.flow.ts",
        name: "evil\n\u001b[2Kflow",
        tags: ["smoke\nnext"],
        platforms: ["web"],
        only: true,
        skip: true,
        fixme: true,
      },
    ]);
    try {
      const lines: string[] = [];
      const result = await handleListOnlyMode(input(dir, root), false, Date.now(), (line) =>
        lines.push(line),
      );

      expect(lines).toEqual([
        "Found 1 flow(s):",
        `  • evil\\n\\u001b[2Kflow [smoke\\nnext] (only,skip,fixme) — ${paths[0]}`,
      ]);
      expect(result.success).toBe(true);
      expect(result.summary).toMatchObject({ success: true, total: 0, results: [] });
      expect(result.summary.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("list mode emits the exact machine JSON contract", async () => {
    const { root, dir, paths } = setupFlows([
      {
        file: "alpha.flow.ts",
        name: "alpha",
        tags: ["smoke"],
        platforms: ["web"],
        only: true,
      },
    ]);
    try {
      const lines: string[] = [];
      const result = await handleListOnlyMode(input(dir, root), true, Date.now(), (line) =>
        lines.push(line),
      );

      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "")).toEqual({
        count: 1,
        flows: [
          {
            name: "alpha",
            sourcePath: paths[0],
            tags: ["smoke"],
            platforms: ["web"],
            skip: false,
            fixme: false,
            only: true,
          },
        ],
      });
      expect(result.success).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("list mode preserves early-exit success without emitting rows", async () => {
    const { root, dir } = setupFlows([{ file: "alpha.flow.ts", name: "alpha" }]);
    try {
      const lines: string[] = [];
      const result = await handleListOnlyMode(
        input(dir, root, { grep: "missing" }),
        false,
        Date.now(),
        (line) => lines.push(line),
      );

      expect(lines).toEqual([]);
      expect(result.success).toBe(false);
      expect(result.summary).toMatchObject({ success: false, total: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("changed-since applies deterministic path rules and reports filter summaries", async () => {
    const { root, dir } = requireFixture(changedSinceFixture, "changed-since");
    const result = requireOk(
      await discoverAndFilterFlows(
        input(dir, root, {
          changedSince: "HEAD~1",
          filters: [
            pathRuleFilter({
              rules: [
                {
                  matchFlow: { filePrefix: "flows/beta.flow.ts" },
                  watchPaths: ["flows/beta.flow.ts"],
                },
              ],
            }),
          ],
        }),
      ),
    );

    expect(names(result.selectedFlows)).toEqual(["alpha"]);
    expect(result.filterSummaries.length).toBeGreaterThan(0);

    const excluded = await discoverAndFilterFlows(
      input(dir, root, {
        changedSince: "HEAD~1",
        filters: [
          {
            name: "exclude-all",
            filter: (flows) => ({
              exclude: Object.fromEntries(flows.map((item) => [item.id, "excluded"])),
            }),
          },
        ],
      }),
    );
    expect(excluded).toMatchObject({ ok: false, success: true });

    const withoutFilters = requireOk(
      await discoverAndFilterFlows(input(dir, root, { changedSince: "HEAD~1" })),
    );
    expect(names(withoutFilters.selectedFlows)).toEqual(["alpha", "beta"]);
    expect(withoutFilters.filterSummaries).toEqual([]);
  });

  test("discovers feature files and loads sibling step definitions before compiling", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-feature-discovery-"));
    const dir = join(root, "flows");
    const stepsDir = join(dir, "steps");
    mkdirSync(stepsDir, { recursive: true });
    try {
      writeFileSync(
        join(stepsDir, "feature-discovery.steps.ts"),
        `import { Given } from ${JSON.stringify(join(import.meta.dir, "../gherkin/steps.js"))};\nGiven("feature discovery steps are registered", async () => {});\n`,
      );
      const featurePath = join(dir, "feature-discovery.feature");
      writeFileSync(
        featurePath,
        [
          "Feature: Feature discovery",
          "  Scenario: feature scenario compiles",
          "    Given feature discovery steps are registered",
          "",
        ].join("\n"),
      );

      const result = requireOk(await discoverAndFilterFlows(input(dir, root)));
      expect(result.selectedFlows.map((item) => item.name)).toEqual([
        "Feature discovery — feature scenario compiles",
      ]);
      expect(result.selectedLoadedFlows[0]?.sourcePath).toBe(featurePath);

      const fileTarget = requireOk(
        await discoverAndFilterFlows(input(featurePath, root, { flowDir: featurePath })),
      );
      expect(fileTarget.selectedFlows.map((item) => item.name)).toEqual([
        "Feature discovery — feature scenario compiles",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("changed mode narrows to modified flow files in the working tree", async () => {
    const { root, dir } = requireFixture(changedModeFixture, "changed-mode");
    const result = requireOk(await discoverAndFilterFlows(input(dir, root, { changed: true })));
    expect(names(result.selectedFlows)).toEqual(["alpha"]);
  });

  test("changed-since fails open outside a git worktree", async () => {
    const { root, dir } = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    try {
      const result = requireOk(
        await discoverAndFilterFlows(
          input(dir, root, {
            changedSince: "HEAD~1",
            filters: [{ name: "keep-all", filter: () => ({ exclude: {} }) }],
          }),
        ),
      );
      expect(names(result.selectedFlows)).toEqual(["alpha", "beta"]);
      expect(result.filterSummaries).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("last-failed exits successfully when no failed flow matches current filters", async () => {
    const { root, dir } = setupFlows([
      { file: "alpha.flow.ts", name: "alpha" },
      { file: "beta.flow.ts", name: "beta" },
    ]);
    try {
      const outputDir = join(root, "output");
      mkdirSync(join(outputDir, ".spana"), { recursive: true });
      writeFileSync(
        join(outputDir, ".spana", "last-run.json"),
        JSON.stringify({
          schemaVersion: 1,
          flowDir: dir,
          platforms: ["web"],
          failedFlowNames: ["beta"],
          failedSourcePaths: [],
          flows: [{ name: "beta", platform: "web", passed: false, durationMs: 5 }],
        }),
      );

      const result = await discoverAndFilterFlows(
        input(dir, root, { lastFailed: true, grep: "alpha" }),
      );
      expect(result).toMatchObject({ ok: false, success: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan-only and empty shard selections exit successfully without flows", async () => {
    const { root, dir } = setupFlows([{ file: "alpha.flow.ts", name: "alpha" }]);
    try {
      const planOnly = await discoverAndFilterFlows(
        input(dir, root, { shard: { current: 1, total: 2, planOnly: true } }),
      );
      expect(planOnly).toMatchObject({ ok: false, success: true });

      const emptyShard = await discoverAndFilterFlows(
        input(dir, root, { shard: { current: 10, total: 10 } }),
      );
      expect(emptyShard).toMatchObject({ ok: false, success: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
