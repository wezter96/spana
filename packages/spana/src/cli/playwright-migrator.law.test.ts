import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { migratePlaywrightConfig, migratePlaywrightTestSource } from "./playwright-migrator.js";

const header = 'import { test, expect } from "@playwright/test";\n';
const fragment = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 100 }),
  fc
    .array(
      fc.constantFrom(
        "`",
        "${",
        "'",
        '"',
        "\\",
        "/",
        "/*",
        "//",
        "(",
        ")",
        "[",
        "]",
        "{",
        "}",
        ",",
        ";",
        "\n",
        "test",
        "page",
        ".click(",
        "expect(",
        "=>",
        "async",
        "test.describe(",
        "defineConfig(",
      ),
      { maxLength: 80 },
    )
    .map((parts) => parts.join("")),
);

test("arbitrary JS fragments and incomplete inputs always terminate deterministically", () => {
  fc.assert(
    fc.property(fragment, (text) => {
      const source = header + 'test("case", async ({page}) => { ' + text + " });";
      const result = migratePlaywrightTestSource(source, "case.spec.ts");
      expect(migratePlaywrightTestSource(source, "case.spec.ts")).toEqual(result);
      const config = migratePlaywrightConfig(
        "export default defineConfig({" + text + "})",
        "playwright.config.js",
      );
      expect(migratePlaywrightConfig(config.code, "spana.config.ts").code).toBe(config.code);
    }),
    { numRuns: 500 },
  );
});

test("escaped test data survives migration and a second pass is a no-op", () => {
  fc.assert(
    fc.property(fc.string({ unit: "grapheme" }), (text) => {
      const literal = JSON.stringify(text);
      const input =
        header +
        `test("case", async ({page}) => {
      await page.getByLabel(${literal}).fill(${literal});
      await expect(page.getByText(${literal})).toBeVisible();
    });`;
      const { code } = migratePlaywrightTestSource(input, "case.spec.ts");
      expect(code).toContain(`app.fill(byLabel(${literal}), ${literal})`);
      expect(code).toContain(`expect({ text: ${literal} }).toBeVisible()`);
      expect(migratePlaywrightTestSource(code, "case.flow.ts")).toMatchObject({
        code,
        changed: false,
        todos: [],
        flowsConverted: 0,
      });
    }),
    { numRuns: 200 },
  );
});

test("deeply nested template literals and unclosed delimiters do not exhaust the stack", () => {
  const nested = "`${".repeat(12_000) + "0" + "}`".repeat(12_000);
  const input = header + `test("nesting", async ({page}) => { await page.goto(${nested}); });`;
  expect(migratePlaywrightTestSource(input, "x.spec.ts").code).toContain(`app.openLink(${nested})`);
  expect(
    migratePlaywrightTestSource(header + "test(" + "[".repeat(50_000), "x.spec.ts").changed,
  ).toBe(false);
});
