import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { clearReplayCache, formatCacheInspectTable, inspectReplayCache } from "./cache-command.js";

function writeRecording(dir: string, file: string, value: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function validRecording(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    key: "login-flow-key",
    flowName: "Login Flow",
    platform: "ios",
    goal: "Log in with MFA",
    actions: [{ kind: "tap" }],
    recordedAt: "2026-12-29T12:00:00.000Z",
    verifiedBy: "tap login",
    ...overrides,
  };
}

function cacheModuleUrl(): string {
  const direct = resolve("src/cli/cache-command.ts");
  const path = existsSync(direct) ? direct : resolve("packages/spana/src/cli/cache-command.ts");
  return pathToFileURL(path).href;
}

let defaultCwd = "";
let defaultHarnessStdout = "";

beforeAll(() => {
  defaultCwd = mkdtempSync(join(tmpdir(), "spana-cache-default-cwd-"));
  const cacheDir = join(defaultCwd, ".spana", "cache");
  writeRecording(cacheDir, "default.json", validRecording({ key: "default-key" }));
  const script = `const { inspectReplayCache, clearReplayCache } = await import(${JSON.stringify(cacheModuleUrl())});
console.log(JSON.stringify({ inspect: inspectReplayCache(), clear: clearReplayCache() }));`;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: defaultCwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`default cache harness failed: ${result.stderr}`);
  defaultHarnessStdout = result.stdout;
});

describe("inspectReplayCache", () => {
  test("returns an exact empty result for a missing cache directory", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "spana-cache-missing-")), "cache");
    expect(inspectReplayCache(missing)).toEqual({
      cacheDir: resolve(missing),
      exists: false,
      entryCount: 0,
      entries: [],
      unreadable: [],
    });
  });

  test("parses sorted recordings and separates unreadable cache files", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-inspect-"));
    const first = writeRecording(dir, "a-first.json", validRecording());
    const second = writeRecording(
      dir,
      "z-second.json",
      validRecording({
        key: "empty-key",
        flowName: "Empty Flow",
        platform: "android",
        goal: "Do nothing",
        actions: [],
        recordedAt: "",
        verifiedBy: "empty",
      }),
    );
    const malformed = join(dir, "m-malformed.json");
    writeFileSync(malformed, "{not json");
    const wrongSchema = writeRecording(dir, "w-wrong.json", { schemaVersion: 2, actions: [] });
    writeFileSync(join(dir, "ignored.txt"), JSON.stringify(validRecording()));

    expect(inspectReplayCache(dir)).toEqual({
      cacheDir: resolve(dir),
      exists: true,
      entryCount: 2,
      entries: [
        {
          key: "login-flow-key",
          filePath: first,
          flowName: "Login Flow",
          platform: "ios",
          goal: "Log in with MFA",
          actionCount: 1,
          recordedAt: "2026-12-29T12:00:00.000Z",
          verifiedBy: "tap login",
          verified: true,
        },
        {
          key: "empty-key",
          filePath: second,
          flowName: "Empty Flow",
          platform: "android",
          goal: "Do nothing",
          actionCount: 0,
          recordedAt: "",
          verifiedBy: "empty",
          verified: false,
        },
      ],
      unreadable: [malformed, wrongSchema],
    });
  });

  test("reports a cache path that is a file as unreadable instead of throwing", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-cache-file-"));
    const filePath = join(root, "cache");
    writeFileSync(filePath, "not a directory");

    const inspected = inspectReplayCache(filePath);
    expect(inspected).toMatchObject({
      cacheDir: resolve(filePath),
      exists: true,
      entryCount: 0,
      entries: [],
      unreadable: [],
    });
    expect(inspected.listError).toContain("not a directory");
    const cleared = clearReplayCache(filePath);
    expect(cleared).toMatchObject({
      cacheDir: resolve(filePath),
      removedCount: 0,
      removedKeys: [],
    });
    expect(cleared.listError).toBe(inspected.listError);
  });

  test("falls back for missing metadata and treats unverified nonempty recordings as unverified", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-fallback-"));
    writeRecording(dir, "fallback.json", {
      schemaVersion: 1,
      actions: [{ kind: "tap" }, { kind: "type" }],
    });

    expect(inspectReplayCache(dir).entries).toEqual([
      {
        key: "fallback",
        filePath: join(dir, "fallback.json"),
        flowName: "(unknown)",
        platform: "(unknown)",
        goal: "",
        actionCount: 2,
        recordedAt: "",
        verifiedBy: "",
        verified: false,
      },
    ]);
  });
  test("rejects non-array actions and falls back when verifiedBy has the wrong type", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-invalid-metadata-"));
    const invalidActions = writeRecording(dir, "invalid-actions.json", {
      schemaVersion: 1,
      actions: { kind: "tap" },
    });
    writeRecording(dir, "wrong-verified.json", {
      schemaVersion: 1,
      actions: [{ kind: "tap" }],
      verifiedBy: 42,
    });

    const inspected = inspectReplayCache(dir);
    expect(inspected.unreadable).toEqual([invalidActions]);
    expect(inspected.entries).toEqual([
      {
        key: "wrong-verified",
        filePath: join(dir, "wrong-verified.json"),
        flowName: "(unknown)",
        platform: "(unknown)",
        goal: "",
        actionCount: 1,
        recordedAt: "",
        verifiedBy: "",
        verified: false,
      },
    ]);
  });
});

