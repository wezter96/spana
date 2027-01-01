import { describe, expect, test } from "bun:test";
import {
  formatSignInBenchmarkTable,
  runAllTargetsSignInBenchmark,
  type SignInBenchmarkRow,
} from "./benchmark.js";

function row(partial: Partial<SignInBenchmarkRow>): SignInBenchmarkRow {
  return {
    platform: "web",
    mode: "harness",
    uiSignInMs: 100,
    bridgeSignInMs: 10,
    speedup: 10,
    nativeDumpsUI: 4,
    nativeDumpsBridge: 0,
    ...partial,
  };
}

describe("benchmark table formatting boundaries", () => {
  test("renders the exact padded grid for a single row", () => {
    const table = formatSignInBenchmarkTable([row({})]);
    const lines = table.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      "Target  UI Sign-In (sheet)  Bridge Sign-In  Speedup  Native Dumps (UI → Bridge)",
    );
    expect(lines[1]).toBe(
      "------  ------------------  --------------  -------  --------------------------",
    );
    expect(lines[2]).toBe(
      "web     100 ms              10 ms           10×      4 → 0                     ",
    );
  });

  test("column widths grow with the widest cell in each column", () => {
    const table = formatSignInBenchmarkTable([
      row({ platform: "web", uiSignInMs: 5 }),
      row({ platform: "electrobun", uiSignInMs: 12345 }),
    ]);
    const lines = table.split("\n");
    const bodyLines = lines.slice(2);
    for (const line of bodyLines) {
      expect(line.indexOf("ms")).toBeGreaterThan(0);
    }
    // The wide "12345 ms" cell pushes every Bridge column start to the same offset.
    const bridgeStarts = lines.map((line) => line.indexOf("Bridge"));
    const dataStarts = lines.slice(2).map((line) => line.search(/\d+ ms\s+ \d+ ms/));
    expect(new Set(dataStarts).size).toBe(1);
    expect(bridgeStarts[0]).toBeGreaterThan(0);
    expect(lines[2]).toContain("5 ms");
    expect(lines[3]).toContain("12345 ms");
    expect(lines[3]).toContain("electrobun");
  });

  test("separator dashes exactly match the widest cell in each column", () => {
    const narrow = formatSignInBenchmarkTable([row({})]);
    const [header, separator] = narrow.split("\n");
    const headerColumns = (header ?? "").split(/\s{2,}/);
    const separatorColumns = (separator ?? "").split(/\s{2,}/);
    expect(separatorColumns).toHaveLength(headerColumns.length);
    for (const [index, dashes] of separatorColumns.entries()) {
      expect(dashes).toBe("-".repeat((headerColumns[index] ?? "").length));
    }

    const wide = formatSignInBenchmarkTable([row({ platform: "android-tv" })]);
    const wideSeparator = (wide.split("\n")[1] ?? "").split(/\s{2,}/);
    expect(wideSeparator[0]).toBe("-".repeat("android-tv".length));
  });

  test("speedup and dumps cells use exact unit formats", () => {
    const table = formatSignInBenchmarkTable([
      row({ speedup: 2.5, nativeDumpsUI: 7, nativeDumpsBridge: 3 }),
    ]);
    expect(table).toContain("2.5×");
    expect(table).toContain("7 → 3");
  });

  test("empty input renders only header and separator", () => {
    const table = formatSignInBenchmarkTable([]);
    expect(table.split("\n")).toHaveLength(2);
  });
});

describe("benchmark harness row boundaries", () => {
  test("defaults to the five primary targets in order", async () => {
    const rows = await runAllTargetsSignInBenchmark(undefined, 0);
    expect(rows.map((r) => r.platform)).toEqual([
      "web",
      "android",
      "ios",
      "electron",
      "electrobun",
    ]);
    for (const r of rows) {
      expect(r.mode).toBe("harness");
    }
  });

  test("a single platform produces exactly one harness row", async () => {
    const rows = await runAllTargetsSignInBenchmark(["ios"], 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.platform).toBe("ios");
  });

  test("the bridge journey never performs native hierarchy dumps", async () => {
    const rows = await runAllTargetsSignInBenchmark(["web", "android", "ios"], 0);
    for (const r of rows) {
      expect(r.nativeDumpsBridge).toBe(0);
      expect(r.nativeDumpsUI).toBeGreaterThan(0);
    }
  });

  test("ui journeys use exact per-platform native dump counts", async () => {
    const rows = await runAllTargetsSignInBenchmark(["web", "android", "ios"], 0);
    const counts = Object.fromEntries(rows.map((r) => [r.platform, r.nativeDumpsUI]));
    expect(counts).toEqual({ web: 1, android: 2, ios: 2 });
  });

  test("timings are positive integers and speedup has at most one decimal", async () => {
    const rows = await runAllTargetsSignInBenchmark(["web"], 0);
    const r = rows[0];
    expect(Number.isInteger(r?.uiSignInMs)).toBe(true);
    expect(Number.isInteger(r?.bridgeSignInMs)).toBe(true);
    expect(r?.uiSignInMs).toBeGreaterThanOrEqual(1);
    expect(r?.bridgeSignInMs).toBeGreaterThanOrEqual(1);
    const rounded = r === undefined ? undefined : Number(r.speedup.toFixed(1));
    expect(rounded).toBe(r?.speedup);
  });
});
