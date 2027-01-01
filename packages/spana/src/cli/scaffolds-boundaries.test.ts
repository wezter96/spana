import { describe, expect, test } from "bun:test";
import { generateFlowTemplate } from "./scaffolds.js";

describe("generateFlowTemplate exact boundaries", () => {
  test("an empty platforms array is omitted entirely", () => {
    const template = generateFlowTemplate("x", { preset: "smoke", platforms: [] });
    expect(template).not.toContain("platforms");
    expect(template).toContain('tags: ["smoke"]');
  });

  test("an empty tags array falls back to the smoke default", () => {
    const template = generateFlowTemplate("x", { preset: "smoke", tags: [] });
    expect(template).toContain('tags: ["smoke"]');
  });

  test("explicit tags replace the default verbatim and in order", () => {
    const template = generateFlowTemplate("x", { preset: "smoke", tags: ["b", "a"] });
    expect(template).toContain('tags: ["b", "a"]');
    expect(template).not.toContain('"smoke"');
  });

  test("undefined platforms stay omitted while defined ones emit exact json lists", () => {
    const without = generateFlowTemplate("x", { preset: "smoke" });
    expect(without).toContain('  { tags: ["smoke"] },');
    const withOne = generateFlowTemplate("x", { preset: "smoke", platforms: ["web"] });
    expect(withOne).toContain('  { tags: ["smoke"], platforms: ["web"] },');
  });

  test("the full smoke template is byte-exact", () => {
    expect(generateFlowTemplate("hello", { preset: "smoke" })).toBe(
      `import { flow } from "spana-test";

export default flow(
  "hello",
  { tags: ["smoke"] },
  async ({ app, expect }) => {
    // Verify the app loads and the main screen is visible.
    // Replace with a selector from your app — run "spana selectors" to discover them.
    await expect({ testID: "main-screen" }).toBeVisible({ timeout: 10_000 });
  },
);
`,
    );
  });

  test("the full blank template is byte-exact", () => {
    expect(generateFlowTemplate("empty-one", { preset: "blank" })).toBe(
      `import { flow } from "spana-test";

export default flow(
  "empty-one",
  { tags: ["smoke"] },
  async ({ app, expect }) => {
    // Write your test flow here.
    // Run "spana selectors --platform web" to discover available selectors.
  },
);
`,
    );
  });

  test("the auth template wires platform into the destructuring exactly", () => {
    const template = generateFlowTemplate("login-flow", { preset: "auth" });
    expect(template).toContain("async ({ app, expect, platform }) => {");
    expect(template).toContain('  "login-flow",\n  { tags: ["smoke"] },');
  });

  test("a missing preset defaults to smoke", () => {
    expect(generateFlowTemplate("x", {})).toBe(generateFlowTemplate("x", { preset: "smoke" }));
  });

  test("every generated template parses as a module import of spana-test", () => {
    for (const preset of ["blank", "smoke", "auth"] as const) {
      const template = generateFlowTemplate("p", { preset });
      expect(template.startsWith('import { flow } from "spana-test";\n')).toBe(true);
      expect(template.endsWith(");\n")).toBe(true);
    }
  });
});
