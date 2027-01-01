import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  applyShard,
  discoverFlows,
  discoverStepFiles,
  filterFlows,
  focusFlows,
  getFlowSkip,
  loadFlowFile,
  loadTestSource,
  planShards,
} from "./runner.js";

function makeFlow(name: string, config: FlowDefinition["config"] = {}): FlowDefinition {
  return { name, config, fn: async () => {} };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "spana-runner-"));
}

describe("filterFlows boundaries", () => {
  const flows = [makeFlow("alpha", { tags: ["smoke"] }), makeFlow("beta")];

  test("grep supports /pattern/flags literal syntax with exact flags", () => {
    expect(filterFlows(flows, { grep: "/^ALPHA$/" }).map((f) => f.name)).toEqual([]);
    expect(filterFlows(flows, { grep: "/^beta$/" }).map((f) => f.name)).toEqual(["beta"]);
    expect(filterFlows(flows, { grep: "/^BETA$/i" }).map((f) => f.name)).toEqual(["beta"]);
  });

  test("plain grep is case-insensitive substring, not regex-anchored", () => {
    expect(filterFlows(flows, { grep: "LPH" }).map((f) => f.name)).toEqual(["alpha"]);
  });

  test("grep matches @-normalized tags in the haystack", () => {
    expect(filterFlows(flows, { grep: "@smoke" }).map((f) => f.name)).toEqual(["alpha"]);
    expect(filterFlows(flows, { grep: "smoke" }).map((f) => f.name)).toEqual(["alpha"]);
  });

  test("grep haystack for untagged flows is only the name", () => {
    expect(filterFlows(flows, { grep: "@" }).map((f) => f.name)).toEqual(["alpha"]);
  });

  test("grepInvert excludes matches and combines with grep", () => {
    expect(filterFlows(flows, { grepInvert: "alpha" }).map((f) => f.name)).toEqual(["beta"]);
    expect(filterFlows(flows, { grep: "a", grepInvert: "alph" }).map((f) => f.name)).toEqual([
      "beta",
    ]);
  });

  test("a RegExp grep passes through untouched", () => {
    expect(filterFlows(flows, { grep: /^beta$/ }).map((f) => f.name)).toEqual(["beta"]);
  });

  test("when.platform accepts single and array forms", () => {
    const one = makeFlow("one", { when: { platform: "web" } });
    const many = makeFlow("many", { when: { platform: ["android", "ios"] } });
    const out = filterFlows([one, many], { platforms: ["ios"] }).map((f) => f.name);
    expect(out).toEqual(["many"]);
    expect(filterFlows([one, many], { platforms: ["web"] }).map((f) => f.name)).toEqual(["one"]);
  });

  test("when.env requires the variable to be set and non-empty", () => {
    const gated = makeFlow("gated", { when: { env: "SPANA_TEST_BOUNDARY_ENV" } });
    delete process.env.SPANA_TEST_BOUNDARY_ENV;
    expect(filterFlows([gated], {})).toEqual([]);
    process.env.SPANA_TEST_BOUNDARY_ENV = "1";
    try {
      expect(filterFlows([gated], {}).map((f) => f.name)).toEqual(["gated"]);
    } finally {
      delete process.env.SPANA_TEST_BOUNDARY_ENV;
    }
  });

  test("flows without platforms config match every platform filter", () => {
    expect(filterFlows([makeFlow("free")], { platforms: ["android"] })).toHaveLength(1);
    expect(
      filterFlows([makeFlow("locked", { platforms: ["ios"] })], { platforms: ["android"] }),
    ).toHaveLength(0);
  });
});

describe("focusFlows", () => {
  test("only filters when at least one flow is marked", () => {
    const plain = [makeFlow("a"), makeFlow("b")];
    expect(focusFlows(plain)).toBe(plain);
    const mixed = [makeFlow("a"), makeFlow("b", { only: true })];
    expect(focusFlows(mixed).map((f) => f.name)).toEqual(["b"]);
  });
});

