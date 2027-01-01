import { describe, expect, test } from "bun:test";
import { createConsoleReporter } from "./console.js";
import type { FlowResult, Reporter, RunSummary } from "./types.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function capture(): { lines: string[]; reporter: Reporter } {
  const lines: string[] = [];
  const reporter = createConsoleReporter({ write: (line) => lines.push(line) });
  return { lines, reporter };
}

function captureQuiet(): { lines: string[]; reporter: Reporter } {
  const lines: string[] = [];
  const reporter = createConsoleReporter({ quiet: true, write: (line) => lines.push(line) });
  return { lines, reporter };
}

function result(overrides: Partial<FlowResult> = {}): FlowResult {
  return uncheckedCast<FlowResult>({
    name: "flow",
    platform: "web",
    status: "passed",
    durationMs: 120,
    attempts: 1,
    ...overrides,
  });
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return uncheckedCast<RunSummary>({
    results: [],
    platforms: ["web"],
    total: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    flaky: 0,
    durationMs: 1000,
    ...overrides,
  });
}

describe("console reporter flow lines", () => {
  test("pass line exact format with duration", () => {
    const { lines, reporter } = capture();
    reporter.onFlowPass?.(result());
    expect(lines).toEqual(["  ✓  flow (120ms)"]);
  });

  test("worker name prefixes with brackets", () => {
    const { lines, reporter } = capture();
    reporter.onFlowPass?.(result({ workerName: "pixel-8" }));
    expect(lines).toEqual(["  ✓ [pixel-8]  flow (120ms)"]);
  });

  test("flaky pass carries the attempt tag", () => {
    const { lines, reporter } = capture();
    reporter.onFlowPass?.(result({ flaky: true, attempts: 3 }));
    expect(lines).toEqual(["  ✓  flow (120ms) [flaky, passed on attempt 3]"]);
  });

  test("fail line includes the platform bracket and always shows in quiet mode", () => {
    const { lines, reporter } = captureQuiet();
    reporter.onFlowFail?.(result({ status: "failed" }));
    expect(lines).toEqual(["  ✗  [web] flow (120ms)"]);
  });

  test("quiet mode hides passes and skips", () => {
    const { lines, reporter } = captureQuiet();
    reporter.onFlowPass?.(result());
    reporter.onFlowSkip?.(result({ status: "skipped" }));
    expect(lines).toEqual([]);
  });

  test("skip tag variants: bare, reason-only, modifier-only, both", () => {
    const { lines, reporter } = capture();
    reporter.onFlowSkip?.(result({ status: "skipped" }));
    reporter.onFlowSkip?.(result({ status: "skipped", skipReason: "no device" }));
    reporter.onFlowSkip?.(result({ status: "skipped", modifier: "fixme" }));
    reporter.onFlowSkip?.(result({ status: "skipped", modifier: "skip", skipReason: "later" }));
    expect(lines).toEqual([
      "  –  flow (skipped)",
      "  –  flow (skipped: no device)",
      "  –  flow (fixme)",
      "  –  flow (skip: later)",
    ]);
  });
});

