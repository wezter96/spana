import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { globalRegistry } from "../gherkin/registry.js";
import {
  summarizeValidationResults,
  validateFlowFile,
  validateFlows,
  validateProject,
} from "./validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const tempDir = mkdtempSync(join(tmpdir(), "spana-validator-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

afterEach(() => {
  globalRegistry.clear();
});

function writeTempModule(fileName: string, content: string) {
  const path = join(tempDir, fileName);
  writeFileSync(path, content, "utf8");
  return path;
}

describe("validator", () => {
  test("accepts a valid flow module", async () => {
    const filePath = writeTempModule(
      "valid.flow.ts",
      'export default { name: "valid", config: {}, fn: async () => {} };',
    );

    expect(await validateFlowFile(filePath)).toBeNull();
  });

  test("reports modules without a default export", async () => {
    const filePath = writeTempModule("missing-default.flow.ts", "export const nope = true;");

    expect(await validateFlowFile(filePath)).toEqual({
      file: filePath,
      error: "No default export found",
    });
  });

  test("rejects truthy non-string names and missing config objects", async () => {
    const numericNamePath = writeTempModule(
      "numeric-name.flow.ts",
      "export default { name: 42, config: {}, fn: async () => {} };",
    );
    const missingConfigPath = writeTempModule(
      "missing-config.flow.ts",
      'export default { name: "missing-config", fn: async () => {} };',
    );
    const emptyNamePath = writeTempModule(
      "empty-name.flow.ts",
      'export default { name: "", config: {}, fn: async () => {} };',
    );

    expect(await validateFlowFile(numericNamePath)).toEqual({
      file: numericNamePath,
      error: "Invalid flow definition: missing name or fn",
    });
    expect(await validateFlowFile(missingConfigPath)).toEqual({
      file: missingConfigPath,
      error: "Invalid flow definition: missing name or fn",
    });
    expect(await validateFlowFile(emptyNamePath)).toEqual({
      file: emptyNamePath,
      error: "Invalid flow definition: missing name or fn",
    });
  });

  test("reports invalid default exports and collects errors across files", async () => {
    const invalidPath = writeTempModule(
      "invalid.flow.ts",
      'export default { name: "invalid", config: {} };',
    );
    const missingPath = join(tempDir, "does-not-exist.flow.ts");

    const validPath = writeTempModule(
      "filter-valid.flow.ts",
      'export default { name: "filter-valid", config: {}, fn: async () => {} };',
    );

    const errors = await validateFlows([invalidPath, missingPath, validPath]);

    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual({
      file: invalidPath,
      error: "Invalid flow definition: missing name or fn",
    });
    expect(errors[1]?.file).toBe(missingPath);
    expect(errors[1]?.error).toContain("Failed to import");
  });
});

describe("summarizeValidationResults", () => {
  test("counts errors and warnings exactly", () => {
    expect(
      summarizeValidationResults([
        { file: "a", error: "bad" },
        { file: "b", message: "warn" },
        { file: "c", error: "bad" },
      ]),
    ).toEqual({ errorCount: 2, warningCount: 1 });
  });
});

