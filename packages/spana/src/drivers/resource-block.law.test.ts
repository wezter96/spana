import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { matchesBlockPattern } from "./resource-block.js";

function regexEscape(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/u, "\\$&");
}

/** Independent regex oracle for Chromium's documented `base::MatchPattern` wildcard semantics. */
function oracle(input: string, glob: string): boolean {
  let source = "^";
  const chars = Array.from(glob);
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\\") {
      if (i + 1 < chars.length) {
        source += regexEscape(chars[i + 1] ?? "");
        i += 1;
      }
      continue;
    }
    if (char === "*") source += "[\\s\\S]*";
    else if (char === "?") source += "[\\s\\S]?";
    else source += regexEscape(char ?? "");
  }
  return new RegExp(`${source}$`, "u").test(input);
}

describe("resource block glob laws", () => {
  test("matches Chromium wildcard and escaping semantics over adversarial globs", () => {
    const alphabet = ["a", "b", "?", "*", "\\", "😀"];
    const smallString = fc
      .array(fc.constantFrom(...alphabet), { maxLength: 8 })
      .map((c) => c.join(""));
    fc.assert(
      fc.property(smallString, smallString, (input, glob) => {
        expect(matchesBlockPattern(input, glob)).toBe(oracle(input, glob));
      }),
      { numRuns: 400 },
    );
  });
});
