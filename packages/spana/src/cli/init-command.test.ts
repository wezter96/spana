import { describe, expect, test } from "bun:test";
import { generateConfig } from "./init-command.js";

describe("init command scaffolding", () => {
  test("escapes prompted values inside the generated TypeScript config", () => {
    const hostile = 'x"; throw new Error("injected"); //\\nnext';
    const config = generateConfig({
      web: true,
      android: true,
      ios: true,
      webUrl: hostile,
      androidPackage: hostile,
      iosBundleId: hostile,
    });

    expect(config).toContain(`url: ${JSON.stringify(hostile)} },`);
    expect(config).toContain(`packageName: ${JSON.stringify(hostile)} },`);
    expect(config).toContain(`bundleId: ${JSON.stringify(hostile)} },`);
    expect(config).not.toContain('throw new Error("injected"); //\nnext";');
  });
});
