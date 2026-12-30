import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { TestResult } from "../core/engine.js";
import type { WebPerfSnapshot } from "../diagnostics/web-perf.js";
import type { Reporter } from "../report/types.js";
import {
  configureReporterFlowCounts,
  createResultHandler,
  finalizeWebPerfProfile,
  setupReporters,
} from "./test-command-reporters.js";

function result(status: TestResult["status"], name = "flow"): TestResult {
  return {
    name,
    platform: "web",
    status,
    durationMs: 12,
    ...uncheckedError(status),
  };
}

function uncheckedError(status: TestResult["status"]): Partial<TestResult> {
  return status === "failed"
    ? {
        error: {
          message: "expected token secret",
          category: "unknown",
          suggestion: "fix the selector",
          stack: "Error: expected token secret\n    at flow.ts:1:1",
        },
      }
    : {};
}

function reporter(events: string[]): Reporter {
  return {
    onRunComplete: () => {},
    onFlowPass: (r) => events.push(`pass:${r.name}:${r.error?.message ?? ""}`),
    onFlowFail: (r) => events.push(`fail:${r.name}:${r.error?.message ?? ""}`),
    onFlowSkip: (r) => events.push(`skip:${r.name}`),
  };
}

function snapshot(overrides: Partial<WebPerfSnapshot> = {}): WebPerfSnapshot {
  return {
    url: "https://app.test/dashboard",
    pathname: "/dashboard",
    timestamp: "2026-01-01T00:00:00.000Z",
    vitals: { cls: 0, lcpMs: 10_000 },
    longTaskCount: 0,
    longTaskTotalMs: 0,
    blockingScripts: [],
    resourceCount: 0,
    slowestResources: [],
    largestResources: [],
    slowApiCalls: [],
    domNodeCount: 10,
    ...overrides,
  };
}

describe("test command reporter contracts", () => {
  test("routes pass, fail, and skip results after applying the redactor exactly once", () => {
    const events: string[] = [];
    const handler = createResultHandler(
      [reporter(events)],
      <T extends TestResult>(r: T): T => ({
        ...r,
        error: r.error
          ? { ...r.error, message: r.error.message.replace("secret", "***") }
          : undefined,
      }),
      { redact: (text) => text.replaceAll("secret", "***") },
      {},
    );

    handler(result("passed", "one"));
    handler(result("failed", "two"));
    handler(result("skipped", "three"));

    expect(events).toEqual(["pass:one:", "fail:two:expected token ***", "skip:three"]);
  });

  test("keeps notifying later reporters when an earlier reporter throws", () => {
    const events: string[] = [];
    const throwing: Reporter = {
      onRunComplete: () => {},
      onFlowPass: () => {
        throw new Error("reporter boom");
      },
    };
    const handler = createResultHandler(
      [throwing, reporter(events)],
      (r) => r,
      { redact: (text) => text },
      {},
    );
    expect(() => handler(result("passed"))).not.toThrow();
    expect(events).toEqual(["pass:flow:"]);
  });

  test("assigns total and per-platform flow counts only to reporters that declare them", () => {
    const declared: Reporter = { onRunComplete: () => {}, flowCount: 0, platformFlowCounts: {} };
    const countOnly: Reporter = { onRunComplete: () => {}, flowCount: 0 };
    const undeclared: Reporter = { onRunComplete: () => {} };

    configureReporterFlowCounts([declared, countOnly, undeclared], ["web", "ios"], 3);

    expect(declared.flowCount).toBe(6);
    expect(declared.platformFlowCounts).toEqual({ web: 3, ios: 3 });
    expect(countOnly.flowCount).toBe(6);
    expect(countOnly.platformFlowCounts).toBeUndefined();
    expect(undeclared.flowCount).toBeUndefined();
    expect(undeclared.platformFlowCounts).toBeUndefined();
  });

  test("sets up empty reporter lists and redacts Appium URL credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-reporter-setup-"));
    try {
      const setup = await setupReporters(
        " , ",
        {},
        (path) => join(root, path),
        "http://user:password@appium.test/wd/hub",
        { cwd: root },
      );
      expect(setup.reporters).toEqual([]);
      expect(setup.redactor.redact("http://user:password@appium.test/wd/hub")).not.toContain(
        "password",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not write a performance report when profiling is disabled or no snapshots exist", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-perf-report-"));
    try {
      const disabled = await finalizeWebPerfProfile([], {}, root);
      expect(disabled).toEqual({ budgetFailed: false });
      expect(existsSync(join(root, "perf-report.json"))).toBe(false);

      const empty = await finalizeWebPerfProfile([], { profiling: { enabled: true } }, root);
      expect(empty).toEqual({ budgetFailed: false });
      expect(existsSync(join(root, "perf-report.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("writes exact performance report structure and honors failOnBudget", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-perf-report-"));
    try {
      const outcome = await finalizeWebPerfProfile(
        [
          {
            name: "flow",
            platform: "web",
            status: "passed",
            durationMs: 1,
            webPerf: snapshot(),
          },
        ],
        { profiling: { enabled: true, failOnBudget: true } },
        root,
      );

      expect(outcome).toEqual({ budgetFailed: true });
      const reportPath = join(root, "perf-report.json");
      const report = uncheckedCast<{
        totals: { snapshots: number; errors: number; passed: boolean };
        issues: Array<{ category: string; actual: number }>;
        snapshots: WebPerfSnapshot[];
      }>(JSON.parse(readFileSync(reportPath, "utf8")));
      expect(report.totals.snapshots).toBe(1);
      expect(report.totals.errors).toBeGreaterThan(0);
      expect(report.totals.passed).toBe(false);
      expect(
        report.issues.some((issue) => issue.category === "lcp" && issue.actual === 10_000),
      ).toBe(true);
      expect(report.snapshots).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
