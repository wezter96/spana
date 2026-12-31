import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FlowDefinition } from "../api/flow.js";
import { globalRegistry } from "../gherkin/registry.js";
import { clearWorldFactory, getWorldFactory } from "../gherkin/world.js";
import { discoverStepFiles, filterFlows, loadStepFiles } from "./runner.js";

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

  it("reloads changed step entries without losing relative imports or registry sharing", async () => {
    const root = await mkdtemp(join(tmpdir(), "spana-runner-reload-"));
    try {
      const stepsDir = join(root, "steps");
      await mkdir(stepsDir, { recursive: true });
      const gherkinModule = fileURLToPath(new URL("../gherkin/index.ts", import.meta.url));
      const stepPath = join(stepsDir, "main.steps.ts");
      const evaluationsPath = join(root, "evaluations.log");
      const writeDep = async (suffix: string) => {
        await writeFile(
          join(stepsDir, "dep.ts"),
          `export const suffix = ${JSON.stringify(suffix)};
`,
        );
      };
      const writeSteps = async (prefix: string, includeWorld = true) => {
        const worldImport = includeWorld ? "defineWorld, " : "";
        const worldDefinition = includeWorld
          ? "defineWorld({ create: () => ({ marker: suffix }) });\n"
          : "";
        await writeFile(
          stepPath,
          `import { appendFileSync } from "node:fs";
import { ${worldImport}Given } from ${JSON.stringify(gherkinModule)};
import { suffix } from "./dep.ts";
appendFileSync(${JSON.stringify(evaluationsPath)}, ${JSON.stringify(`${prefix}\n`)});
${worldDefinition}Given(${JSON.stringify(`${prefix} `)} + suffix, async () => {});
`,
        );
      };

      await writeDep("one");
      await writeSteps("first");
      // Preload the dependency so reload cannot rely on observing it as a new cache entry.
      await import(join(stepsDir, "dep.ts"));
      globalRegistry.clear();
      await loadStepFiles([stepPath]);
      await loadStepFiles([stepPath]);
      expect(globalRegistry.getSteps().map((step) => step.pattern)).toEqual(["first one"]);
      expect((await Bun.file(evaluationsPath).text()).trim().split("\n")).toEqual(["first"]);
      const firstWorldFactory = getWorldFactory();
      expect(firstWorldFactory).toBeDefined();

      globalRegistry.clear();
      await writeDep("two");
      await writeSteps("second");
      await loadStepFiles([stepPath], { reloadKey: "watch-contract-1" });
      expect(globalRegistry.getSteps().map((step) => step.pattern)).toEqual(["second two"]);
      expect(getWorldFactory()).toBeDefined();
      expect(getWorldFactory()).not.toBe(firstWorldFactory);
      await loadStepFiles([stepPath], { reloadKey: "watch-contract-1" });
      expect(globalRegistry.getSteps().map((step) => step.pattern)).toEqual(["second two"]);
      expect((await Bun.file(evaluationsPath).text()).trim().split("\n")).toEqual([
        "first",
        "second",
      ]);

      globalRegistry.clear();
      await writeSteps("third", false);
      await loadStepFiles([stepPath], { reloadKey: "watch-contract-2" });
      expect(getWorldFactory()).toBeUndefined();
    } finally {
      globalRegistry.clear();
      clearWorldFactory();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reloads step files whose directories are read-only", async () => {
    const root = await mkdtemp(join(tmpdir(), "spana-runner-readonly-steps-"));
    const stepsDir = join(root, "steps");
    try {
      await mkdir(stepsDir, { recursive: true });
      const gherkinModule = fileURLToPath(new URL("../gherkin/index.ts", import.meta.url));
      const stepPath = join(stepsDir, "readonly.steps.ts");
      await writeFile(
        stepPath,
        `import { Given } from ${JSON.stringify(gherkinModule)};
Given("readonly step", async () => {});
`,
      );
      await chmod(stepsDir, 0o555);

      globalRegistry.clear();
      await loadStepFiles([stepPath], { reloadKey: "watch-readonly" });
      expect(globalRegistry.getSteps().map((step) => step.pattern)).toEqual(["readonly step"]);
    } finally {
      globalRegistry.clear();
      await chmod(stepsDir, 0o755).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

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