describe("inspectReplayCache cache key fallback", () => {
  test("removes only the terminal .json suffix from fallback keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-key-suffix-"));
    writeRecording(dir, "x.json.backup.json", { schemaVersion: 1, actions: [{ kind: "tap" }] });
    expect(inspectReplayCache(dir).entries[0]?.key).toBe("x.json.backup");
  });
});

describe("default cache directory", () => {
  test("inspect and clear use .spana/cache relative to the process cwd", () => {
    const output: {
      inspect: {
        cacheDir: string;
        exists: boolean;
        entryCount: number;
        entries: { key: string }[];
      };
      clear: { cacheDir: string; removedCount: number; removedKeys: string[] };
    } = JSON.parse(defaultHarnessStdout);
    const expectedDir = resolve(join(realpathSync(defaultCwd), ".spana", "cache"));
    expect(output.inspect.cacheDir).toBe(expectedDir);
    expect(output.inspect.exists).toBe(true);
    expect(output.inspect.entryCount).toBe(1);
    expect(output.inspect.entries[0]?.key).toBe("default-key");
    expect(output.clear).toEqual({
      cacheDir: expectedDir,
      removedCount: 1,
      removedKeys: ["default-key"],
    });
  });
});

describe("clearReplayCache", () => {
  test("clears all valid recordings without a match and leaves unreadable files", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-clear-all-"));
    const first = writeRecording(dir, "a.json", validRecording({ key: "a-key" }));
    const second = writeRecording(dir, "b.json", validRecording({ key: "b-key", actions: [] }));
    const malformed = join(dir, "bad.json");
    writeFileSync(malformed, "bad");

    expect(clearReplayCache(dir)).toEqual({
      cacheDir: resolve(dir),
      removedCount: 2,
      removedKeys: ["a-key", "b-key"],
    });
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(malformed)).toBe(true);
  });

  test("matches key, flow, and goal case-insensitively", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-clear-match-"));
    writeRecording(dir, "a.json", validRecording({ key: "key-a" }));
    writeRecording(dir, "b.json", validRecording({ key: "key-b", flowName: "Checkout Flow" }));
    writeRecording(dir, "c.json", validRecording({ key: "key-c", goal: "Complete purchase" }));

    expect(clearReplayCache(dir, { match: "CHECKOUT" }).removedKeys).toEqual(["key-b"]);
    expect(clearReplayCache(dir, { match: "purchase" }).removedKeys).toEqual(["key-c"]);
    expect(clearReplayCache(dir, { match: "KEY-A" }).removedKeys).toEqual(["key-a"]);
    expect(inspectReplayCache(dir).entryCount).toBe(0);
  });
});

