import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import type { TestResult } from "../core/engine.js";
import type { WebPerfSnapshot } from "../diagnostics/web-perf.js";
import type { Reporter, RunSummary } from "../report/types.js";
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

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    total: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    flaky: 0,
    durationMs: 12,
    results: [],
    platforms: ["web"],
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

  test("passes the resolved artifact output directory to custom reporter factories", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-custom-reporter-output-"));
    try {
      writeFileSync(
        join(root, "factory-reporter.ts"),
        "export default ({ outputDir }) => ({ onRunComplete() {}, receivedOutputDir: outputDir });",
      );
      const outputDir = join(root, "artifacts");
      const setup = await setupReporters(
        "./factory-reporter.ts",
        { artifacts: { outputDir } },
        (path) => join(root, path),
        undefined,
        { cwd: root },
      );
      const custom = uncheckedCast<Reporter & { receivedOutputDir: string }>(setup.reporters[0]);
      expect(custom.receivedOutputDir).toBe(outputDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("builtin file reporters honor colon targets relative to the invocation cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-builtin-reporters-"));
    try {
      const setup = await setupReporters(
        "json:reports/custom.json,junit:reports,html:html-report,time-sinks:reports/time.json",
        {},
        (path) => join(root, path),
        undefined,
        { cwd: root },
      );
      expect(setup.reporters).toHaveLength(4);
      for (const item of setup.reporters) item.onRunComplete(summary());

      const jsonPath = join(root, "reports", "custom.json");
      expect(
        uncheckedCast<{ total: number }>(JSON.parse(readFileSync(jsonPath, "utf8"))).total,
      ).toBe(1);
      expect(readFileSync(join(root, "reports", "junit-report.xml"), "utf8")).toContain(
        'testsuites name="spana"',
      );
      expect(readFileSync(join(root, "html-report", "report.html"), "utf8")).toContain("<html");
      expect(readFileSync(join(root, "reports", "time.json"), "utf8")).toContain('"timeSinks"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("gives each reporter an independent platform count object", () => {
    const first: Reporter = { onRunComplete: () => {}, platformFlowCounts: {} };
    const second: Reporter = { onRunComplete: () => {}, platformFlowCounts: {} };
    configureReporterFlowCounts([first, second], ["web"], 2);
    if (!first.platformFlowCounts) throw new Error("missing first platform counts");
    first.platformFlowCounts.web = 99;
    expect(second.platformFlowCounts).toEqual({ web: 2 });
  });

  test("honors execution.web.profiling and only fails budgets when both enabled and failing", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-perf-profile-"));
    try {
      const passing = await finalizeWebPerfProfile(
        [
          {
            name: "flow",
            platform: "web",
            status: "passed",
            durationMs: 1,
            webPerf: snapshot({ vitals: { cls: 0, lcpMs: 10 } }),
          },
        ],
        { execution: { web: { profiling: true } }, profiling: { failOnBudget: true } },
        root,
      );
      expect(passing).toEqual({ budgetFailed: false });
      expect(existsSync(join(root, "perf-report.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects empty builtin reporter output targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-empty-reporter-target-"));
    try {
      expect(
        await rejectionOf(
          setupReporters("json:", {}, (path) => join(root, path), undefined, { cwd: root }),
        ),
      ).toBe("Reporter \"json:\" has an empty output target after ':'.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses the default resolved artifact directory for custom reporter factories", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-default-reporter-output-"));
    try {
      writeFileSync(
        join(root, "factory-reporter.ts"),
        "export default ({ outputDir }) => ({ onRunComplete() {}, receivedOutputDir: outputDir });",
      );
      const setup = await setupReporters(
        "./factory-reporter.ts",
        {},
        (path) => join(root, path),
        undefined,
        { cwd: root },
      );
      const custom = uncheckedCast<Reporter & { receivedOutputDir: string }>(setup.reporters[0]);
      expect(custom.receivedOutputDir).toBe(join(root, "spana-output"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("sets flow counts when the properties exist with undefined values", () => {
    const reporterObject = uncheckedCast<Reporter>({
      onRunComplete: () => {},
      flowCount: undefined,
      platformFlowCounts: undefined,
    });
    configureReporterFlowCounts([reporterObject], ["web"], 2);
    expect(reporterObject.flowCount).toBe(2);
    expect(reporterObject.platformFlowCounts).toEqual({ web: 2 });
  });

  test("honors custom profiling output paths and does not fail without profiling config", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-custom-perf-output-"));
    try {
      const outputPath = join(root, "custom", "profile.json");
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
        { execution: { web: { profiling: true } }, profiling: { outputPath } },
        root,
      );
      expect(outcome).toEqual({ budgetFailed: false });
      expect(existsSync(outputPath)).toBe(true);

      const noProfilingConfig = await finalizeWebPerfProfile(
        [
          {
            name: "flow",
            platform: "web",
            status: "passed",
            durationMs: 1,
            webPerf: snapshot(),
          },
        ],
        { execution: { web: {} } },
        root,
      );
      expect(noProfilingConfig).toEqual({ budgetFailed: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
