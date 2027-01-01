import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAllureReporter } from "./allure.js";
import type { FlowResult, RunSummary } from "./types.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-allure-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});

function result(overrides: Partial<FlowResult> = {}): FlowResult {
  return uncheckedCast<FlowResult>({
    name: "login flow",
    platform: "web",
    status: "passed",
    durationMs: 100,
    attempts: 1,
    ...overrides,
  });
}

function writeOne(dir: string, res: FlowResult): Record<string, unknown> {
  const reporter = createAllureReporter(dir);
  if (res.status === "failed") reporter.onFlowFail?.(res);
  else reporter.onFlowPass?.(res);
  const file = readdirSync(dir).find((f) => f.endsWith("-result.json"));
  expect(file).toBeDefined();
  const parsed: unknown = JSON.parse(readFileSync(join(dir, file ?? ""), "utf8"));
  return uncheckedCast<Record<string, unknown>>(parsed);
}

describe("allure result mapping boundaries", () => {
  test("fullName prefixes the platform; historyId is stable per name+platform", () => {
    const dir = tempDir();
    const first = writeOne(dir, result());
    expect(first["fullName"]).toBe("[web] login flow");
    expect(first["name"]).toBe("login flow");
    expect(first["historyId"]).toMatch(/^[a-f0-9]{32}$/);
    const second = writeOne(tempDir(), result());
    expect(second["historyId"]).toBe(first["historyId"]);
    const other = writeOne(tempDir(), result({ platform: "ios" }));
    expect(other["historyId"]).not.toBe(first["historyId"]);
  });

  test("status mapping: passed/failed/skipped verbatim, anything else broken", () => {
    for (const [input, mapped] of [
      ["passed", "passed"],
      ["failed", "failed"],
      ["skipped", "skipped"],
      ["timeout", "broken"],
    ] as const) {
      const out = writeOne(tempDir(), result({ status: uncheckedCast<never>(input) }));
      expect(out["status"]).toBe(mapped);
    }
  });

  test("flaky results report passed regardless of inner status and carry the flaky tag", () => {
    const out = writeOne(tempDir(), result({ flaky: true, attempts: 3, status: "passed" }));
    expect(out["status"]).toBe("passed");
    const labels = uncheckedCast<Array<{ name: string; value: string }>>(out["labels"]);
    expect(labels).toContainEqual({ name: "tag", value: "flaky" });
    expect(labels).toContainEqual({ name: "suite", value: "web" });
    expect(labels).toContainEqual({ name: "framework", value: "spana" });
  });

  test("non-flaky results carry no flaky tag", () => {
    const out = writeOne(tempDir(), result());
    const labels = uncheckedCast<Array<{ name: string; value: string }>>(out["labels"]);
    expect(labels.some((l) => l.value === "flaky")).toBe(false);
  });

  test("steps chain start/stop times cumulatively from the flow start", () => {
    const out = writeOne(
      tempDir(),
      result({
        durationMs: 30,
        steps: uncheckedCast<never>([
          { command: "tap", durationMs: 10, status: "passed" },
          { command: "fill", durationMs: 20, status: "passed" },
        ]),
      }),
    );
    const steps = uncheckedCast<Array<{ start: number; stop: number }>>(out["steps"]);
    expect(steps[1]?.start).toBe(steps[0]?.stop);
    expect((steps[0]?.stop ?? 0) - (steps[0]?.start ?? 0)).toBe(10);
    expect((steps[1]?.stop ?? 0) - (steps[1]?.start ?? 0)).toBe(20);
  });

  test("step names serialize the selector as JSON only when present", () => {
    const out = writeOne(
      tempDir(),
      result({
        steps: uncheckedCast<never>([
          { command: "tap", selector: { testID: "login" }, durationMs: 1, status: "passed" },
          { command: "wait", durationMs: 1, status: "passed" },
        ]),
      }),
    );
    const steps = uncheckedCast<Array<{ name: string }>>(out["steps"]);
    expect(steps[0]?.name).toBe('tap {"testID":"login"}');
    expect(steps[1]?.name).toBe("wait");
  });

  test("step errors become statusDetails on the step", () => {
    const out = writeOne(
      tempDir(),
      result({
        steps: uncheckedCast<never>([
          { command: "tap", durationMs: 1, status: "failed", error: "boom" },
        ]),
      }),
    );
    const steps = uncheckedCast<Array<{ statusDetails?: { message: string }; status: string }>>(
      out["steps"],
    );
    expect(steps[0]?.statusDetails?.message).toBe("boom");
    expect(steps[0]?.status).toBe("failed");
  });
});

