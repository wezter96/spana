import { describe, expect, test } from "bun:test";
import { generateFlowTemplate, isFlowStubPreset, isInitPreset } from "./scaffolds.js";

describe("scaffold preset guards", () => {
  test("accepts only exact known preset names", () => {
    expect(isInitPreset("local-web")).toBe(true);
    expect(isInitPreset("capacitor-web-first")).toBe(true);
    expect(isInitPreset("local-web ")).toBe(false);
    expect(isInitPreset("browserstack\0")).toBe(false);
    expect(isFlowStubPreset("blank")).toBe(true);
    expect(isFlowStubPreset("auth")).toBe(true);
    expect(isFlowStubPreset("smoke ")).toBe(false);
  });
});

describe("generateFlowTemplate", () => {
  test("emits exact smoke defaults and optional platform config", () => {
    const template = generateFlowTemplate("login", {
      preset: "smoke",
      platforms: ["web", "ios"],
    });
    expect(template).toContain('export default flow(\n  "login",');
    expect(template).toContain('tags: ["smoke"], platforms: ["web", "ios"]');
    expect(template).toContain('await expect({ testID: "main-screen" }).toBeVisible');
    expect(template).not.toContain("platforms: undefined");
  });

  test("blank and auth presets keep their distinct bodies", () => {
    expect(generateFlowTemplate("blank-flow", { preset: "blank" })).toContain(
      "Write your test flow here.",
    );
    expect(generateFlowTemplate("auth-flow", { preset: "auth" })).toContain(
      'await expect({ testID: "home-screen" }).toBeVisible({ timeout: 10_000 });',
    );
  });

  test("quotes hostile flow names, tags, and platforms as data instead of generated code", () => {
    const name = 'evil");\nthrow new Error("injected");//';
    const tag = 'tag");\nthrow new Error("tag-injected");//';
    const platform = 'web");\nthrow new Error("platform-injected");//';
    const template = generateFlowTemplate(name, {
      preset: "smoke",
      tags: [tag],
      platforms: [platform],
    });

    expect(template).toContain(`  ${JSON.stringify(name)},`);
    expect(template).toContain(`tags: [${JSON.stringify(tag)}]`);
    expect(template).toContain(`platforms: [${JSON.stringify(platform)}]`);
    expect(template).not.toContain('  "evil");');
    expect(template).not.toContain('tags: ["tag");');
    expect(template).not.toContain('platforms: ["web");');
  });
});