describe("getFlowSkip", () => {
  test("bare fixme produces exact minimal shape", () => {
    const result = getFlowSkip(makeFlow("f", { fixme: true }), "web");
    expect(result).toEqual({
      name: "f",
      platform: "web",
      status: "skipped",
      durationMs: 0,
      modifier: "fixme",
    });
    expect(result && "skipReason" in result).toBe(false);
    expect(result && "tags" in result).toBe(false);
  });

  test("skip wins ordering: fixme is checked first", () => {
    const result = getFlowSkip(makeFlow("f", { fixme: true, skip: true }), "web");
    expect(result?.modifier).toBe("fixme");
  });

  test("condition objects carry reason and respect platform", () => {
    const flow = makeFlow("f", { skip: { platform: "android", reason: "broken" } });
    expect(getFlowSkip(flow, "web")).toBeUndefined();
    const hit = getFlowSkip(flow, "android");
    expect(hit?.modifier).toBe("skip");
    expect(hit && "skipReason" in hit && hit.skipReason).toBe("broken");
  });

  test("platform arrays in conditions match any", () => {
    const flow = makeFlow("f", { skip: { platform: ["ios", "android"] } });
    expect(getFlowSkip(flow, "android")?.status).toBe("skipped");
    expect(getFlowSkip(flow, "web")).toBeUndefined();
  });

  test("env conditions require the variable", () => {
    const flow = makeFlow("f", { skip: { env: "SPANA_TEST_SKIP_ENV", reason: "r" } });
    delete process.env.SPANA_TEST_SKIP_ENV;
    expect(getFlowSkip(flow, "web")).toBeUndefined();
    process.env.SPANA_TEST_SKIP_ENV = "yes";
    try {
      expect(getFlowSkip(flow, "web")?.status).toBe("skipped");
    } finally {
      delete process.env.SPANA_TEST_SKIP_ENV;
    }
  });

  test("tags and annotations are carried into the result", () => {
    const flow = makeFlow("f", { skip: true, tags: ["t"], annotations: [{ type: "issue" }] });
    const result = getFlowSkip(flow, "web");
    expect(result?.tags).toEqual(["t"]);
    expect(result?.annotations).toEqual([{ type: "issue" }]);
  });

  test("unmarked flows never skip", () => {
    expect(getFlowSkip(makeFlow("f"), "web")).toBeUndefined();
    expect(getFlowSkip(makeFlow("f", { skip: false }), "web")).toBeUndefined();
  });
});

describe("planShards", () => {
  test("even split without hints distributes in order", () => {
    const items = [1, 2, 3, 4, 5];
    const plan = planShards(items, { current: 1, total: 2 });
    expect(plan[0]).toEqual([1, 2, 3]);
    expect(plan[1]).toEqual([4, 5]);
  });

  test("invalid weights throw exactly", () => {
    expect(() => planShards([1], { current: 1, total: 2, weights: [1] })).toThrow(
      "Provide one finite positive --shard-weights value per shard.",
    );
    expect(() => planShards([1], { current: 1, total: 2, weights: [1, 0] })).toThrow();
    expect(() => planShards([1], { current: 1, total: 2, weights: [1, Number.NaN] })).toThrow();
  });

  test("duration hints balance the heaviest jobs apart", () => {
    const items = ["slow", "a", "b", "c"];
    const hints = { slow: 1000, a: 100, b: 100, c: 100 };
    const plan = planShards(
      items,
      { current: 1, total: 2 },
      {
        durationHintsMs: hints,
        getName: (n) => n,
      },
    );
    const slowBin = plan.findIndex((bin) => bin.includes("slow"));
    const others = plan[1 - slowBin];
    expect(others).toEqual(["a", "b", "c"]);
  });

  test("serial groups stay together in declaration order", () => {
    const items = ["g1", "x", "g2"];
    const plan = planShards(
      items,
      { current: 1, total: 2 },
      {
        durationHintsMs: { g1: 500, g2: 500, x: 10 },
        getName: (n) => n,
        getGroup: (n) => (n.startsWith("g") ? "grp" : undefined),
      },
    );
    const grpBin = plan.find((bin) => bin.includes("g1"));
    expect(grpBin?.indexOf("g1")).toBeLessThan(grpBin?.indexOf("g2") ?? -1);
    expect(grpBin).toContain("g2");
  });

  test("untimed items fall back without distorting timed ones", () => {
    const items = ["timed", "untimed"];
    const plan = planShards(
      items,
      { current: 1, total: 2 },
      {
        durationHintsMs: { timed: 5 },
        getName: (n) => n,
      },
    );
    expect(plan.flat().toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      "timed",
      "untimed",
    ]);
    expect(plan.every((bin) => bin.length === 1)).toBe(true);
  });

  test("heavier weights attract more load", () => {
    const items = ["a", "b", "c", "d"];
    const hints = { a: 100, b: 100, c: 100, d: 100 };
    const plan = planShards(
      items,
      { current: 1, total: 2, weights: [3, 1] },
      {
        durationHintsMs: hints,
        getName: (n) => n,
      },
    );
    expect(plan[0]?.length).toBeGreaterThan(plan[1]?.length ?? 99);
  });
});