describe("allure statusDetails precedence boundaries", () => {
  test("error beats modifier and flaky; stack becomes trace", () => {
    const out = writeOne(
      tempDir(),
      result({
        status: "failed",
        error: { category: "timeout", message: "wrong", stack: "TRACE" },
        flaky: true,
        modifier: "skip",
      }),
    );
    const details = uncheckedCast<{ message: string; trace?: string }>(out["statusDetails"]);
    expect(details.message).toBe("wrong");
    expect(details.trace).toBe("TRACE");
  });

  test("modifier with skipReason combines; without it uses the modifier alone", () => {
    const withReason = writeOne(
      tempDir(),
      result({ status: "skipped", modifier: "skip", skipReason: "not today" }),
    );
    expect(uncheckedCast<{ message: string }>(withReason["statusDetails"]).message).toBe(
      "skip: not today",
    );
    const bare = writeOne(tempDir(), result({ status: "skipped", modifier: "fixme" }));
    expect(uncheckedCast<{ message: string }>(bare["statusDetails"]).message).toBe("fixme");
  });

  test("flaky pass reports the attempt count", () => {
    const out = writeOne(tempDir(), result({ flaky: true, attempts: 4 }));
    expect(uncheckedCast<{ message: string }>(out["statusDetails"]).message).toBe(
      "Flaky: passed on attempt 4",
    );
  });

  test("plain passes carry no statusDetails key", () => {
    const out = writeOne(tempDir(), result());
    expect("statusDetails" in out).toBe(false);
  });
});

describe("allure attachment boundaries", () => {
  test("missing attachment paths are skipped; existing ones copied with type extension", () => {
    const dir = tempDir();
    const src = join(tempDir(), "shot.png");
    writeFileSync(src, "png-bytes");
    const out = writeOne(
      dir,
      result({
        attachments: uncheckedCast<never>([
          { name: "shot", path: src, contentType: "image/png" },
          { name: "ghost", path: join(tempDir(), "nope.png"), contentType: "image/png" },
        ]),
      }),
    );
    const attachments = uncheckedCast<Array<{ name: string; source: string; type: string }>>(
      out["attachments"],
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.source.endsWith("-attachment.png")).toBe(true);
    expect(readFileSync(join(dir, attachments[0]?.source ?? ""), "utf8")).toBe("png-bytes");
  });

  test("non-image content types fall back to .json extension", () => {
    const dir = tempDir();
    const src = join(tempDir(), "log.txt");
    writeFileSync(src, "log");
    const out = writeOne(
      dir,
      result({
        attachments: uncheckedCast<never>([{ name: "log", path: src, contentType: "text/plain" }]),
      }),
    );
    const attachments = uncheckedCast<Array<{ source: string }>>(out["attachments"]);
    expect(attachments[0]?.source.endsWith("-attachment.json")).toBe(true);
  });

  test("jpeg maps to .jpg", () => {
    const dir = tempDir();
    const src = join(tempDir(), "photo.jpeg");
    writeFileSync(src, "jpeg");
    const out = writeOne(
      dir,
      result({
        attachments: uncheckedCast<never>([
          { name: "photo", path: src, contentType: "image/jpeg" },
        ]),
      }),
    );
    const attachments = uncheckedCast<Array<{ source: string }>>(out["attachments"]);
    expect(attachments[0]?.source.endsWith("-attachment.jpg")).toBe(true);
  });

  test("a11y violation attachments only for failed AccessibilityAudit steps with errors", () => {
    const dir = tempDir();
    const out = writeOne(
      dir,
      result({
        steps: uncheckedCast<never>([
          {
            command: "expectAccessibilityAudit",
            durationMs: 1,
            status: "failed",
            error: "3 violations",
            selector: { testID: "root" },
          },
          { command: "expectAccessibilityAudit", durationMs: 1, status: "passed" },
          { command: "tap", durationMs: 1, status: "failed", error: "other" },
        ]),
      }),
    );
    const attachments = uncheckedCast<Array<{ name: string; type: string; source: string }>>(
      out["attachments"],
    );
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.name).toBe("a11y-violations-expectAccessibilityAudit");
    expect(attachments[0]?.type).toBe("application/json");
    const parsedPayload: unknown = JSON.parse(
      readFileSync(join(dir, attachments[0]?.source ?? ""), "utf8"),
    );
    const payload = uncheckedCast<{ error: string }>(parsedPayload);
    expect(payload.error).toBe("3 violations");
  });

  test("visual diff files copy only *-expected/actual/diff.png suffixes", () => {
    const root = tempDir();
    const dir = join(root, "allure");
    mkdirSync(dir, { recursive: true });
    const spanOutput = join(root, "spana-output");
    const diffDir = join(spanOutput, "login flow-web");
    mkdirSync(diffDir, { recursive: true });
    writeFileSync(join(diffDir, "x-expected.png"), "e");
    writeFileSync(join(diffDir, "x-actual.png"), "a");
    writeFileSync(join(diffDir, "x-diff.png"), "d");
    writeFileSync(join(diffDir, "x-other.png"), "o");
    writeFileSync(join(diffDir, "readme.txt"), "t");
    const out = writeOne(dir, result());
    const attachments = uncheckedCast<Array<{ name: string }>>(out["attachments"]);
    const names = attachments.map((a) => a.name).toSorted((a, b) => (a < b ? -1 : 1));
    expect(names).toEqual(["x-actual.png", "x-diff.png", "x-expected.png"]);
  });
});

describe("allure environment summary boundaries", () => {
  test("onRunComplete writes exact environment properties", () => {
    const dir = tempDir();
    const reporter = createAllureReporter(dir);
    reporter.onRunComplete?.(
      uncheckedCast<RunSummary>({
        platforms: ["web", "ios"],
        total: 5,
        passed: 3,
        failed: 2,
      }),
    );
    const env = readFileSync(join(dir, "environment.properties"), "utf8");
    expect(env).toBe("Platform=web, ios\nFramework=spana\nTotal=5\nPassed=3\nFailed=2");
  });
});
