import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { resolve } from "node:path";
import { isRecord } from "../core/type-guards.js";
import { exportFuzzTraceToFlow } from "../fuzz/export-flow.js";
import { parseFuzzArgs } from "./fuzz-command.js";

const cliEntry = resolve(import.meta.dirname, "index.ts");

function runCli(...args: string[]): SpawnSyncReturns<string> {
  return spawnSync("bun", [cliEntry, ...args], { encoding: "utf8" });
}

describe("spana fuzz CLI", () => {
  let helpOutput: SpawnSyncReturns<string>;
  let badOutput: SpawnSyncReturns<string>;

  beforeAll(() => {
    helpOutput = runCli("fuzz", "--help");
    badOutput = runCli("fuzz", "--steps", "-1", "--json");
  });

  test("parses flags cleanly including repeatable origins and engine override", () => {
    const parsed = parseFuzzArgs([
      "specs/app.fuzz.ts",
      "--url",
      "http://127.0.0.1:3000",
      "--steps",
      "250",
      "--duration",
      "10000",
      "--seed",
      "42",
      "--no-shrink",
      "--allow-origin",
      "http://127.0.0.1:3000",
      "--allow-origin",
      "http://localhost:3000",
      "--allow-console-errors",
      "--engine",
      "blood-browser",
      "--device",
      "device-1",
      "--output-dir",
      "artifacts/fuzz",
      "--config",
      "spana.config.ts",
      "--headed",
      "--export-flow",
      "flows/repro.flow.ts",
      "--json",
    ]);

    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.specPath).toBe("specs/app.fuzz.ts");
    expect(parsed.steps).toBe(250);
    expect(parsed.durationMs).toBe(10_000);
    expect(parsed.seed).toBe(42);
    expect(parsed.shrink).toBe(false);
    expect(parsed.allowedOrigins).toEqual(["http://127.0.0.1:3000", "http://localhost:3000"]);
    expect(parsed.allowConsoleErrors).toBe(true);
    expect(parsed.engine).toBe("blood-browser");
    expect(parsed.device).toBe("device-1");
    expect(parsed.outputDir).toBe("artifacts/fuzz");
    expect(parsed.configPath).toBe("spana.config.ts");
    expect(parsed.headed).toBe(true);
    expect(parsed.exportFlowPath).toBe("flows/repro.flow.ts");
    expect(parsed.json).toBe(true);
    expect(parsed.help).toBe(false);
  });

  test("rejects invalid steps, seed, platform, and unknown options", () => {
    expect("error" in parseFuzzArgs(["--steps", "-1"])).toBe(true);
    expect("error" in parseFuzzArgs(["--seed", "abc"])).toBe(true);
    expect("error" in parseFuzzArgs(["--platform", "wasm"])).toBe(true);
    expect("error" in parseFuzzArgs(["--bogus"])).toBe(true);
    expect("error" in parseFuzzArgs(["a.fuzz.ts", "b.fuzz.ts"])).toBe(true);
  });

  test("rejects out-of-range seeds instead of silently coercing them", () => {
    expect("error" in parseFuzzArgs(["--seed", "4294967296"])).toBe(true);
    const max = parseFuzzArgs(["--seed", "4294967295"]);
    expect(max).toMatchObject({ seed: 4294967295 });
  });

  test("does not consume another option as a string flag value", () => {
    for (const flag of [
      "--url",
      "--device",
      "--allow-origin",
      "--export-flow",
      "--output-dir",
      "--config",
    ]) {
      for (const value of ["--json", "-h"]) {
        expect("error" in parseFuzzArgs([flag, value])).toBe(true);
      }
    }
  });

  test("validates absolute start URLs and canonical origins", () => {
    expect("error" in parseFuzzArgs(["--url", "not-a-url"])).toBe(true);
    expect("error" in parseFuzzArgs(["--allow-origin", "http://example.test/path"])).toBe(true);
    expect("error" in parseFuzzArgs(["--url", "http://example.test"])).toBe(false);
    expect("error" in parseFuzzArgs(["--allow-origin", "http://example.test"])).toBe(false);
  });

  test("escapes control characters in argument errors", () => {
    const unknown = parseFuzzArgs(["--bogus\u001b[31m"]);
    expect(unknown).toEqual({
      error: `Unknown option ${JSON.stringify("--bogus\u001b[31m")}`,
      json: false,
    });
    const extra = parseFuzzArgs(["a.fuzz.ts", "b\n.fuzz.ts"]);
    expect(extra).toEqual({
      error: `Unexpected extra argument ${JSON.stringify("b\n.fuzz.ts")}`,
      json: false,
    });
  });

  test("empty and sparse argument lists produce exact defaults", () => {
    const defaults = {
      platform: "web" as const,
      steps: 100,
      durationMs: 30000,
      shrink: true,
      shrinkTimeoutMs: 30000,
      allowedOrigins: [],
      allowConsoleErrors: false,
      headed: false,
      json: false,
      help: false,
    };
    expect(parseFuzzArgs([])).toEqual(defaults);
    expect(parseFuzzArgs(Array.from({ length: 1 }))).toEqual(defaults);
  });

  test("short help and exact missing-value errors are explicit", () => {
    expect(parseFuzzArgs(["-h"])).toMatchObject({ help: true });
    expect(parseFuzzArgs(["--device"])).toEqual({ error: "--device requires an ID", json: false });
    expect(parseFuzzArgs(["--output-dir"])).toEqual({
      error: "--output-dir requires a directory path",
      json: false,
    });
    expect(parseFuzzArgs(["--config"])).toEqual({
      error: "--config requires a path",
      json: false,
    });
  });

  test("numeric flags enforce exact integer ranges and missing values", () => {
    for (const flag of ["--steps", "--duration", "--seed", "--shrink-timeout"]) {
      expect(parseFuzzArgs([flag])).toEqual({
        error: `${flag} requires a ${flag === "--seed" ? "32-bit non-negative" : "positive"} integer`,
        json: false,
      });
    }
    for (const invalid of ["", "1.5", "9007199254740992"]) {
      expect("error" in parseFuzzArgs(["--steps", invalid])).toBe(true);
    }
    expect("error" in parseFuzzArgs(["--steps", "0"])).toBe(true);
    expect(parseFuzzArgs(["--steps", "9007199254740991"])).toMatchObject({
      steps: 9007199254740991,
    });
    expect(parseFuzzArgs(["--seed", "0"])).toMatchObject({ seed: 0 });
  });

  test("rejects unknown short options rather than treating them as specs", () => {
    expect(parseFuzzArgs(["-x"])).toEqual({ error: 'Unknown option "-x"', json: false });
    expect(parseFuzzArgs(["--json", "-x"])).toEqual({ error: 'Unknown option "-x"', json: true });
  });

  test("reports exact platform and engine validation contracts", () => {
    expect(parseFuzzArgs(["--platform"])).toEqual({
      error: "--platform must be web, android, or ios",
      json: false,
    });
    expect(parseFuzzArgs(["--platform", "Web"])).toEqual({
      error: "--platform must be web, android, or ios",
      json: false,
    });
    expect(parseFuzzArgs(["--engine"])).toEqual({
      error: "--engine must be cdp, blood-browser, or playwright",
      json: false,
    });
    for (const platform of ["web", "android", "ios"] as const) {
      expect(parseFuzzArgs(["--platform", platform])).toMatchObject({ platform });
    }
    for (const engine of ["cdp", "blood-browser", "playwright"] as const) {
      expect(parseFuzzArgs(["--engine", engine])).toMatchObject({ engine });
    }
  });

  test("scalar flags use the last value and boolean flags round-trip", () => {
    const parsed = parseFuzzArgs([
      "--steps",
      "10",
      "--steps",
      "20",
      "--no-shrink",
      "--shrink",
      "--help",
    ]);
    expect(parsed).toMatchObject({ steps: 20, shrink: true, help: true });
  });

  test("supports --help and structured --json errors", () => {
    expect(helpOutput.status).toBe(0);
    expect(helpOutput.stdout).toContain("Usage: spana fuzz");

    expect(badOutput.status).toBe(1);
    const json: unknown = JSON.parse(badOutput.stdout);
    expect(isRecord(json)).toBe(true);
    if (!isRecord(json)) return;
    expect(json["schemaVersion"]).toBe(1);
    expect(json["command"]).toBe("fuzz");
    expect(json["success"]).toBe(false);
    expect(json["error"]).toMatchObject({
      errorCode: "FUZZ_INVALID_ARGS",
      message: "--steps requires a positive integer",
      docsUrl: "https://wezter96.github.io/spana/guides/property-fuzzing/",
    });
  });

  test("exportFuzzTraceToFlow emits runnable TypeScript with provenance comments", () => {
    const code = exportFuzzTraceToFlow({
      seed: 99,
      platform: "web",
      startUrl: "http://127.0.0.1:3000",
      propertyName: "no-uncaught-page-errors",
      reason: "TypeError: boom",
      originalSteps: 18,
      actions: [
        { kind: "fill", selector: { testID: "search" }, value: "åäö 🚀" },
        { kind: "tap", selector: { testID: "apply" } },
      ],
    });

    expect(code).toContain("// Seed: 99");
    expect(code).toContain("// Steps: 2 (shrunk from 18)");
    expect(code).toContain('import { flow } from "spana-test";');
    expect(code).toContain('await app.openLink("http://127.0.0.1:3000");');
    expect(code).toContain('await app.fill({"testID":"search"}, "åäö 🚀");');
    expect(code).toContain('await app.tap({"testID":"apply"});');
    expect(code).toContain("app.getJSErrors()");
  });
});