describe("validateProject", () => {
  test("warns when flow directory has no flow files", async () => {
    const emptyDir = join(tempDir, "empty-flows");
    mkdirSync(emptyDir, { recursive: true });

    const errors = await validateProject(emptyDir);

    expect(errors).toHaveLength(1);
    const first = errors[0];
    expect(first && "error" in first ? first.error : undefined).toBe("No flow files found");
  });

  test("warns when flow directory does not exist", async () => {
    const errors = await validateProject(join(tempDir, "nonexistent-dir"));

    expect(errors).toHaveLength(1);
    const first = errors[0];
    expect(first && "error" in first ? first.error : undefined).toBe(
      "Flow directory does not exist",
    );
  });

  test("reports malformed loaded flow definitions", async () => {
    const malformedDir = join(tempDir, "malformed-flows");
    mkdirSync(malformedDir, { recursive: true });
    writeFileSync(
      join(malformedDir, "empty-name.flow.ts"),
      'export default { name: "", config: {}, fn: async () => {} };',
    );
    writeFileSync(
      join(malformedDir, "missing-fn.flow.ts"),
      'export default { name: "missing-fn", config: {} };',
    );

    const errors = await validateProject(malformedDir);

    expect(errors).toEqual([
      {
        file: join(malformedDir, "empty-name.flow.ts"),
        error: `Failed to load: Invalid flow definition in ${join(malformedDir, "empty-name.flow.ts")}`,
      },
      {
        file: join(malformedDir, "missing-fn.flow.ts"),
        error: `Failed to load: Invalid flow definition in ${join(malformedDir, "missing-fn.flow.ts")}`,
      },
    ]);
  });

  test("detects duplicate flow names", async () => {
    const dupeDir = join(tempDir, "dupes");
    mkdirSync(dupeDir, { recursive: true });
    writeFileSync(
      join(dupeDir, "a.flow.ts"),
      'export default { name: "login", config: {}, fn: async () => {} };',
    );
    writeFileSync(
      join(dupeDir, "b.flow.ts"),
      'export default { name: "login", config: {}, fn: async () => {} };',
    );

    const errors = await validateProject(dupeDir);
    const dupeErrors = errors.filter(
      (e) => "error" in e && e.error.includes("Duplicate flow name"),
    );

    expect(dupeErrors).toHaveLength(1);
    const first = dupeErrors[0];
    expect(first && "error" in first ? first.error : undefined).toContain(
      'Duplicate flow name "login"',
    );
  });

  test("detects invalid platform values", async () => {
    const platDir = join(tempDir, "bad-platform");
    mkdirSync(platDir, { recursive: true });
    writeFileSync(
      join(platDir, "plat.flow.ts"),
      'export default { name: "plat-test", config: { platforms: ["web", "plan9"] }, fn: async () => {} };',
    );

    const errors = await validateProject(platDir);
    const platErrors = errors.filter((e) => "error" in e && e.error.includes("Invalid platform"));

    expect(platErrors).toHaveLength(1);
    const first = platErrors[0];
    expect(first && "error" in first ? first.error : undefined).toBe(
      'Invalid platform "plan9" - must be one of web, android, ios, harmonyos, electron, electrobun, macos, windows, linux, wasm, tvos, android-tv',
    );
  });

  test("accepts every supported platform value", async () => {
    const platformDir = join(tempDir, "all-platforms");
    mkdirSync(platformDir, { recursive: true });
    writeFileSync(
      join(platformDir, "platforms.flow.ts"),
      `export default { name: "all-platforms", config: { platforms: [
        "web", "android", "ios", "harmonyos", "electron", "electrobun",
        "macos", "windows", "linux", "wasm", "tvos", "android-tv"
      ] }, fn: async () => {} };`,
    );

    expect(await validateProject(platformDir)).toEqual([]);
  });

  test("returns no errors for valid flows", async () => {
    const goodDir = join(tempDir, "good-flows");
    mkdirSync(goodDir, { recursive: true });
    writeFileSync(
      join(goodDir, "one.flow.ts"),
      'export default { name: "one", config: { platforms: ["web", "ios"] }, fn: async () => {} };',
    );
    writeFileSync(
      join(goodDir, "two.flow.ts"),
      'export default { name: "two", config: { platforms: ["android"] }, fn: async () => {} };',
    );

    const errors = await validateProject(goodDir);

    expect(errors).toHaveLength(0);
  });

  test("reports project files that fail to import", async () => {
    const brokenDir = join(tempDir, "broken-import");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "broken.flow.ts"), "throw new Error('import exploded');");

    const errors = await validateProject(brokenDir);

    expect(errors).toHaveLength(1);
    const first = errors[0];
    expect(first && "error" in first ? first.error : undefined).toContain("Failed to load:");
    expect(first && "error" in first ? first.error : undefined).toContain("import exploded");
  });

  test("ignores broken step definitions when no feature file uses them", async () => {
    const plainDir = join(tempDir, "plain-with-broken-steps");
    mkdirSync(join(plainDir, "steps"), { recursive: true });
    writeFileSync(
      join(plainDir, "plain.flow.ts"),
      'export default { name: "plain", config: {}, fn: async () => {} };',
    );
    writeFileSync(join(plainDir, "steps", "broken.steps.ts"), "throw new Error('unused steps');");

    expect(await validateProject(plainDir)).toEqual([]);
  });

  test("reports broken step definitions before compiling feature files", async () => {
    const brokenFeatureDir = join(tempDir, "feature-broken-steps");
    mkdirSync(join(brokenFeatureDir, "steps"), { recursive: true });
    writeFileSync(
      join(brokenFeatureDir, "steps", "broken.steps.ts"),
      "throw new Error('step import exploded');",
    );
    writeFileSync(
      join(brokenFeatureDir, "demo.feature"),
      "Feature: Broken steps\n  Scenario: Never compiles\n    Given anything\n",
    );
    writeFileSync(
      join(brokenFeatureDir, "plain.flow.ts"),
      'export default { name: "plain-mixed", config: {}, fn: async () => {} };',
    );

    const errors = await validateProject(brokenFeatureDir);

    expect(errors).toHaveLength(1);
    const first = errors[0];
    expect(first?.file).toBe(brokenFeatureDir);
    expect(first && "error" in first ? first.error : undefined).toContain(
      "Failed to load step definitions: step import exploded",
    );
  });

  test("accepts feature files when matching step definitions are present", async () => {
    const featureDir = join(tempDir, "feature-flows");
    const stepsDir = join(featureDir, "steps");
    mkdirSync(stepsDir, { recursive: true });

    const stepsImportPath = join(__dirname, "../gherkin/steps.js");
    writeFileSync(
      join(stepsDir, "demo.steps.ts"),
      `
        import { Given, When, Then } from "${stepsImportPath}";

        Given("the demo app is ready", async () => {});
        When("I open the showcase screen", async () => {});
        Then("I see the showcase content", async () => {});
      `,
    );

    writeFileSync(
      join(featureDir, "demo.feature"),
      `
        Feature: Demo validation

          Scenario: Showcase path compiles
            Given the demo app is ready
            When I open the showcase screen
            Then I see the showcase content
      `,
    );

    const errors = await validateProject(featureDir);

    expect(errors).toHaveLength(0);
    globalRegistry.clear();
    expect(await validateProject(join(featureDir, "demo.feature"))).toEqual([]);
  });
});
