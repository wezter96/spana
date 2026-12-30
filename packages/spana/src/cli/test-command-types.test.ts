import { describe, expect, test } from "bun:test";
import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { ProvConfig } from "../schemas/config.js";
import {
  applyReplayCacheOverrides,
  createResultRedactor,
  emptyTestCommandResult,
  queueClaimOf,
  resolveEffectivePlatforms,
  resolveProcessPool,
  resolveRawCliFlowPaths,
  resolveReporterNames,
  summarizeTestResults,
  validateOptions,
  type TestCommandOptions,
} from "./test-command-types.js";

function options(overrides: Partial<TestCommandOptions> = {}): TestCommandOptions {
  return { platforms: [], ...overrides };
}

function result(status: TestResult["status"], name: string, flaky = false): TestResult {
  return {
    name,
    platform: "web",
    status,
    durationMs: 10,
    ...uncheckedCast<Partial<TestResult>>(flaky ? { flaky: true } : {}),
  };
}

function flow(name: string, config: FlowDefinition["config"]): FlowDefinition {
  return { name, fn: async () => {}, config };
}

describe("test command type contracts", () => {
  test("summarizes result counts and success semantics exactly", () => {
    const results = [
      result("passed", "pass"),
      result("failed", "fail"),
      result("skipped", "skip"),
      result("passed", "flaky", true),
    ];
    expect(summarizeTestResults(results, 123)).toEqual({
      success: false,
      total: 4,
      passed: 2,
      failed: 1,
      skipped: 1,
      flaky: 1,
      durationMs: 123,
      results,
    });
    expect(summarizeTestResults(results, 123, true).success).toBe(true);
    expect(emptyTestCommandResult(true, 7)).toEqual({
      success: true,
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 7,
      results: [],
    });
  });

  test("validates numeric, shard, driver, browser, and conflicting flag contracts", () => {
    expect(validateOptions(options())).toBeNull();
    expect(validateOptions(options({ processes: 0 }))).toBe(
      "Invalid --processes value. Use a positive integer.",
    );
    expect(validateOptions(options({ processes: 1.5 }))).toBe(
      "Invalid --processes value. Use a positive integer.",
    );
    expect(validateOptions(options({ maxContextsPerBrowser: 0 }))).toBe(
      "Invalid --max-contexts-per-browser value. Use a positive integer.",
    );
    expect(validateOptions(options({ shard: { current: 0, total: 2 } }))).toBe(
      "Invalid shard config. Use { current, total } with 1 <= current <= total.",
    );
    expect(validateOptions(options({ shard: { current: 3, total: 2 } }))).toBe(
      "Invalid shard config. Use { current, total } with 1 <= current <= total.",
    );
    expect(validateOptions(options({ shard: { current: 2, total: 2 } }))).toBeNull();
    expect(validateOptions(options({ bail: Number.NaN }))).toBe(
      "Invalid bail config. Use a positive integer.",
    );
    expect(validateOptions(options({ driver: uncheckedCast<"local">("remote") }))).toBe(
      'Unknown --driver value "remote". Use "local" or "appium".',
    );
    expect(validateOptions(options({ browser: uncheckedCast<"chromium">("ie") }))).toBe(
      'Unknown --browser value "ie". Use "chromium", "firefox", "webkit", or "safari".',
    );
    expect(validateOptions(options({ parallel: true, device: "one" }))).toBe(
      "Cannot use --parallel with --device. Remove --device to auto-discover all devices.",
    );
    expect(validateOptions(options({ strictCache: true, noCache: true }))).toBe(
      "Cannot use --strict-cache with --no-cache: strict mode needs the recordings --no-cache ignores.",
    );
  });

  test("resolves platform, flow path, and reporter precedence without mutating inputs", () => {
    const cliPlatforms: Array<"web" | "ios"> = ["web", "ios"];
    const configPlatforms: Array<"android"> = ["android"];
    expect(resolveEffectivePlatforms(cliPlatforms, configPlatforms)).toEqual(["web", "ios"]);
    expect(resolveEffectivePlatforms([], configPlatforms, "ios")).toEqual(["ios"]);
    expect(resolveEffectivePlatforms([], configPlatforms)).toEqual(["android"]);
    expect(resolveEffectivePlatforms([], undefined)).toEqual(["web"]);
    const resolved = resolveEffectivePlatforms(cliPlatforms, configPlatforms);
    resolved.push("android");
    expect(cliPlatforms).toEqual(["web", "ios"]);

    expect(resolveRawCliFlowPaths({ flowPaths: ["a", "b"], flowPath: "legacy" })).toEqual([
      "a",
      "b",
    ]);
    expect(resolveRawCliFlowPaths({ flowPath: "legacy" })).toEqual(["legacy"]);
    expect(resolveRawCliFlowPaths({})).toEqual([]);
    expect(resolveReporterNames(" json:out.json ", ["junit"])).toBe(" json:out.json ");
    expect(resolveReporterNames("  ", ["junit", "html"])).toBe("junit,html");
    expect(resolveReporterNames(undefined, undefined)).toBe("console");
  });

  test("applies replay cache overrides while preserving unrelated settings", () => {
    const strictConfig: ProvConfig = { replayCache: { mode: "off", dir: "old" } };
    applyReplayCacheOverrides(strictConfig, options({ strictCache: true }));
    expect(strictConfig.replayCache).toEqual({ mode: "strict", dir: "old" });

    const refreshConfig: ProvConfig = { replayCache: { mode: "read-write", dir: "old" } };
    applyReplayCacheOverrides(refreshConfig, options({ noCache: true, cacheDir: "new" }));
    expect(refreshConfig.replayCache).toEqual({ mode: "refresh", dir: "new" });

    const untouched: ProvConfig = { replayCache: { mode: "strict" } };
    applyReplayCacheOverrides(untouched, options());
    expect(untouched.replayCache).toEqual({ mode: "strict" });
  });

  test("redacts failures deeply and skip reasons only when requested", () => {
    const redactor = { redact: (text: string) => text.replaceAll("secret", "***") };
    const failure: TestResult = {
      ...result("failed", "failure"),
      error: {
        message: "secret message",
        stack: "secret stack",
        suggestion: "secret suggestion",
        category: "unknown",
      },
    };
    const redacted = createResultRedactor(redactor)(failure);
    expect(redacted.error).toEqual({
      message: "*** message",
      stack: "*** stack",
      suggestion: "*** suggestion",
      category: "unknown",
    });
    expect(failure.error?.message).toBe("secret message");

    const skipped: TestResult = { ...result("skipped", "skip"), skipReason: "secret reason" };
    expect(createResultRedactor(redactor)(skipped)).toBe(skipped);
    expect(createResultRedactor(redactor, true)(skipped).skipReason).toBe("*** reason");
  });

  test("builds exact scheduling claims for queued flow names", () => {
    const flows = [
      flow("plain", {}),
      flow("exclusive", { exclusive: true, locks: ["db"] }),
      flow("tagged", { tags: ["@serial"], locks: ["file"] }),
    ];
    const claimOf = queueClaimOf(
      flows,
      { exclusiveTags: ["serial"], locks: { serial: ["tag-lock"] } },
      [{ key: "project", max: 2 }],
    );
    expect(claimOf(["plain", "exclusive", "tagged", "missing"])).toEqual({
      exclusive: true,
      locks: ["db", "file", "tag-lock"],
      slots: [{ key: "project", max: 2 }],
    });
    expect(claimOf(["missing"])).toEqual({ slots: [{ key: "project", max: 2 }] });
  });

  test("resolves worker process pools only for valid non-conflicting multi-process runs", () => {
    const pool = resolveProcessPool(options({ workers: 5 }), {
      defaults: { maxWorkersPerProcess: 2 },
    });
    expect(pool?.plan).toEqual({
      totalWorkers: 5,
      maxWorkersPerProcess: 2,
      processCount: 3,
      workersPerProcess: [2, 2, 1],
    });
    expect(pool?.requestedWorkers).toBe(5);
    expect(typeof pool?.cliEntrypoint).toBe("string");

    expect(
      resolveProcessPool(options({ workers: 2 }), { defaults: { maxWorkersPerProcess: 8 } }),
    ).toBeNull();
    expect(
      resolveProcessPool(options({ workers: 5, shard: { current: 1, total: 2 } }), {}),
    ).toBeNull();
    expect(resolveProcessPool(options({ workers: 5, watch: true }), {})).toBeNull();
    expect(resolveProcessPool(options({ workers: 5, device: "one" }), {})).toBeNull();
  });
});