describe("applyShard", () => {
  test("passes through without sharding or with total 1", () => {
    const items = [1, 2];
    expect(applyShard(items)).toBe(items);
    expect(applyShard(items, { current: 1, total: 1 })).toBe(items);
    expect(applyShard([], { current: 1, total: 3 })).toEqual([]);
  });

  test("current selects the 1-based partition", () => {
    const items = [1, 2, 3, 4];
    expect(applyShard(items, { current: 2, total: 2 })).toEqual([3, 4]);
  });
});

describe("discoverFlows", () => {
  test("a direct file path comes back as itself", async () => {
    const dir = await tempDir();
    const file = join(dir, "one.flow.ts");
    await writeFile(file, "export default null;");
    expect(await discoverFlows(file)).toHaveLength(1);
  });

  test("walks recursively, keeps only flow/test/feature files, sorted", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "nested", "deeper"), { recursive: true });
    await writeFile(join(dir, "b.flow.ts"), "");
    await writeFile(join(dir, "a.test.ts"), "");
    await writeFile(join(dir, "c.feature"), "");
    await writeFile(join(dir, "ignored.ts"), "");
    await writeFile(join(dir, "nested", "d.flow.ts"), "");
    await writeFile(join(dir, "nested", "deeper", "e.feature"), "");
    const found = await discoverFlows(dir);
    expect(found.map((f) => f.split("/").pop())).toEqual([
      "a.test.ts",
      "b.flow.ts",
      "c.feature",
      "d.flow.ts",
      "e.feature",
    ]);
    expect(found.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(found);
  });
});

describe("discoverStepFiles", () => {
  test("missing paths yield nothing", async () => {
    expect(await discoverStepFiles(join(tmpdir(), "spana-no-such-dir-xyz"))).toEqual([]);
  });

  test(".steps.ts anywhere plus any .ts inside steps/ directories", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "steps"), { recursive: true });
    await writeFile(join(dir, "steps", "helper.ts"), "");
    await writeFile(join(dir, "steps", "notes.md"), "");
    await writeFile(join(dir, "loose.steps.ts"), "");
    await writeFile(join(dir, "unrelated.ts"), "");
    const found = await discoverStepFiles(dir);
    expect(
      found
        .map((f) => f.split("/").pop())
        .toSorted((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)),
    ).toEqual(["helper.ts", "loose.steps.ts"]);
  });
});

describe("loadFlowFile / loadTestSource", () => {
  test("missing default export reports the path", async () => {
    const dir = await tempDir();
    const file = join(dir, "empty.flow.ts");
    await writeFile(file, "export const x = 1;");
    const message = await rejectionOf(loadFlowFile(file));
    expect(message).toContain("No default export found in");
    expect(message).toContain("empty.flow.ts");
  });

  test("non-flow default export is invalid", async () => {
    const dir = await tempDir();
    const file = join(dir, "bad.flow.ts");
    await writeFile(file, "export default { name: 42 };");
    expect(await rejectionOf(loadFlowFile(file))).toContain("Invalid flow definition in");
  });

  test("valid flow gains sourcePath and settings merge into config", async () => {
    const dir = await tempDir();
    const file = join(dir, "good.flow.ts");
    await writeFile(
      file,
      'export const settings = { retries: 2 }; export default { name: "good", config: { tags: ["x"] }, fn: async () => {} };',
    );
    const def = await loadFlowFile(file);
    expect(def.name).toBe("good");
    expect(def.sourcePath).toBe(file);
    expect(def.config.retries).toBe(2);
    expect(def.config.tags).toEqual(["x"]);
  });

  test("suite arrays validate every member and report suite export", async () => {
    const dir = await tempDir();
    const file = join(dir, "suite.test.ts");
    await writeFile(
      file,
      'export default [{ name: "ok", config: {}, fn: async () => {} }, { broken: true }];',
    );
    expect(await rejectionOf(loadTestSource(file))).toContain(
      "Invalid flow definition in suite export from",
    );
  });

  test("suite arrays load every valid member with shared settings", async () => {
    const dir = await tempDir();
    const file = join(dir, "multi.test.ts");
    await writeFile(
      file,
      'export const settings = { retries: 1 }; export default [{ name: "one", config: {}, fn: async () => {} }, { name: "two", config: {}, fn: async () => {} }];',
    );
    const defs = await loadTestSource(file);
    expect(defs.map((d) => d.name)).toEqual(["one", "two"]);
    expect(defs.every((d) => d.config.retries === 1)).toBe(true);
    expect(defs.every((d) => d.sourcePath === file)).toBe(true);
  });

  test("flow definitions need non-empty names", async () => {
    const dir = await tempDir();
    const file = join(dir, "unnamed.flow.ts");
    await writeFile(file, 'export default { name: "", config: {}, fn: async () => {} };');
    expect(await rejectionOf(loadFlowFile(file))).toContain("Invalid flow definition in");
  });
});
