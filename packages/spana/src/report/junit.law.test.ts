import { afterAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJUnitReporter } from "./junit.js";

const outputDir = mkdtempSync(join(tmpdir(), "spana-junit-law-"));

function hasXmlInvalidCharacter(xml: string): boolean {
  for (const char of xml) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (
      codePoint !== 0x09 &&
      codePoint !== 0x0a &&
      codePoint !== 0x0d &&
      (codePoint < 0x20 || (codePoint > 0xd7ff && codePoint < 0xe000) || codePoint > 0xfffd) &&
      codePoint < 0x10000
    ) {
      return true;
    }
  }
  return false;
}

afterAll(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

describe("junit XML encoding laws", () => {
  test("arbitrary interpolated text never emits an XML-invalid character", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const reportPath = join(outputDir, "law.xml");
        createJUnitReporter(reportPath).onRunComplete({
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          flaky: 0,
          durationMs: 1,
          platforms: ["web"],
          results: [
            {
              name: text,
              platform: "web",
              status: "failed",
              durationMs: 1,
              error: { message: text, stack: text, category: "unknown" },
              tags: [text],
              annotations: [{ type: text, description: text }],
              attachments: [{ name: text, contentType: text, path: text }],
              steps: [
                {
                  command: text,
                  status: "failed",
                  durationMs: 1,
                  selector: text,
                  error: text,
                  attachments: [{ name: text, contentType: text, path: text }],
                },
              ],
              scenarioSteps: [
                { keyword: "Then", text, status: "failed", durationMs: 1, error: text },
              ],
            },
          ],
        });
        const xml = readFileSync(reportPath, "utf8");
        expect(hasXmlInvalidCharacter(xml)).toBe(false);
      }),
    );
  });
});
