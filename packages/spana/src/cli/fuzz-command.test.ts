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
    expect(parsed.exportFlowPath).toBe("flows/repro.flow.ts");
    expect(parsed.json).toBe(true);
  });

  test("rejects invalid steps, seed, platform, and unknown options", () => {
    expect("error" in parseFuzzArgs(["--steps", "-1"])).toBe(true);
    expect("error" in parseFuzzArgs(["--seed", "abc"])).toBe(true);
    expect("error" in parseFuzzArgs(["--platform", "wasm"])).toBe(true);
    expect("error" in parseFuzzArgs(["--bogus"])).toBe(true);
    expect("error" in parseFuzzArgs(["a.fuzz.ts", "b.fuzz.ts"])).toBe(true);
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
