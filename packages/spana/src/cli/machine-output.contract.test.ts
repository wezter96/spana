import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../core/type-guards.js";

const cliEntry = resolve(import.meta.dirname, "index.ts");

interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], cwd: string): Promise<CliResult> {
  return new Promise((finish, reject) => {
    const child = spawn("bun", [cliEntry, ...args], { cwd });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    const maxBuffer = 8 * 1024 * 1024;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`spana ${args.join(" ")} timed out`));
    }, 30_000);
    const append = (chunk: Buffer, target: "stdout" | "stderr") => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBuffer) {
        child.kill("SIGKILL");
        reject(new Error(`spana ${args.join(" ")} exceeded maxBuffer`));
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      finish({ status, stdout, stderr });
    });
  });
}

function parseMachineStdout(result: CliResult): Record<string, unknown> {
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isRecord(parsed)) throw new Error("Expected machine output to be a JSON object");
  return parsed;
}

function expectEnvelope(envelope: Record<string, unknown>, command: string): void {
  expect(envelope["schemaVersion"]).toBe(1);
  expect(envelope["command"]).toBe(command);
  expect(typeof envelope["success"]).toBe("boolean");
}

function expectStructuredFailure(envelope: Record<string, unknown>, command: string): void {
  expectEnvelope(envelope, command);
  expect(envelope["success"]).toBe(false);
  const error = envelope["error"];
  if (!isRecord(error))
    throw new Error(`Expected ${command} failure output to include an error object`);
  expect(typeof error["errorCode"]).toBe("string");
  expect(String(error["errorCode"])).not.toBe("");
  expect(typeof error["message"]).toBe("string");
  expect(typeof error["suggestedFix"]).toBe("string");
  expect(String(error["suggestedFix"])).not.toBe("");
  expect(typeof error["docsUrl"]).toBe("string");
  expect(String(error["docsUrl"])).toMatch(/^https:\/\/wezter96\.github\.io\/spana\//);
}

describe("--json machine output contracts", () => {
  let workDir = "";
  let validConfig = "";
  let badEnvConfig = "";
  const results = new Map<string, CliResult>();

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "spana-machine-contract-"));
    const flowsDir = join(workDir, "flows");
    const invalidFlowsDir = join(workDir, "invalid-flows");
    mkdirSync(flowsDir, { recursive: true });
    mkdirSync(invalidFlowsDir, { recursive: true });
    writeFileSync(
      join(flowsDir, "valid.flow.ts"),
      'export default { name: "Valid flow", fn: async () => {}, config: { platforms: ["web"] } };\n',
    );
    writeFileSync(join(invalidFlowsDir, "invalid.flow.ts"), "export default { bad: true };\n");
    writeFileSync(join(workDir, "spana.config.ts"), "export default {};\n");
    // Force a missing binary even on development hosts with every browser installed.
    writeFileSync(
      join(workDir, "badenv.config.ts"),
      'export default { apps: { electron: { executablePath: "./missing-electron" } } };\n',
    );
    validConfig = join(workDir, "spana.config.ts");
    badEnvConfig = join(workDir, "badenv.config.ts");

    const cases: Array<readonly [string, readonly string[]]> = [
      ["migrate-success", ["migrate", "--dry-run", "--json"]],
      ["migrate-failure", ["migrate", "--from", "unknown", "--json"]],
      ["fuzz-failure", ["fuzz", "--steps", "-1", "--json"]],
      ["devices", ["devices", "--json"]],
      ["validate-success", ["validate", flowsDir, "--json"]],
      ["validate-failure", ["validate", invalidFlowsDir, "--json"]],
      ["validate-config-success", ["validate-config", "--config", validConfig, "--json"]],
      ["validate-config-failure", ["validate-config", "--config", "missing.config.ts", "--json"]],
      // WASM has no interactive session. A connected emulator must not turn these into successes.
      ["selectors-failure", ["selectors", "--platform", "wasm", "--json"]],
      ["hierarchy-failure", ["hierarchy", "--platform", "wasm", "--json"]],
      ["doctor-failure", ["doctor", "--config", badEnvConfig, "--platform", "electron", "--json"]],
    ];
    for (const [name, args] of cases) {
      results.set(name, await runCli(args, workDir));
    }
  }, 120_000);

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("migrate emits a versioned report and structured argument errors", () => {
    const success = results.get("migrate-success");
    const failure = results.get("migrate-failure");
    if (!success || !failure) throw new Error("missing migration results");
    expect(success.status).toBe(0);
    const report = parseMachineStdout(success);
    expectEnvelope(report, "migrate");
    expect(report).toMatchObject({
      success: true,
      data: { dryRun: true, files: [], flowsConverted: 0 },
    });
    expect(failure.status).toBe(1);
    expectStructuredFailure(parseMachineStdout(failure), "migrate");
  });

  test("fuzz emits structured argument failure envelope", () => {
    const failure = results.get("fuzz-failure");
    if (!failure) throw new Error("missing fuzz-failure result");
    expect(failure.status).toBe(1);
    expectStructuredFailure(parseMachineStdout(failure), "fuzz");
  });

  test("devices emits a versioned success envelope as JSON-only stdout", () => {
    const result = results.get("devices");
    if (!result) throw new Error("missing devices result");
    expect(result.status).toBe(0);
    const envelope = parseMachineStdout(result);
    expectEnvelope(envelope, "devices");
    expect(envelope["success"]).toBe(true);
    const data = envelope["data"];
    if (!isRecord(data)) throw new Error("Expected devices data");
    const devices = data["devices"];
    if (!Array.isArray(devices)) throw new Error("Expected devices array");
    expect(data["count"]).toBe(devices.length);
  });

  test("validate emits success and failure envelopes as JSON-only stdout", () => {
    const successResult = results.get("validate-success");
    const failureResult = results.get("validate-failure");
    if (!successResult || !failureResult) throw new Error("missing validate results");

    expect(successResult.status).toBe(0);
    const success = parseMachineStdout(successResult);
    expectEnvelope(success, "validate");
    expect(success["success"]).toBe(true);
    const successData = success["data"];
    if (!isRecord(successData)) throw new Error("Expected validate success data");
    expect(successData["valid"]).toBe(true);
    expect(successData["errorCount"]).toBe(0);

    expect(failureResult.status).toBe(1);
    const failure = parseMachineStdout(failureResult);
    expectStructuredFailure(failure, "validate");
    const error = failure["error"];
    if (!isRecord(error)) throw new Error("Expected validate error");
    expect(error["errorCode"]).toBe("VALIDATION_FAILED");
    const failureData = failure["data"];
    if (!isRecord(failureData)) throw new Error("Expected validate failure data");
    expect(failureData["valid"]).toBe(false);
    expect(failureData["errorCount"]).toBe(1);
  });

  test("validate-config emits success and structured failure envelopes", () => {
    const successResult = results.get("validate-config-success");
    const failureResult = results.get("validate-config-failure");
    if (!successResult || !failureResult) throw new Error("missing validate-config results");

    expect(successResult.status).toBe(0);
    const success = parseMachineStdout(successResult);
    expectEnvelope(success, "validate-config");
    expect(success["success"]).toBe(true);

    expect(failureResult.status).toBe(1);
    const failure = parseMachineStdout(failureResult);
    expectStructuredFailure(failure, "validate-config");
    const error = failure["error"];
    if (!isRecord(error)) throw new Error("Expected validate-config error");
    expect(error["errorCode"]).toBe("CONFIG_ERROR");
  });

  test.each(["selectors", "hierarchy"])(
    "%s connection failures are structured JSON-only errors",
    (command) => {
      const result = results.get(`${command}-failure`);
      if (!result) throw new Error(`missing ${command} result`);
      expect(result.status).toBe(1);
      const envelope = parseMachineStdout(result);
      expectStructuredFailure(envelope, command);
      const error = envelope["error"];
      if (!isRecord(error)) throw new Error(`Expected ${command} error`);
      expect(error["errorCode"]).toBe("SESSION_CONNECT_FAILED");
    },
  );

  test("doctor check failures are structured but retain the diagnostic report", () => {
    const result = results.get("doctor-failure");
    if (!result) throw new Error("missing doctor result");
    expect(result.status).toBe(1);
    const envelope = parseMachineStdout(result);
    expectStructuredFailure(envelope, "doctor");
    const error = envelope["error"];
    if (!isRecord(error)) throw new Error("Expected doctor error");
    expect(error["errorCode"]).toBe("DOCTOR_CHECKS_FAILED");
    const data = envelope["data"];
    if (!isRecord(data)) throw new Error("Expected doctor failure data");
    expect(data["allGood"]).toBe(false);
    expect(Array.isArray(data["checks"])).toBe(true);
  });
});
