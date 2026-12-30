import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Platform } from "../schemas/selector.js";
import { discoverAndFilterFlows, type FlowDiscoveryInput } from "./test-command-discovery.js";

interface FlowSpec {
  readonly file: string;
  readonly name: string;
  readonly tags?: readonly string[];
  readonly platforms?: readonly Platform[];
  readonly only?: boolean;
}

function flowSource(spec: FlowSpec): string {
  const config = {
    ...objectOrEmpty(spec.tags, (tags) => ({ tags })),
    ...objectOrEmpty(spec.platforms, (platforms) => ({ platforms })),
    ...objectOrEmpty(spec.only, (only) => ({ only })),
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

describe("test command flow discovery contracts", () => {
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
});
