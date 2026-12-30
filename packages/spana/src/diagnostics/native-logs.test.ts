import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureAndroidLogcat, captureIosSimulatorCrashLogs } from "./native-logs.js";

type ExecCall = {
  cmd: string;
  args: string[];
  opts: { timeout: number; maxBuffer: number };
};

function recordedExec(stdout: string, calls: ExecCall[]) {
  return async (
    cmd: string,
    args: string[],
    opts: { timeout: number; maxBuffer: number },
  ): Promise<{ stdout: string; stderr: string }> => {
    calls.push({ cmd, args: [...args], opts: { ...opts } });
    return { stdout, stderr: "" };
  };
}

describe("captureAndroidLogcat", () => {
  test("builds exact adb argv and execution limits", async () => {
    const calls: ExecCall[] = [];
    const log = await captureAndroidLogcat("emulator-5554", {
      maxLines: 42.9,
      timeoutMs: 1234,
      execFileFn: recordedExec("E/app: failure\r\n", calls),
    });

    expect(log).toBe("E/app: failure");
    expect(calls).toEqual([
      {
        cmd: "adb",
        args: ["-s", "emulator-5554", "logcat", "-d", "-t", "42", "-v", "time"],
        opts: { timeout: 1234, maxBuffer: 4 * 1024 * 1024 },
      },
    ]);
  });

  test("omits device selection, filters case-insensitively, and treats blank output as absent", async () => {
    const calls: ExecCall[] = [];
    const log = await captureAndroidLogcat(undefined, {
      filter: "Com.Acme",
      execFileFn: recordedExec("I/other: ignore\r\nE/COM.ACME: keep\r\n", calls),
    });

    expect(log).toBe("E/COM.ACME: keep");
    expect(calls[0]?.args).toEqual(["logcat", "-d", "-t", "400", "-v", "time"]);

    const blank = await captureAndroidLogcat(undefined, {
      filter: "missing",
      execFileFn: async () => ({ stdout: "I/other: ignore\n", stderr: "" }),
    });
    expect(blank).toBeNull();
  });

  test("returns null when adb exits unsuccessfully", async () => {
    const log = await captureAndroidLogcat("bad-device", {
      execFileFn: async () => {
        throw new Error("adb: device offline");
      },
    });
    expect(log).toBeNull();
  });

  test("normalizes non-finite numeric options instead of generating invalid adb input", async () => {
    for (const options of [
      { maxLines: Number.NaN },
      { maxLines: Number.POSITIVE_INFINITY },
      { timeoutMs: Number.NaN },
      { timeoutMs: Number.POSITIVE_INFINITY },
    ]) {
      const calls: ExecCall[] = [];
      await captureAndroidLogcat(undefined, {
        ...options,
        execFileFn: recordedExec("E/app: failure\n", calls),
      });
      expect(calls[0]?.args[3]).toBe("400");
      expect(calls[0]?.opts.timeout).toBe(5_000);
    }
  });
});

describe("captureIosSimulatorCrashLogs", () => {
  test("filters names, sorts newest first, bounds files, and reads previews", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-native-logs-"));
    try {
      const now = Date.now();
      writeFileSync(join(dir, "MyApp-old.ips"), "old", "utf8");
      writeFileSync(join(dir, "MyApp-new.crash"), "new preview", "utf8");
      writeFileSync(join(dir, "Other-new.ips"), "other", "utf8");
      writeFileSync(join(dir, "notes.txt"), "ignored", "utf8");
      const oldTime = now - 30_000;
      const newTime = now - 1_000;
      const controlTime = now - 2_000;
      utimesSync(join(dir, "MyApp-old.ips"), new Date(oldTime), new Date(oldTime));
      utimesSync(join(dir, "MyApp-new.crash"), new Date(newTime), new Date(newTime));
      utimesSync(join(dir, "Other-new.ips"), new Date(controlTime), new Date(controlTime));
      const entries = captureIosSimulatorCrashLogs({
        bundleOrAppName: "myapp",
        sinceMs: now - 60_000,
        maxFiles: 1,
        reportsDir: dir,
      });

      expect(entries).toHaveLength(1);
      expect(entries[0]?.fileName).toBe("MyApp-new.crash");
      expect(entries[0]?.preview).toBe("new preview");
      expect(Date.parse(entries[0]?.modifiedAt ?? "")).toBeGreaterThan(0);

      const all = captureIosSimulatorCrashLogs({
        bundleOrAppName: "myapp",
        sinceMs: now - 60_000,
        maxFiles: 10,
        reportsDir: dir,
      });
      expect(all.map((entry) => entry.fileName)).toEqual(["MyApp-new.crash", "MyApp-old.ips"]);
      expect(all.every((entry) => Date.parse(entry.modifiedAt) >= now - 60_000)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips a dangling report symlink instead of discarding every valid report", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-native-logs-"));
    try {
      writeFileSync(join(dir, "MyApp-valid.ips"), "valid crash", "utf8");
      symlinkSync(join(dir, "missing-target.ips"), join(dir, "MyApp-dangling.ips"));

      const entries = captureIosSimulatorCrashLogs({
        sinceMs: Date.now() - 60_000,
        reportsDir: dir,
      });
      expect(entries.map((entry) => entry.fileName)).toEqual(["MyApp-valid.ips"]);
      expect(entries[0]?.preview).toBe("valid crash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes non-finite maxFiles and sinceMs values", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-native-logs-"));
    try {
      writeFileSync(join(dir, "MyApp.ips"), "valid crash", "utf8");
      for (const options of [
        { maxFiles: Number.NaN },
        { maxFiles: Number.POSITIVE_INFINITY },
        { sinceMs: Number.NaN },
        { sinceMs: Number.POSITIVE_INFINITY },
      ]) {
        const entries = captureIosSimulatorCrashLogs({ ...options, reportsDir: dir });
        expect(entries).toHaveLength(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns an empty list for a missing or unreadable reports directory", () => {
    expect(
      captureIosSimulatorCrashLogs({ reportsDir: join(tmpdir(), "spana-no-such-dir") }),
    ).toEqual([]);
  });
});
