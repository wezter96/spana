import { describe, expect, test } from "bun:test";
import type { ExploreRunResult } from "../api/explore.js";
import {
  escapeTerminalControl,
  formatExploreEvent,
  formatExploreSummary,
  parseExploreArgs,
} from "./explore-command.js";

describe("parseExploreArgs", () => {
  test("rejects documented max-values outside their bounds", () => {
    expect(parseExploreArgs(["goal", "--max-steps", "1.5"])).toEqual({
      error: "--max-steps must be between 1 and 100",
    });
    expect(parseExploreArgs(["goal", "--max-steps", "101"])).toEqual({
      error: "--max-steps must be between 1 and 100",
    });
    expect(parseExploreArgs(["goal", "--timeout", "7200001"])).toEqual({
      error: "--timeout must be between 1 and 7200000 ms",
    });
    expect(parseExploreArgs(["goal", "--max-steps", "100"])).not.toHaveProperty("error");
    expect(parseExploreArgs(["goal", "--timeout", "7200000"])).not.toHaveProperty("error");
  });

  test("rejects a value flag at the end of argv", () => {
    expect(parseExploreArgs(["goal", "--output"])).toEqual({
      error: "Missing value for --output",
    });
  });
  test("rejects extra positional goals instead of silently dropping them", () => {
    expect(parseExploreArgs(["first", "second"])).toEqual({
      error: "Unexpected extra argument second",
    });
  });

  test("rejects empty values for path, URL, device, and context flags", () => {
    for (const flag of [
      "--device",
      "--url",
      "--session",
      "--changed-since",
      "--context",
      "--output-dir",
      "--output",
      "--config",
    ]) {
      expect(parseExploreArgs(["goal", flag, ""])).toEqual({
        error: `${flag} requires a non-empty value`,
      });
    }
  });
  test("parses defaults and a complete flag set exactly", () => {
    expect(parseExploreArgs(["goal"])).toEqual({
      goal: "goal",
      platform: "web",
      json: false,
      headed: false,
    });
    expect(
      parseExploreArgs([
        "goal",
        "--platform",
        "ios",
        "--device",
        "sim-1",
        "--url",
        "http://localhost:3000",
        "--changed-since",
        "main",
        "--context",
        "already reviewed",
        "--max-steps",
        "9",
        "--timeout",
        "1234",
        "--output-dir",
        "reports/explore",
        "--output",
        "flows/draft.flow.ts",
        "--config",
        "custom.config.ts",
        "--json",
        "--headed",
      ]),
    ).toEqual({
      goal: "goal",
      platform: "ios",
      device: "sim-1",
      url: "http://localhost:3000",
      changedSince: "main",
      context: "already reviewed",
      maxSteps: 9,
      timeoutMs: 1234,
      outputDir: "reports/explore",
      output: "flows/draft.flow.ts",
      configPath: "custom.config.ts",
      json: true,
      headed: true,
    });
  });

  test("rejects invalid platforms, unknown options, and web-only sessions elsewhere", () => {
    expect(parseExploreArgs(["goal", "--platform", "wasm"])).toEqual({
      error: "--platform must be web, ios or android (got wasm)",
    });
    expect(parseExploreArgs(["goal", "--bogus"])).toEqual({ error: "Unknown option --bogus" });
    expect(parseExploreArgs(["goal", "--platform", "android", "--session", "state.json"])).toEqual({
      error:
        "--session restores a web storage state and works only with --platform web. On iOS/Android, sign in as the first part of the goal instead.",
    });
  });

  test("rejects zero, negative, NaN, and infinite numeric bounds", () => {
    for (const value of ["0", "-1", "NaN", "Infinity"]) {
      expect(parseExploreArgs(["goal", "--max-steps", value])).toEqual({
        error: "--max-steps must be between 1 and 100",
      });
      expect(parseExploreArgs(["goal", "--timeout", value])).toEqual({
        error: "--timeout must be between 1 and 7200000 ms",
      });
    }
  });
});

describe("explore terminal output contracts", () => {
  test("escapes terminal control characters without altering ordinary text", () => {
    expect(escapeTerminalControl("ordinary text")).toBe("ordinary text");
    expect(escapeTerminalControl("bad\u001b[2J\nend\u200b")).toBe("bad\\u001b[2J\\u000aend\\u200b");
  });

  test("formats step, finding, and action-error events exactly", () => {
    expect(
      formatExploreEvent({ type: "step", step: 2, message: "", actions: 3, durationMs: 1500 }),
    ).toBe("step 2: 3 action(s), 1.5 s");
    expect(
      formatExploreEvent({
        type: "finding",
        step: 2,
        message: "",
        finding: {
          severity: "issue",
          title: "Bad\u001b[2J finding",
          url: "https://example.test/\npath",
          step: 2,
        },
      }),
    ).toBe("  ISSUE: Bad\\u001b[2J finding (https://example.test/\\u000apath)");
    expect(formatExploreEvent({ type: "action-error", step: 2, message: "line\nbreak" })).toBe(
      "  action failed: line\\u000abreak",
    );
    expect(formatExploreEvent({ type: "finding", step: 2, message: "" })).toBeUndefined();
  });

  test("formats the final summary with exact counts, cost, and escaped paths", () => {
    const result: ExploreRunResult = {
      goal: "goal",
      actions: [],
      flowCode: "",
      findings: [
        { severity: "issue", title: "one", step: 1 },
        { severity: "warning", title: "two", step: 1 },
        { severity: "warning", title: "three", step: 1 },
      ],
      assessment: "done\u001b[2J",
      steps: 4,
      endReason: "max-steps",
      error: "broken\n",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cost: 0.012345 },
      durationMs: 2500,
    };
    expect(formatExploreSummary(result, "out\nreport.md")).toEqual([
      "",
      "ended: max-steps after 4 step(s), 2.5 s",
      "error: broken\\u000a",
      "assessment: done\\u001b[2J",
      "findings: 1 issue(s), 2 warning(s)",
      "tokens: 15, cost $0.0123",
      "report: out\\u000areport.md",
    ]);
  });
});
