import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  hdcFport,
  hdcFportRemove,
  hdcInstall,
  hdcRport,
  hdcRportRemove,
  parseHdcTargets,
  type HdcCommandDeps,
  type HdcCommandOptions,
} from "./harmony.js";

describe("parseHdcTargets", () => {
  test("trims CRLF output and skips empty, failure, and blank records", () => {
    expect(
      parseHdcTargets(
        "\r\n[Empty]\r\n[Fail] no devices found\r\n127.0.0.1:5555 \r\n\tFMR0224100012345\t\n\n",
      ),
    ).toEqual(["127.0.0.1:5555", "FMR0224100012345"]);
  });

  test("returns an empty list for empty and failure-only output", () => {
    expect(parseHdcTargets("")).toEqual([]);
    expect(parseHdcTargets("\n[Empty]\n[Fail] offline\n")).toEqual([]);
  });
});

interface RecordedHdcCommand {
  readonly file: string;
  readonly args: string[];
  readonly options: HdcCommandOptions;
}

function commandRecorder(failInstall = false): {
  readonly calls: RecordedHdcCommand[];
  readonly deps: HdcCommandDeps;
} {
  const calls: RecordedHdcCommand[] = [];
  return {
    calls,
    deps: {
      hdcPath: "/fake/hdc",
      command: (file, args, options) => {
        calls.push({ file, args: [...args], options });
        if (failInstall && args[3]?.startsWith("bm install")) throw new Error("install failed");
        return "";
      },
    },
  };
}

function installRemotePaths(calls: readonly RecordedHdcCommand[]): string[] {
  return calls
    .filter((call) => call.args[3]?.startsWith("bm install -p "))
    .map((call) => call.args[3]?.slice("bm install -p ".length) ?? "");
}

