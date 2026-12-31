import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLastRunState, createLastRunStatePath, writeLastRunState } from "./iteration.js";
import { planShards } from "../core/runner.js";
import { selectShardFlows } from "./shard-plan.js";

const flows = Array.from({ length: 424 }, (_, i) => ({
  name: `flow-${String(i).padStart(3, "0")}`,
  // deterministic, uneven durations
  durationMs: 500 + ((i * 7919) % 9000),
}));

describe("shard plan", () => {
  test("shards run one after another on one machine cover every flow exactly once", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "spana-shard-plan-"));
    try {
      // A previous full run left per-flow durations behind.
      await writeLastRunState(
        createLastRunStatePath(outputDir),
        buildLastRunState({
          flowDir: "flows",
          platforms: ["web"],
          results: flows.map((f) => ({
            ...f,
            platform: "web" as const,
            status: "passed" as const,
          })),
          sourcePathsByFlowName: new Map(),
        }),
      );
      const total = 8;
      const seen: string[] = [];
      const logLines: string[] = [];
      const planIds = new Set<string>();
      for (let current = 1; current <= total; current++) {
        const { selected, planId, hintsSource } = await selectShardFlows(
          flows,
          { current, total },
          { getName: (f) => f.name, log: (line) => logLines.push(line) },
        );
        planIds.add(planId);
        expect(planId).toHaveLength(8);
        expect(hintsSource).toBe("none");
        seen.push(...selected.map((f) => f.name));
        // Each shard writes last-run state with only its own flows, as `spana test --shard` does.
        await writeLastRunState(
          createLastRunStatePath(outputDir),
          buildLastRunState({
            flowDir: "flows",
            platforms: ["web"],
            results: selected.map((f) => ({
              name: f.name,
              durationMs: f.durationMs * 2,
              platform: "web" as const,
              status: "passed" as const,
            })),
            sourcePathsByFlowName: new Map(),
          }),
        );
      }
      expect(seen.length).toBe(flows.length);
      expect(new Set(seen).size).toBe(flows.length);
      expect(planIds.size).toBe(1);
      expect(logLines).toEqual([]);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test("plan-only output is the exact JSON shard contract", async () => {
    const lines: string[] = [];
    const result = await selectShardFlows(
      ["a", "b", "c", "d", "e"],
      { current: 1, total: 2, planOnly: true },
      { getName: (name) => name, log: (line) => lines.push(line) },
    );

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ planId: result.planId, counts: [3, 2] });
    expect(result.selected).toEqual(["a", "b", "c"]);
  });

  test("a shared timings file still balances shards and gives one plan id", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "spana-shard-plan-"));
    try {
      const { writeDurationHintsFile } = await import("./iteration.js");
      const timingsFile = join(outputDir, "timings.json");
      await writeDurationHintsFile(
        timingsFile,
        flows.map((f) => ({
          ...f,
          platform: "web" as const,
          status: "passed" as const,
        })),
      );
      const loads: number[] = [];
      const ids = new Set<string>();
      for (let current = 1; current <= 4; current++) {
        const r = await selectShardFlows(
          flows,
          { current, total: 4 },
          { getName: (f) => f.name, timingsFile },
        );
        expect(r.hintsSource).toBe("timings-file");
        ids.add(r.planId);
        loads.push(r.selected.reduce((s, f) => s + f.durationMs, 0));
      }
      expect(ids.size).toBe(1);
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(10_000);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});

describe("heterogeneous shard machines", () => {
  const options = { getName: (name: string) => name };
  test("gives a faster machine proportionally more work, even without timings", async () => {
    const input = Array.from({ length: 12 }, (_, i) => String(i));
    const first = await selectShardFlows(input, { current: 1, total: 2, weights: [1, 3] }, options);
    const second = await selectShardFlows(
      input,
      { current: 2, total: 2, weights: [1, 3], planId: first.planId },
      options,
    );
    expect(first.selected).toHaveLength(3);
    expect(second.selected).toHaveLength(9);
    expect([...first.selected, ...second.selected].toSorted()).toEqual(input.toSorted());
    expect(
      await selectShardFlows(
        input,
        { current: 2, total: 2, weights: [3, 1], planId: first.planId },
        options,
      ).catch(String),
    ).toContain("Shard plan mismatch");
  });
  test("sends a serial suite intact to the faster machine in declaration order", async () => {
    const input = ["checkout", "browse", "pay", "search", "receipt"];
    const opts = {
      ...options,
      getGroup: (name: string) =>
        ["checkout", "pay", "receipt"].includes(name) ? "purchase" : undefined,
    };
    const parts = await Promise.all(
      [1, 2].map((current) =>
        selectShardFlows(input, { current, total: 2, weights: [1, 2] }, opts),
      ),
    );
    expect(parts[1]?.selected.filter((n) => opts.getGroup(n))).toEqual([
      "checkout",
      "pay",
      "receipt",
    ]);
    expect(parts.flatMap((part) => part.selected).toSorted()).toEqual(input.toSorted());
  });
  test("rejects mismatched, non-finite and non-positive weights", async () => {
    for (const weights of [[1], [1, NaN], [Infinity, 1], [0, 2], [-1, 2]]) {
      expect(
        await selectShardFlows(["a", "b"], { current: 1, total: 2, weights }, options).catch(
          String,
        ),
      ).toContain("positive");
    }
  });

  test("preserves exact weighted placement ties for ordinary timing hints", () => {
    const partitions = planShards(
      ["10", "5", "3a", "3b"],
      { current: 1, total: 2, weights: [1, 3] },
      {
        durationHintsMs: { "10": 10_000, "5": 5_000, "3a": 3_000, "3b": 3_000 },
        getName: (name) => name,
      },
    );
    expect(partitions).toEqual([["5"], ["10", "3a", "3b"]]);
  });

  test("preserves exact fallback placement ties for unmeasured flows", () => {
    const partitions = planShards(
      ["huge", "unmeasured"],
      { current: 1, total: 2, weights: [1, 3] },
      {
        durationHintsMs: { huge: 1e16, tiny: 1 },
        getName: (name) => name,
      },
    );
    expect(partitions).toEqual([["unmeasured"], ["huge"]]);
  });

  test("compares overflowed projected finish times by weight instead of tying", () => {
    const duration = Number.MAX_VALUE / 4;
    const partitions = planShards(
      ["a", "b", "c", "d"],
      { current: 1, total: 2, weights: [0.1, 0.2] },
      {
        durationHintsMs: { a: duration, b: duration, c: duration, d: duration },
        getName: (name) => name,
      },
    );
    expect(partitions.map((part) => part.length)).toEqual([1, 3]);
  });

  test("keeps unknown-flow fallback costs finite when timing hints are extreme", () => {
    const partitions = planShards(
      ["a", "b", "c", "d"],
      { current: 1, total: 2 },
      {
        durationHintsMs: { x: Number.MAX_VALUE, y: Number.MAX_VALUE },
        getName: (name) => name,
      },
    );
    expect(partitions.map((part) => part.length)).toEqual([2, 2]);
  });
});
