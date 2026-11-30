import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideVerdict,
  exactNamePattern,
  features,
  flowSourceSegment,
  hashFlowFile,
  lightpandaSafeFlows,
  normalizeSteps,
  type RunOutcome,
} from "./engine-routing.js";
import { compileGrepPattern } from "./runner.js";

const pass = (steps: string[]): RunOutcome => ({ status: "passed", steps, durationMs: 10 });

describe("engine routing", () => {
  test("hash covers the flow file and its local helpers", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-er-"));
    writeFileSync(join(dir, "helper.ts"), "export const a = 1;\n");
    writeFileSync(
      join(dir, "a.flow.ts"),
      'import { a } from "./helper";\nflow("x", async () => {});\n',
    );
    const h1 = hashFlowFile(join(dir, "a.flow.ts"), dir);
    expect(h1.files).toEqual(["a.flow.ts", "helper.ts"]);
    writeFileSync(join(dir, "helper.ts"), "export const a = 2;\n");
    expect(hashFlowFile(join(dir, "a.flow.ts"), dir).hash).not.toBe(h1.hash);
    expect(hashFlowFile(join(dir, "a.flow.ts"), dir, "build-2").hash).not.toBe(
      hashFlowFile(join(dir, "a.flow.ts"), dir, "build-1").hash,
    );
  });

  test("static rules veto screenshots, layout and coordinate taps", () => {
    const src = `flow("one", async ({ app }) => { await app.takeScreenshot(); });
flow("two", async ({ app }) => { await app.tap({ testID: "x" }); });
flow("three", async ({ app }) => { await app.evaluate(() => el.getBoundingClientRect()); });`;
    expect(features(flowSourceSegment(src, "one"), "", 0, []).staticRules).toEqual(["screenshot"]);
    expect(features(flowSourceSegment(src, "two"), "", 0, []).staticRules).toEqual([]);
    expect(features(flowSourceSegment(src, "s > three"), "", 0, []).staticRules).toEqual([
      "layout",
    ]);
  });

  test("safe only when every run on both engines agrees", () => {
    const f = features("", "", 0, []);
    const same = {
      cdp: [pass(["tap:passed"]), pass(["tap:passed"])],
      lightpanda: [pass(["tap:passed"]), pass(["tap:passed"])],
    };
    expect(decideVerdict(same, f, 2).verdict).toBe("lightpanda-safe");
    const flaky = {
      ...same,
      lightpanda: [
        pass(["tap:passed"]),
        { status: "failed" as const, steps: ["tap:failed"], durationMs: 1 },
      ],
    };
    expect(decideVerdict(flaky, f, 2).verdict).toBe("chrome-only");
    const shot = {
      cdp: [pass(["takeScreenshot:passed"])],
      lightpanda: [pass(["takeScreenshot:passed"])],
    };
    expect(decideVerdict(shot, f, 1).reasons).toContain("step:takeScreenshot");
  });

  test("normalizeSteps masks run-specific values", () => {
    expect(normalizeSteps([{ command: "openLink(/p/123abc45678)", status: "passed" }])).toEqual([
      "openLink(/p/<id>):passed",
    ]);
  });

  test("exact name pattern matches whole names, with or without tags", () => {
    const re = compileGrepPattern(exactNamePattern(["a > b (x)", "c"]));
    expect(re.test("a > b (x)")).toBe(true);
    expect(re.test("c @smoke")).toBe(true);
    expect(re.test("cc")).toBe(false);
  });

  test("a changed file falls back to Chrome", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-er-"));
    writeFileSync(join(dir, "a.flow.ts"), 'flow("x", async () => {});\n');
    const { hash, files } = hashFlowFile(join(dir, "a.flow.ts"), dir);
    const verdict = {
      verdict: "lightpanda-safe" as const,
      reasons: [],
      runs: { cdp: [], lightpanda: [] },
      medianMs: {},
      features: features("", "", 0, []),
      verifiedAt: "",
    };
    const map = {
      version: 1 as const,
      runsPerEngine: 1,
      files: { "a.flow.ts": { hash, files, flows: { x: verdict } } },
    };
    expect(lightpandaSafeFlows(map, dir).safe).toEqual(["x"]);
    writeFileSync(join(dir, "a.flow.ts"), 'flow("x", async () => { /* changed */ });\n');
    expect(lightpandaSafeFlows(map, dir)).toEqual({ safe: [], stale: ["a.flow.ts"] });
  });
});