describe("hdc command construction", () => {
  test("uses unique remote package paths and cleans them up after install", () => {
    const first = commandRecorder();
    const second = commandRecorder();
    hdcInstall("device-1", "/tmp/app one.hap", first.deps);
    hdcInstall("device-1", "/tmp/app one.hap", second.deps);

    expect(first.calls.map((call) => [call.file, ...call.args])).toEqual([
      ["/fake/hdc", "-t", "device-1", "file", "send", "/tmp/app one.hap", expect.any(String)],
      ["/fake/hdc", "-t", "device-1", "shell", expect.stringMatching(/^bm install -p \//)],
      ["/fake/hdc", "-t", "device-1", "shell", expect.stringMatching(/^rm -f \//)],
    ]);
    const firstRemote = installRemotePaths(first.calls)[0] ?? "";
    const secondRemote = installRemotePaths(second.calls)[0] ?? "";
    expect(firstRemote).toMatch(/^\/data\/local\/tmp\/spana_app_[0-9a-f-]+\.hap$/);
    expect(secondRemote).toMatch(/^\/data\/local\/tmp\/spana_app_[0-9a-f-]+\.hap$/);
    expect(firstRemote).not.toBe(secondRemote);
    expect(first.calls[2]?.args[3]).toBe(`rm -f ${firstRemote}`);
    expect(first.calls[0]?.options).toEqual({ stdio: "inherit", timeout: 60_000 });
    expect(first.calls[1]?.options).toEqual({
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
    });
  });

  test("cleans up partial uploads while preserving the original failure", () => {
    const calls: string[][] = [];
    const deps: HdcCommandDeps = {
      hdcPath: "/fake/hdc",
      command: (_file, args) => {
        calls.push(args);
        throw new Error(args[2] === "file" ? "upload failed" : "cleanup failed");
      },
    };
    expect(() => hdcInstall("device-1", "/tmp/app.hap", deps)).toThrow("upload failed");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(["-t", "device-1", "shell", `rm -f ${calls[0]?.[5]}`]);
  });

  test("removes the remote package even when installation fails", () => {
    const recorder = commandRecorder(true);
    expect(() => hdcInstall("device-1", "/tmp/app.hap", recorder.deps)).toThrow("install failed");
    const remote = installRemotePaths(recorder.calls)[0] ?? "";
    expect(recorder.calls.at(-1)?.args).toEqual(["-t", "device-1", "shell", `rm -f ${remote}`]);
  });

  test("constructs exact forward and reverse port commands", () => {
    const { calls, deps } = commandRecorder();
    hdcFport("device-1", 49152, 8080, deps);
    hdcFportRemove("device-1", 49152, 8080, deps);
    hdcRport("device-1", 8081, 49153, deps);
    hdcRportRemove("device-1", 8081, 49153, deps);
    expect(calls.map((call) => call.args)).toEqual([
      ["-t", "device-1", "fport", "tcp:49152", "tcp:8080"],
      ["-t", "device-1", "fport", "rm", "tcp:49152", "tcp:8080"],
      ["-t", "device-1", "rport", "tcp:8081", "tcp:49153"],
      ["-t", "device-1", "rport", "rm", "tcp:8081", "tcp:49153"],
    ]);
    expect(calls.map((call) => call.options)).toEqual([
      { stdio: "ignore", timeout: 5000 },
      { stdio: "ignore", timeout: 5000 },
      { stdio: "ignore", timeout: 5000 },
      { stdio: "ignore", timeout: 5000 },
    ]);
  });

  test("port-forward creation propagates device command failures", () => {
    const deps: HdcCommandDeps = {
      hdcPath: "/fake/hdc",
      command: () => {
        throw new Error("device disconnected");
      },
    };
    expect(() => hdcFport("device-1", 49152, 8080, deps)).toThrow("device disconnected");
    expect(() => hdcRport("device-1", 8080, 49152, deps)).toThrow("device disconnected");
  });

  test("port-forward removal is best-effort when the device command fails", () => {
    const calls: RecordedHdcCommand[] = [];
    const deps: HdcCommandDeps = {
      hdcPath: "/fake/hdc",
      command: (file, args, options) => {
        calls.push({ file, args: [...args], options });
        throw new Error("device disconnected");
      },
    };
    expect(() => hdcFportRemove("device-1", 49152, 8080, deps)).not.toThrow();
    expect(() => hdcRportRemove("device-1", 8080, 49152, deps)).not.toThrow();
    expect(calls).toHaveLength(2);
  });

  test.each([
    ["host", 0, 8080, "hostPort"],
    ["host", Number.NaN, 8080, "hostPort"],
    ["host", 1.5, 8080, "hostPort"],
    ["host", 65536, 8080, "hostPort"],
    ["device", 49152, -1, "devicePort"],
    ["device", 49152, Number.POSITIVE_INFINITY, "devicePort"],
  ])("rejects invalid %s ports before running hdc", (_kind, hostPort, devicePort, name) => {
    const { calls, deps } = commandRecorder();
    const message = `${name} must be an integer TCP port between 1 and 65535`;
    expect(() => hdcFport("device-1", hostPort, devicePort, deps)).toThrow(message);
    expect(() => hdcRport("device-1", devicePort, hostPort, deps)).toThrow(message);
    expect(() => hdcFportRemove("device-1", hostPort, devicePort, deps)).not.toThrow();
    expect(() => hdcRportRemove("device-1", devicePort, hostPort, deps)).not.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("parseHdcTargets laws", () => {
  test("never emits blank, whitespace-padded, empty-marker, or failure lines", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[ -~]{0,32}$/), { maxLength: 30 }),
        fc.array(fc.constantFrom("\n", "\r\n"), { maxLength: 31 }),
        (lines, separators) => {
          const output = lines.map((line, i) => line + (separators[i] ?? "")).join("");
          for (const target of parseHdcTargets(output)) {
            expect(target).toBe(target.trim());
            expect(target.length).toBeGreaterThan(0);
            expect(target).not.toBe("[Empty]");
            expect(target.startsWith("[Fail]")).toBe(false);
            expect(target).not.toMatch(/[\r\n]/);
          }
        },
      ),
    );
  });
});