describe("console reporter scenario steps and attachments", () => {
  test("scenario step icons by status with durations, zero-duration omitted", () => {
    const { lines, reporter } = capture();
    reporter.onFlowPass?.(
      result({
        scenarioSteps: uncheckedCast<never>([
          { keyword: "Given", text: "a user", status: "passed", durationMs: 5 },
          { keyword: "When", text: "they act", status: "failed", durationMs: 0, error: "boom" },
          { keyword: "Then", text: "it works", status: "skipped", durationMs: 0 },
        ]),
      }),
    );
    expect(lines).toContain("      ✓ Given a user (5ms)");
    expect(lines).toContain("      ✗ When they act");
    expect(lines).toContain("        boom");
    expect(lines).toContain("      ○ Then it works");
    expect(lines.some((l) => l.includes("(0ms)"))).toBe(false);
  });

  test("flow and step attachments print in declared formats", () => {
    const { lines, reporter } = capture();
    reporter.onFlowPass?.(
      result({
        attachments: uncheckedCast<never>([{ name: "shot", path: "/tmp/a.png" }]),
        steps: uncheckedCast<never>([
          {
            command: "tap",
            durationMs: 1,
            status: "passed",
            attachments: [{ name: "s", path: "/tmp/b.png" }],
          },
        ]),
      }),
    );
    expect(lines).toContain("    ↳ shot: /tmp/a.png");
    expect(lines).toContain("    ↳ step 1 tap: /tmp/b.png");
  });

  test("a11y violations print on failure with per-line indentation", () => {
    const { lines, reporter } = capture();
    reporter.onFlowFail?.(
      result({
        status: "failed",
        steps: uncheckedCast<never>([
          {
            command: "expectAccessibilityAudit",
            durationMs: 1,
            status: "failed",
            error: "viol1\nviol2",
          },
        ]),
      }),
    );
    expect(lines).toContain("    Accessibility violations (expectAccessibilityAudit):");
    expect(lines).toContain("      viol1");
    expect(lines).toContain("      viol2");
  });

  test("passing a11y steps and non-a11y failures print no violation block", () => {
    const { lines, reporter } = capture();
    reporter.onFlowFail?.(
      result({
        status: "failed",
        steps: uncheckedCast<never>([
          { command: "expectAccessibilityAudit", durationMs: 1, status: "passed" },
          { command: "tap", durationMs: 1, status: "failed", error: "x" },
        ]),
      }),
    );
    expect(lines.some((l) => l.includes("Accessibility violations"))).toBe(false);
  });
});

describe("console reporter platform headers and labels", () => {
  test("platform header prints once per platform switch", () => {
    const { lines, reporter } = capture();
    reporter.onFlowStart?.("a", "web");
    reporter.onFlowStart?.("b", "web");
    reporter.onFlowStart?.("c", "ios");
    const headers = lines.filter((l) => l.includes("Playwright") || l.includes("WebDriverAgent"));
    expect(headers).toEqual(["\n  web (Playwright)", "\n  ios (WebDriverAgent)"]);
  });

  test("web engine labels override the Playwright default", () => {
    for (const [engine, label] of [
      ["cdp", "Direct CDP"],
      ["bidi", "WebDriver BiDi"],
      ["obscura", "obscura"],
      ["blood-browser", "Blood Browser"],
      ["lightpanda", "Lightpanda"],
      ["safaridriver", "Safari WebDriver"],
      ["playwright", "Playwright"],
    ] as const) {
      const lines: string[] = [];
      const reporter = createConsoleReporter({ webEngine: engine, write: (l) => lines.push(l) });
      reporter.onFlowStart?.("a", "web");
      expect(lines[0]).toBe(`\n  web (${label})`);
    }
  });

  test("native platform driver labels are exact", () => {
    for (const [platform, label] of [
      ["android", "UiAutomator2"],
      ["harmonyos", "HarmonyOS (hdc/uitest)"],
      ["electron", "Electron"],
      ["macos", "macOS (JXA AX)"],
      ["windows", "Windows (UIA)"],
      ["linux", "O-negative (Blood Native)"],
      ["wasm", "WASM"],
      ["tvos", "tvOS (simctl/WDA)"],
      ["android-tv", "Android TV (adb/D-pad)"],
    ] as const) {
      const lines: string[] = [];
      const reporter = createConsoleReporter({ write: (l) => lines.push(l) });
      reporter.onFlowStart?.("a", uncheckedCast<never>(platform));
      expect(lines[0]).toBe(`\n  ${platform} (${label})`);
    }
  });
});

