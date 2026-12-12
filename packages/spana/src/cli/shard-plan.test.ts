import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLastRunState, createLastRunStatePath, writeLastRunState } from "./iteration.js";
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
            platform: "web",
            status: "passed",
          })) as never,
          sourcePathsByFlowName: new Map(),
        }),
      );
      const total = 8;
      const seen: string[] = [];
      const planIds = new Set<string>();
      for (let current = 1; current <= total; current++) {
        const { selected, planId } = await selectShardFlows(
          flows,
          { current, total },
          { getName: (f) => f.name },
        );
        planIds.add(planId);
        seen.push(...selected.map((f) => f.name));
        // Each shard writes last-run state with only its own flows, as `spana test --shard` does.
        await writeLastRunState(
          createLastRunStatePath(outputDir),
          buildLastRunState({
            flowDir: "flows",
            platforms: ["web"],
            results: selected.map((f) =>
              Object.assign({}, f, {
                durationMs: f.durationMs * 2,
                platform: "web",
                status: "passed",
              }),
            ) as never,
            sourcePathsByFlowName: new Map(),
          }),
        );
      }
      expect(seen.length).toBe(flows.length);
      expect(new Set(seen).size).toBe(flows.length);
      expect(planIds.size).toBe(1);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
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
          platform: "web",
          status: "passed",
        })) as never,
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
