import { describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlowDefinition } from "../api/flow.js";
import { discoverStepFiles, filterFlows } from "./runner.js";

function makeFlow(name: string): FlowDefinition {
  return { name, config: {}, fn: async () => {} };
}

describe("runner adversarial contracts", () => {
  it("applies global grep regexes independently to every flow", () => {
    const flows = [makeFlow("pass one"), makeFlow("pass two")];
    expect(filterFlows(flows, { grep: /pass/g }).map((flow) => flow.name)).toEqual([
      "pass one",
      "pass two",
    ]);
    expect(filterFlows(flows, { grepInvert: /pass/g })).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "does not treat a literal POSIX backslash as a path separator",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "spana-runner-backslash-"));
      try {
        const weird = join(root, "nested\\steps");
        await mkdir(weird, { recursive: true });
        await writeFile(join(weird, "ordinary.ts"), "export {};\n");

        const discovered = await discoverStepFiles(root);
        expect(discovered.some((path) => path.endsWith("ordinary.ts"))).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("does not treat stepsmith directories as step-definition directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "spana-runner-steps-"));
    try {
      await mkdir(join(root, "steps"), { recursive: true });
      await mkdir(join(root, "stepsmith"), { recursive: true });
      await writeFile(join(root, "steps", "plain.ts"), "export {};\n");
      await writeFile(join(root, "stepsmith", "not-steps.ts"), "export {};\n");
      await writeFile(join(root, "stepsmith", "explicit.steps.ts"), "export {};\n");

      const discovered = await discoverStepFiles(root);
      expect(discovered.some((path) => path.endsWith("steps/plain.ts"))).toBe(true);
      expect(discovered.some((path) => path.endsWith("stepsmith/not-steps.ts"))).toBe(false);
      expect(discovered.some((path) => path.endsWith("stepsmith/explicit.steps.ts"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