describe("console reporter run summary", () => {
  test("footer exact with and without skipped/flaky segments", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({ total: 4, passed: 2, failed: 1, skipped: 1, flaky: 1, durationMs: 2500 }),
    );
    const footer = lines.at(-1);
    expect(footer).toBe("\n2/4 passed, 1 failed, 1 skipped, 1 flaky (2.5s)");
  });

  test("zero skipped and flaky omit their segments", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(summary({ durationMs: 500 }));
    expect(lines.at(-1)).toBe("\n1/1 passed, 0 failed (0.5s)");
  });

  test("bailout line with and without limit", () => {
    const withLimit = capture();
    withLimit.reporter.onRunComplete?.(summary({ bailedOut: true, bailLimit: 3, failed: 3 }));
    expect(
      withLimit.lines.some((l) => l.includes("Bailed out after 3 failure(s) (limit: 3).")),
    ).toBe(true);
    const bare = capture();
    bare.reporter.onRunComplete?.(summary({ bailedOut: true, failed: 2, bailLimit: 0 }));
    expect(bare.lines.some((l) => l.includes("Bailed out after 2 failure(s)."))).toBe(true);
    expect(bare.lines.some((l) => l.includes("(limit:"))).toBe(false);
  });

  test("failure detail includes category, location, code frame and suggestion", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({
        results: [
          result({
            status: "failed",
            name: "broken",
            error: uncheckedCast<never>({
              category: "timeout",
              message: "too slow",
              location: { file: "f.flow.ts", line: 3, column: 7 },
              codeFrame: "  2 | x\n> 3 | y",
              suggestion: "try harder",
            }),
          }),
        ],
      }),
    );
    expect(lines).toContain("\n--- Failures ---");
    expect(lines).toContain("✗ [web] broken");
    expect(lines).toContain("  Category: timeout");
    expect(lines).toContain("  too slow");
    expect(lines).toContain("  At: f.flow.ts:3:7");
    expect(lines).toContain("    2 | x");
    expect(lines).toContain("  > 3 | y");
    expect(lines).toContain("  💡 try harder");
  });

  test("failure detail uses worker device label when present", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({
        results: [result({ status: "failed", workerName: "pixel", name: "devflow" })],
      }),
    );
    expect(lines).toContain("✗ [web on pixel] devflow");
  });

  test("no failures produce no failures section", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(summary({ results: [result()] }));
    expect(lines.some((l) => l.includes("--- Failures ---"))).toBe(false);
  });

  test("flaky section lists attempt counts", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({ results: [result({ flaky: true, attempts: 4, name: "flap" })] }),
    );
    expect(lines).toContain("\n--- Flaky ---");
    expect(lines).toContain("~ [web] flap (passed on attempt 4)");
  });

  test("platform summary symbols: flaky wins over status, exact pass counts", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({
        durationMs: 3000,
        results: [
          result({ name: "p", status: "passed" }),
          result({ name: "f", status: "failed" }),
          result({ name: "s", status: "skipped" }),
          result({ name: "fl", status: "passed", flaky: true }),
        ],
        total: 4,
      }),
    );
    const summaryLine = lines.find((l) => l.includes("web (Playwright)") && l.includes("passed"));
    expect(summaryLine).toBeDefined();
    expect(summaryLine).toContain("✓✗–~");
    expect(summaryLine).toContain("2/4 passed");
    expect(summaryLine).toContain("(3.0s)");
  });

  test("skipped modifiers list with and without reasons", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({
        results: [
          result({ status: "skipped", modifier: "fixme", name: "m1" }),
          result({ status: "skipped", modifier: "skip", skipReason: "why", name: "m2" }),
          result({ status: "skipped", name: "m3" }),
        ],
      }),
    );
    expect(lines).toContain("  – [web] m1 (fixme)");
    expect(lines).toContain("  – [web] m2 (skip: why)");
    expect(lines.some((l) => l.includes("m3 ("))).toBe(false);
  });

  test("worker stats print per worker with seconds", () => {
    const { lines, reporter } = capture();
    reporter.onRunComplete?.(
      summary({
        workerStats: new Map([["w1", uncheckedCast<never>({ flowCount: 3, totalMs: 2500 })]]),
      }),
    );
    expect(lines).toContain("\nWorker Stats:");
    expect(lines).toContain("  [w1]  3 flows  2.5s");
  });
});
