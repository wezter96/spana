import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  resolveExecutionContext,
  resolveOptionsWithDefaultWorkers,
  resolveProcessPool,
  parseNumericCliOption,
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

const controlledEnvKeys = [
  "SPANA_OUTPUT_DIR",
  "SPANA_STUDIO_OUTPUT",
  "SPANA_STUDIO_SHOTS",
  "SPANA_STUDIO_STEPS",
  "SPANA_STUDIO_VIDEO",
  "SPANA_WARM_SCOPE",
  "SPANA_FTLC",
  "SPANA_WORKER_PROCESS",
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempRoots: string[] = [];

function setEnv(key: (typeof controlledEnvKeys)[number], value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "spana-command-types-"));
  tempRoots.push(root);
  return root;
}

function writeConfig(root: string, source = "export default {};\n"): void {
  writeFileSync(join(root, "spana.config.ts"), source);
}

type ExecutionContextResult = Awaited<ReturnType<typeof resolveExecutionContext>>;

function requireContext(
  contextResult: ExecutionContextResult,
): Extract<ExecutionContextResult, { ok: true }> {
  if (!contextResult.ok) throw new Error("Execution context unexpectedly failed");
  return contextResult;
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

    const firstDuplicate = flow("dup", { locks: ["first"] });
    const secondDuplicate = flow("dup", { locks: ["second"] });
    expect(queueClaimOf([firstDuplicate, secondDuplicate], undefined)(["dup", "dup"])).toEqual({
      locks: ["first", "second"],
    });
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

  test("parses numeric CLI options without accepting blank strings as zero", () => {
    expect(parseNumericCliOption(" 4 ")).toBe(4);
    expect(parseNumericCliOption("")).toBeNaN();
    expect(parseNumericCliOption("   ")).toBeNaN();
    expect(parseNumericCliOption("1.5")).toBe(1.5);
    expect(parseNumericCliOption("Infinity")).toBe(Number.POSITIVE_INFINITY);
    expect(parseNumericCliOption("not-a-number")).toBeNaN();
  });

  test("rejects every invalid numeric and conflicting option boundary exactly", () => {
    const invalidNumeric: Array<readonly [Partial<TestCommandOptions>, string]> = [
      [{ workers: 0 }, "Invalid --workers value. Use a positive integer."],
      [{ workers: Number.NaN }, "Invalid --workers value. Use a positive integer."],
      [{ workers: Number.POSITIVE_INFINITY }, "Invalid --workers value. Use a positive integer."],
      [{ retries: -1 }, "Invalid --retries value. Use a non-negative integer."],
      [{ retries: 0.5 }, "Invalid --retries value. Use a non-negative integer."],
      [{ processes: 0 }, "Invalid --processes value. Use a positive integer."],
      [
        { maxContextsPerBrowser: 1.5 },
        "Invalid --max-contexts-per-browser value. Use a positive integer.",
      ],
      [{ bail: 0 }, "Invalid bail config. Use a positive integer."],
    ];
    for (const [overrides, message] of invalidNumeric) {
      expect(validateOptions(options(overrides))).toBe(message);
    }

    expect(validateOptions(options({ retries: 0 }))).toBeNull();
    expect(validateOptions(options({ workers: 1, processes: 1, bail: 1 }))).toBeNull();
    expect(validateOptions(options({ shard: { current: 1, total: 1 } }))).toBeNull();
    expect(validateOptions(options({ devices: ["one"], device: "one" }))).toBe(
      "Cannot use --devices with --device. Use --devices for multi-device selection.",
    );
    expect(validateOptions(options({ device: "one", workers: 2 }))).toBe(
      "Cannot use --workers with --device. --device targets a single device.",
    );
    expect(validateOptions(options({ watch: true, validateConfigOnly: true }))).toBe(
      "Cannot use --watch with --validate-config.",
    );
  });

  test("resolves execution context config-relative paths and exact CLI override semantics", async () => {
    const root = tempRoot();
    writeConfig(
      root,
      `export default {
        artifacts: { outputDir: "artifacts" },
        execution: { web: { networkCassette: { mode: "auto", match: "**/api/**", dir: "cassettes" } } },
        replayCache: { dir: "cache" },
      };\n`,
    );
    setEnv("SPANA_WARM_SCOPE", "flow");

    const context = requireContext(
      await resolveExecutionContext(
        options({
          cwd: root,
          browser: "firefox",
          headed: true,
          maxContextsPerBrowser: 3,
          virtualClock: true,
          filmstrip: true,
          resultCache: false,
          ftlc: true,
          profile: true,
          strictCache: true,
          cacheDir: "cli-cache",
        }),
      ),
    );

    expect(context.context.configDir).toBe(root);
    expect(context.context.executionMode).toBe("local");
    expect(context.context.config.artifacts?.outputDir).toBe(join(root, "artifacts"));
    expect(context.context.config.execution?.web?.networkCassette?.dir).toBe(
      join(root, "cassettes"),
    );
    expect(context.context.config.execution?.web).toMatchObject({
      browser: "firefox",
      headless: false,
      maxContextsPerBrowser: 3,
      warmBrowserScope: "flow",
    });
    expect(context.context.config.defaults?.virtualClock).toBe(true);
    expect(context.context.config.artifacts?.stepFrames?.enabled).toBe(true);
    expect(context.context.config.execution?.resultCache?.enabled).toBe(false);
    expect(context.context.config.execution?.ftlc?.enabled).toBe(true);
    expect(context.context.config.profiling?.enabled).toBe(true);
    expect(context.context.config.replayCache).toEqual({ dir: "cli-cache", mode: "strict" });
  });

  test("applies environment artifact and FTLC overrides exactly", async () => {
    const root = tempRoot();
    writeConfig(root);
    setEnv("SPANA_OUTPUT_DIR", join(root, "env-output"));
    setEnv("SPANA_FTLC", "0");

    const environment = requireContext(await resolveExecutionContext(options({ cwd: root })));
    expect(environment.context.config.artifacts?.outputDir).toBe(join(root, "env-output"));
    expect(environment.context.config.execution?.ftlc?.enabled).toBe(false);

    setEnv("SPANA_OUTPUT_DIR", undefined);
    setEnv("SPANA_STUDIO_OUTPUT", join(root, "studio-output"));
    setEnv("SPANA_STUDIO_SHOTS", "1");
    setEnv("SPANA_STUDIO_STEPS", "1");
    setEnv("SPANA_STUDIO_VIDEO", "1");
    const studio = requireContext(await resolveExecutionContext(options({ cwd: root })));
    expect(studio.context.config.artifacts).toMatchObject({
      outputDir: join(root, "studio-output"),
      captureOnSuccess: true,
      captureOnFailure: true,
      screenshot: true,
      captureSteps: true,
      video: "on",
    });
  });

  test("validate-config mode distinguishes missing and valid config files", async () => {
    const missingRoot = tempRoot();
    const missing = await resolveExecutionContext(
      options({ cwd: missingRoot, validateConfigOnly: true }),
    );
    expect(missing).toEqual({ ok: false, success: false });

    const validRoot = tempRoot();
    writeConfig(validRoot);
    const valid = await resolveExecutionContext(
      options({ cwd: validRoot, validateConfigOnly: true }),
    );
    expect(valid).toEqual({ ok: false, success: true });
  });

  test("rejects malformed, primitive, and array caps JSON before Appium resolution", async () => {
    const root = tempRoot();
    writeConfig(root);
    for (const capsJson of ["{bad", "null", "[]", "42", '"text"']) {
      const invalid = await resolveExecutionContext(options({ cwd: root, capsJson }));
      expect(invalid).toEqual({ ok: false, success: false });
    }

    const valid = requireContext(
      await resolveExecutionContext(options({ cwd: root, capsJson: '{"deviceName":"one"}' })),
    );
    expect(valid.context.executionMode).toBe("local");
  });

  test("validates Appium server and device selection contracts", async () => {
    const root = tempRoot();
    writeConfig(root);
    const missingServer = await resolveExecutionContext(options({ cwd: root, driver: "appium" }));
    expect(missingServer).toEqual({ ok: false, success: false });

    const withDevice = await resolveExecutionContext(
      options({ cwd: root, driver: "appium", appiumUrl: "http://127.0.0.1:4723", device: "one" }),
    );
    expect(withDevice).toEqual({ ok: false, success: false });

    const valid = requireContext(
      await resolveExecutionContext(
        options({ cwd: root, driver: "appium", appiumUrl: "http://127.0.0.1:4723" }),
      ),
    );
    expect(valid.context.executionMode).toBe("appium");
  });

  test("resolves default workers without overriding explicit or device-targeted choices", () => {
    const explicit = options({ workers: 5 });
    expect(resolveOptionsWithDefaultWorkers(explicit, {}, "local")).toBe(explicit);

    expect(
      resolveOptionsWithDefaultWorkers(options(), { defaults: { workers: 3 } }, "local").workers,
    ).toBe(3);
    expect(
      resolveOptionsWithDefaultWorkers(options(), { platforms: ["android"] }, "local").workers,
    ).toBeUndefined();
    expect(
      resolveOptionsWithDefaultWorkers(
        options({ device: "one" }),
        { defaults: { workers: 3 } },
        "local",
      ).workers,
    ).toBeUndefined();
  });

  test("resolves process pools from CLI or config process counts and honors worker isolation", () => {
    const cliPool = resolveProcessPool(options({ processes: 3 }), {});
    expect(cliPool?.requestedWorkers).toBe(3);
    expect(cliPool?.plan.processCount).toBe(3);

    const configPool = resolveProcessPool(options(), { defaults: { processes: 2 } });
    expect(configPool?.requestedWorkers).toBe(2);
    expect(configPool?.plan.processCount).toBe(2);

    expect(resolveProcessPool(options({ processes: 2, validateConfigOnly: true }), {})).toBeNull();
    setEnv("SPANA_WORKER_PROCESS", "1");
    expect(resolveProcessPool(options({ processes: 2 }), {})).toBeNull();
  });
});
