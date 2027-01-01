import { describe, expect, it, spyOn } from "bun:test";
import type { FlowDefinition } from "../api/flow.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { EngineConfig, TestResult } from "./engine.js";
import {
  executeFlowSafely,
  missingResults,
  notifySafely,
  warnMissing,
} from "./result-invariant.js";
import { uncheckedCast } from "./unchecked-generic.js";

function syntheticResult(name: string): TestResult {
  return {
    name,
    platform: "web",
    status: "failed",
    durationMs: 0,
  };
}

describe("result invariant adversarial contracts", () => {
  it("preserves annotations on synthetic missing-flow failures", () => {
    const flow: Pick<FlowDefinition, "name" | "config"> = {
      name: "annotated",
      config: { annotations: [{ type: "issue", description: "BOL-123" }] },
    };
    const missing = missingResults([{ flow, platform: "web" }], [], () => "worker stopped");
    expect(missing[0]?.annotations).toEqual([{ type: "issue", description: "BOL-123" }]);
    expect(missing[0]?.error?.suggestion).toContain("rerun the flow on its own");
  });

  it("serializes non-Error object engine escapes instead of losing their payload", async () => {
    const result = await executeFlowSafely(
      { name: "checkout", config: {}, fn: async () => {} },
      uncheckedCast<RawDriverService>({}),
      uncheckedCast<EngineConfig>({ platform: "web" }),
      async () => {
        throw { message: "artifact recorder exploded", code: 42 };
      },
    );
    expect(result.error?.message).toContain("artifact recorder exploded");
    expect(result.error?.message).toContain("42");
  });

  it("quotes terminal control characters in missing-flow warnings", () => {
    const warn = spyOn(console, "warn");
    try {
      warnMissing("run", [syntheticResult('bad\u001b[31m\n"name')]);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).not.toContain("\u001b");
      expect(message).toContain("\\u001b");
      expect(message).toContain("\\n");
      expect(message).toContain('\\"name');
    } finally {
      warn.mockRestore();
    }
  });

  it("reports callback failure payloads and does not warn when nothing is missing", () => {
    const warn = spyOn(console, "warn");
    try {
      warnMissing("run", []);
      expect(warn.mock.calls).toHaveLength(0);
      notifySafely("json-reporter", () => {
        throw { message: "disk full", code: "ENOSPC" };
      });
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain("spana: json-reporter threw and was ignored:");
      expect(message).toContain("disk full");
      expect(message).toContain("ENOSPC");
    } finally {
      warn.mockRestore();
    }
  });

  it("truncates missing-flow warning names only after five entries", () => {
    const warn = spyOn(console, "warn");
    try {
      warnMissing(
        "run",
        Array.from({ length: 6 }, (_, index) => syntheticResult(`f${index}`)),
      );
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('"f4"');
      expect(message).not.toContain('"f5"');
      expect(message).toContain(", ...");
    } finally {
      warn.mockRestore();
    }
  });
});
