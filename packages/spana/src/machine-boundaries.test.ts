import { describe, expect, test } from "bun:test";
import {
  buildDocsUrl,
  createMachineFailure,
  createMachineSuccess,
  printMachinePayload,
} from "./machine.js";

describe("machine payload contracts", () => {
  test("success payloads carry schema version, command, and data", () => {
    const out = createMachineSuccess("doctor", { ok: true });
    expect(out.schemaVersion).toBe(1);
    expect(out.command).toBe("doctor");
    expect(out.success).toBe(true);
    expect(out.data).toEqual({ ok: true });
    expect(out.error).toBe(undefined);
  });

  test("failure payloads omit data entirely when none is given", () => {
    const out = createMachineFailure("test", { errorCode: "E_FAIL", message: "boom" });
    expect(out.success).toBe(false);
    expect(out.error).toEqual({ errorCode: "E_FAIL", message: "boom" });
    expect("data" in out).toBe(false);
  });

  test("failure payloads include data when given", () => {
    const out = createMachineFailure(
      "test",
      { errorCode: "E_FAIL", message: "boom" },
      { partial: 1 },
    );
    expect("data" in out).toBe(true);
    expect(out.data).toEqual({ partial: 1 });
  });

  test("optional error fields are absent unless provided", () => {
    const out = createMachineFailure("test", { errorCode: "E", message: "m" });
    expect("suggestedFix" in (out.error ?? {})).toBe(false);
    expect("docsUrl" in (out.error ?? {})).toBe(false);
  });

  test("error fields pass through when provided", () => {
    const out = createMachineFailure("test", {
      errorCode: "E",
      message: "m",
      suggestedFix: "fix it",
      docsUrl: "https://x",
    });
    expect(out.error?.suggestedFix).toBe("fix it");
    expect(out.error?.docsUrl).toBe("https://x");
  });

  test("docs urls are rooted at the public docs origin", () => {
    expect(buildDocsUrl("/cli/test")).toBe("https://wezter96.github.io/spana/cli/test");
  });

  test("compact printing is a single json line", () => {
    const lines: string[] = [];
    printMachinePayload(createMachineSuccess("c", { a: 1 }), undefined, (line) => {
      lines.push(line);
    });
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain("\n");
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      schemaVersion: 1,
      command: "c",
      success: true,
      data: { a: 1 },
    });
  });

  test("pretty printing indents with two spaces", () => {
    const lines: string[] = [];
    printMachinePayload(createMachineSuccess("c", { a: 1 }), true, (line) => {
      lines.push(line);
    });
    expect(lines[0]).toContain('\n  "schemaVersion": 1');
    expect(JSON.parse(lines[0] ?? "")["success"]).toBe(true);
  });

  test("success payloads are json-safe across key orders", () => {
    const out = createMachineSuccess("c", {});
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
});