describe("formatCacheInspectTable", () => {
  test("escapes terminal control characters in recording metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-control-"));
    writeRecording(
      dir,
      "control.json",
      validRecording({
        key: "key\u001b[2J",
        flowName: "Line one\nLine two",
        goal: "Tab\tgoal\r\u001f\u007f\u009f\u00a0",
        verifiedBy: "check\u0007",
      }),
    );

    const table = formatCacheInspectTable(inspectReplayCache(dir));
    expect(table).toContain("Line one\\nLine two");
    expect(table).toContain("Tab\\tgoal\\r\\x1f\\x7f\\x9f\u00a0");
    expect(table).toContain("key\\x1b[2J");
    expect(table).toContain("check\\x07");
    expect(table).not.toContain("\u001b[2J");
  });

  test("formats empty and populated tables exactly, including unreadable files", () => {
    const missing = join(tmpdir(), "spana-cache-never-created");
    rmSync(missing, { recursive: true, force: true });
    expect(formatCacheInspectTable(inspectReplayCache(missing))).toBe(
      `No verified replay cache entries in ${resolve(missing)}.`,
    );

    const dir = mkdtempSync(join(tmpdir(), "spana-cache-format-"));
    writeRecording(dir, "valid.json", validRecording());
    writeRecording(
      dir,
      "empty.json",
      validRecording({ key: "empty", actions: [], verifiedBy: "x" }),
    );
    writeRecording(dir, "unverified.json", validRecording({ key: "unverified", verifiedBy: "" }));
    const malformed = join(dir, "bad.json");
    writeFileSync(malformed, "bad");

    const table = formatCacheInspectTable(inspectReplayCache(dir));
    expect(table).toBe(
      [
        `Replay cache: 3 entries (1 verified) in ${resolve(dir)}:`,
        "",
        '  • [ios] Login Flow — "Log in with MFA" (0 actions, ⚠ empty, replay skips it, recorded 2026-12-29T12:00:00.000Z, key=empty)',
        '  • [ios] Login Flow — "Log in with MFA" (1 actions, ⚠ unverified, recorded 2026-12-29T12:00:00.000Z, key=unverified)',
        '  • [ios] Login Flow — "Log in with MFA" (1 actions, ✓ verified by tap login, recorded 2026-12-29T12:00:00.000Z, key=login-flow-key)',
        "",
        "Ignored 1 file(s) that are not replay recordings:",
        `  ✗ ${malformed}`,
      ].join("\n"),
    );
  });

  test("formats unreadable-only output and missing recording timestamps exactly", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-cache-format-edge-"));
    const filePath = join(dir, "cache");
    writeFileSync(filePath, "not a directory");
    const table = formatCacheInspectTable(inspectReplayCache(filePath));
    expect(table).toContain(`Unable to read replay cache directory ${resolve(filePath)}:`);
    expect(table).toContain("not a directory");

    const unreadableOnly = mkdtempSync(join(tmpdir(), "spana-cache-format-unreadable-"));
    const malformedOnly = join(unreadableOnly, "bad.json");
    writeFileSync(malformedOnly, "bad");
    expect(formatCacheInspectTable(inspectReplayCache(unreadableOnly))).toBe(
      [
        `No verified replay cache entries in ${resolve(unreadableOnly)}.`,
        "",
        "Ignored 1 file(s) that are not replay recordings:",
        `  ✗ ${malformedOnly}`,
      ].join("\n"),
    );

    writeRecording(dir, "missing-time.json", { schemaVersion: 1, actions: [{ kind: "tap" }] });
    expect(formatCacheInspectTable(inspectReplayCache(dir))).toContain(", recorded ?, key=");
  });

  test("keeps empty-state unreadable lines separated and formats missing timestamps as unknown", () => {
    const unreadableDir = mkdtempSync(join(tmpdir(), "spana-cache-format-unreadable-"));
    const malformed = join(unreadableDir, "bad.json");
    writeFileSync(malformed, "bad");
    expect(formatCacheInspectTable(inspectReplayCache(unreadableDir))).toBe(
      [
        `No verified replay cache entries in ${resolve(unreadableDir)}.`,
        "",
        "Ignored 1 file(s) that are not replay recordings:",
        `  ✗ ${malformed}`,
      ].join("\n"),
    );

    const missingRecordedAtDir = mkdtempSync(join(tmpdir(), "spana-cache-format-time-"));
    writeRecording(
      missingRecordedAtDir,
      "valid.json",
      validRecording({ key: "missing-time", recordedAt: "" }),
    );
    expect(formatCacheInspectTable(inspectReplayCache(missingRecordedAtDir))).toContain(
      "recorded ?, key=missing-time",
    );
  });
});
