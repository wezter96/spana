import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { extractCodeFrame, formatCodeFrame } from "./code-frame.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-code-frame-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("formatCodeFrame", () => {
  test("renders exact gutter, marker, caret, and bounded context lines", () => {
    const source = ["one", "two", "three", "four", "five"].join("\n");
    expect(formatCodeFrame(source, 3, 4, 1)).toBe(
      ["  2 | two", "> 3 | three", "    |    ^", "  4 | four"].join("\n"),
    );
  });

  test("clamps caret position and file boundaries without rendering missing lines", () => {
    expect(formatCodeFrame("one\ntwo", 1, 99, 3)).toBe(
      ["> 1 | one", "    |    ^", "  2 | two"].join("\n"),
    );
    expect(formatCodeFrame("one\ntwo", 2, -10, 0)).toBe("> 2 | two\n    | ^");
  });

  test("returns empty for fractional or negative positions instead of fractional line numbers", () => {
    const source = "one\ntwo\nthree";
    expect(formatCodeFrame(source, 2.5, 1, 1)).toBe("");
    expect(formatCodeFrame(source, 2, 1, 1.5)).toBe("");
    expect(formatCodeFrame(source, 2, 1, -1)).toBe("");
    expect(formatCodeFrame(source, 0, 1, 1)).toBe("");
    expect(formatCodeFrame(source, 4, 1, 1)).toBe("");
  });
});

describe("extractCodeFrame", () => {
  function writeFlow(dir: string, name = "example.flow.ts"): string {
    const nested = join(dir, "space dir");
    mkdirSync(nested, { recursive: true });
    const file = join(nested, name);
    writeFileSync(
      file,
      ["const a = 1;", 'throw new Error("boom");', "const c = 3;", ""].join("\n"),
    );
    return file;
  }

  test("decodes file URLs, prefers the requested flow file, and renders its exact frame", () => {
    const dir = tempDir();
    const flow = writeFlow(dir);
    const other = writeFlow(dir, "other.flow.ts");
    const stack = [
      "Error: boom",
      "at internal (/repo/node_modules/pkg/index.js:1:1)",
      `at first (${pathToFileURL(other).href}:2:5)`,
      `at user (${pathToFileURL(flow).href}:2:5)`,
      "at missing (/definitely/missing.ts:3:1)",
    ].join("\n");

    const extracted = extractCodeFrame(stack, flow, 1);
    expect(extracted?.location).toEqual({ file: flow, line: 2, column: 5 });
    expect(extracted?.frame).toBe(
      [
        "  1 | const a = 1;",
        '> 2 | throw new Error("boom");',
        "    |     ^",
        "  3 | const c = 3;",
      ].join("\n"),
    );
  });

  test("preferred file suffix matching requires a path boundary", () => {
    const dir = tempDir();
    const flow = writeFlow(dir);
    const wrong = writeFlow(dir, "evil-example.flow.ts");
    const stack = ["Error: boom", `at wrong (${wrong}:2:5)`, `at user (${flow}:2:5)`].join("\n");

    expect(extractCodeFrame(stack, "example.flow.ts", 0)?.location.file).toBe(flow);
  });

  test("falls back to an existing flow frame before ordinary user frames", () => {
    const dir = tempDir();
    const flow = writeFlow(dir);
    const ordinary = join(dir, "ordinary.ts");
    writeFileSync(ordinary, "export const x = 1;\n");
    const stack = ["Error: boom", `at ordinary (${ordinary}:1:1)`, `at flow (${flow}:2:5)`].join(
      "\n",
    );

    expect(extractCodeFrame(stack, join(dir, "absent.flow.ts"), 0)?.location.file).toBe(flow);
  });

  test("uses the first existing non-internal frame when no flow frame exists", () => {
    const dir = tempDir();
    const ordinary = join(dir, "ordinary.ts");
    writeFileSync(ordinary, "export const x = 1;\n");
    const stack = [
      "Error: boom",
      "at bun (bun:internal:1:1)",
      "at dependency (/repo/node_modules/pkg/index.js:2:1)",
      `at ordinary (${ordinary}:1:2)`,
    ].join("\n");

    expect(extractCodeFrame(stack)?.location).toEqual({ file: ordinary, line: 1, column: 2 });
  });

  test("returns undefined for missing stacks, unreadable files, and invalid frame lines", () => {
    const dir = tempDir();
    const ordinary = join(dir, "ordinary.ts");
    writeFileSync(ordinary, "export const x = 1;\n");
    expect(extractCodeFrame(undefined)).toBeUndefined();
    expect(extractCodeFrame(`at missing (${join(dir, "missing.ts")}:1:1)`)).toBeUndefined();
    expect(extractCodeFrame(`at invalid (${ordinary}:0:1)`)).toBeUndefined();
    expect(extractCodeFrame(`at invalid (${ordinary}:1:0)`)?.location.column).toBe(1);
  });
});
