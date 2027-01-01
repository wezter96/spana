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

  test("aligns multi-digit gutters exactly", () => {
    const source = Array.from({ length: 10 }, (_, index) => `line${index + 1}`).join("\n");
    expect(formatCodeFrame(source, 10, 1, 1)).toBe(
      ["   9 | line9", "> 10 | line10", "     | ^"].join("\n"),
    );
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

describe("extractCodeFrame adversarial stack selection", () => {
  function writeSource(file: string, lines = ["export const x = 1;", ""]) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, lines.join("\n"));
    return file;
  }

  test("existing dependency and spana implementation frames stay internal, while spana test files stay user frames", () => {
    const dir = tempDir();
    const dependency = writeSource(
      join(dir, "repo", "node_modules", "fixture-package", "index.js"),
    );
    const helper = writeSource(join(dir, "repo", "packages", "spana", "src", "helper.ts"));
    const helperTest = writeSource(join(dir, "repo", "packages", "spana", "src", "helper.test.ts"));
    const ordinary = writeSource(join(dir, "ordinary.ts"));

    expect(
      extractCodeFrame(
        ["Error: boom", `at dep (${dependency}:1:1)`, `at ordinary (${ordinary}:1:1)`].join("\n"),
      )?.location.file,
    ).toBe(ordinary);
    expect(
      extractCodeFrame(
        ["Error: boom", `at helper (${helper}:1:1)`, `at ordinary (${ordinary}:1:1)`].join("\n"),
      )?.location.file,
    ).toBe(ordinary);
    expect(extractCodeFrame(`at test (${helperTest}:1:1)`)?.location.file).toBe(helperTest);
  });

  test("node, bun, and internal markers are internal only at the start of the file value", () => {
    const dir = tempDir();
    const cases = [
      writeSource(join(dir, "xbun:thing.ts")),
      writeSource(join(dir, "xnode:thing.ts")),
      writeSource(join(dir, "xinternal", "thing.ts")),
    ];
    for (const file of cases) {
      expect(extractCodeFrame(`at user (${file}:1:1)`)?.location.file).toBe(file);
    }
  });

  test("unparenthesized stack locations parse multi-digit positions and reject malformed tails", () => {
    const dir = tempDir();
    const ordinary = writeSource(
      join(dir, "ordinary.ts"),
      Array.from({ length: 15 }, (_, index) => `export const x${index} = ${index};`),
    );
    expect(extractCodeFrame(`at ${ordinary}:12:34`)?.location).toEqual({
      file: ordinary,
      line: 12,
      column: 34,
    });
    for (const malformed of [
      `at ${ordinary}:12:34x`,
      `at ${ordinary}:12x:34`,
      `at ${ordinary}::34`,
      `at ${ordinary}:12`,
    ]) {
      expect(extractCodeFrame(malformed)).toBeUndefined();
    }
  });

  test("flow fallback recognizes cts and mjs extensions but requires the extension to end", () => {
    const dir = tempDir();
    const flowCts = writeSource(join(dir, "component.flow.cts"));
    const flowPreferred = writeSource(join(dir, "preferred.flow.ts"));
    const trailing = writeSource(join(dir, "trailing.flow.ts.bak"));
    const ordinary = writeSource(join(dir, "ordinary.ts"));

    expect(
      extractCodeFrame([`at ordinary (${ordinary}:1:1)`, `at flow (${flowCts}:1:1)`].join("\n"))
        ?.location.file,
    ).toBe(flowCts);
    expect(
      extractCodeFrame(
        [`at trailing (${trailing}:1:1)`, `at flow (${flowPreferred}:1:1)`].join("\n"),
      )?.location.file,
    ).toBe(flowPreferred);
  });

  test("spana dist frames and non-test suffixes inside spana stay internal", () => {
    const dir = tempDir();
    const dist = writeSource(join(dir, "repo", "packages", "spana", "dist", "helper.js"));
    const notTest = writeSource(
      join(dir, "repo", "packages", "spana", "src", "helper.test.ts.bak"),
    );
    const ordinary = writeSource(join(dir, "ordinary.ts"));

    for (const internal of [dist, notTest]) {
      expect(
        extractCodeFrame(
          [`at internal (${internal}:1:1)`, `at ordinary (${ordinary}:1:1)`].join("\n"),
        )?.location.file,
      ).toBe(ordinary);
    }
  });

  test("malformed file URLs fall back to literal percent paths", () => {
    const dir = tempDir();
    const percent = writeSource(join(dir, "%E0%A4%A.ts"));
    expect(extractCodeFrame(`at user (file://${percent}:1:1)`)?.location.file).toBe(percent);
  });

  test("parenthesized locations trim whitespace, parse multi-digit positions, and reject trailing junk", () => {
    const dir = tempDir();
    const ordinary = writeSource(
      join(dir, "ordinary.ts"),
      Array.from({ length: 15 }, (_, index) => `export const x${index} = ${index};`),
    );
    expect(extractCodeFrame(`  at user (  ${ordinary}  :12:34)`)?.location).toEqual({
      file: ordinary,
      line: 12,
      column: 34,
    });
    expect(extractCodeFrame(`at user (${ordinary}:12:34) trailing`)).toBeUndefined();
  });

  test("an existing empty file is still a readable frame source", () => {
    const dir = tempDir();
    const empty = writeSource(join(dir, "empty.ts"), []);
    expect(extractCodeFrame(`at empty (${empty}:1:1)`, undefined, 0)).toEqual({
      location: { file: empty, line: 1, column: 1 },
      frame: "> 1 | \n    | ^",
    });
  });

  test("standalone spana distribution frames stay internal", () => {
    const dir = tempDir();
    const dist = writeSource(join(dir, "repo", "spana", "dist", "helper.js"));
    const ordinary = writeSource(join(dir, "ordinary.ts"));

    expect(
      extractCodeFrame([`at internal (${dist}:1:1)`, `at ordinary (${ordinary}:1:1)`].join("\n"))
        ?.location.file,
    ).toBe(ordinary);
  });

  test("backslash separators normalize for internal and preferred-file matching", () => {
    const dir = tempDir();
    const dependency = writeSource(join(dir, "node_modules\\fixture-package\\index.js"));
    const preferredActual = writeSource(join(dir, "nested\\example.ts"));
    const ordinary = writeSource(join(dir, "ordinary.ts"));

    expect(
      extractCodeFrame([`at dep (${dependency}:1:1)`, `at ordinary (${ordinary}:1:1)`].join("\n"))
        ?.location.file,
    ).toBe(ordinary);
    expect(
      extractCodeFrame(
        [`at ordinary (${ordinary}:1:1)`, `at flow (${preferredActual}:1:1)`].join("\n"),
        join(dir, "nested", "example.ts"),
        0,
      )?.location.file,
    ).toBe(preferredActual);
  });

  test("directories that pass existence checks do not become frame sources", () => {
    const dir = tempDir();
    const directory = join(dir, "source-like-directory");
    mkdirSync(directory, { recursive: true });

    expect(extractCodeFrame(`at directory (${directory}:1:1)`)).toBeUndefined();
  });
});
