import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  hdcFport,
  hdcFportRemove,
  hdcInstall,
  hdcRport,
  hdcRportRemove,
  findHDC,
  firstHarmonyTarget,
  listHarmonyTargets,
  parseHdcTargets,
  type HdcCommandDeps,
  type HdcCommandOptions,
  type HdcDiscoveryDeps,
  type HdcSpawnResult,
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

interface RecordedExecFile {
  readonly file: string;
  readonly args: string[];
  readonly options: HdcCommandOptions;
}

function execFileRecorder(): {
  readonly calls: RecordedExecFile[];
  readonly deps: HdcCommandDeps;
} {
  const calls: RecordedExecFile[] = [];
  return {
    calls,
    deps: {
      hdcPath: "/fake/hdc",
      execFile: (file, args, options) => {
        calls.push({ file, args: [...args], options });
        return "output";
      },
    },
  };
}

interface RecordedHdcSpawn {
  readonly file: string;
  readonly args: string[];
  readonly options: Record<string, unknown>;
}

function discoveryRecorder(
  respond: (file: string, args: readonly string[]) => HdcSpawnResult,
  env: Record<string, string | undefined> = {},
): {
  readonly calls: RecordedHdcSpawn[];
  readonly deps: HdcDiscoveryDeps;
} {
  const calls: RecordedHdcSpawn[] = [];
  return {
    calls,
    deps: {
      env,
      spawn: (file, args, options) => {
        calls.push({ file, args: [...args], options });
        return respond(file, args);
      },
    },
  };
}

describe("hdc discovery", () => {
  test("probes exact candidates in order with exact probe arguments", () => {
    const { calls, deps } = discoveryRecorder(
      () => ({
        error: new Error("missing"),
        status: null,
      }),
      {
        SPANA_HDC_PATH: "/explicit/hdc",
        DEVECO_SDK_HOME: "/deveco",
        OHOS_SDK_HOME: "/ohos",
        HARMONY_HOME: "/harmony",
        HOME: "/home/user",
      },
    );

    expect(findHDC(deps)).toBeNull();
    expect(calls).toEqual(
      [
        "/explicit/hdc",
        "hdc",
        "/deveco/default/openharmony/toolchains/hdc",
        "/ohos/toolchains/hdc",
        "/harmony/toolchains/hdc",
        "/home/user/Library/OpenHarmony/Sdk/toolchains/hdc",
        "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc",
      ].map((file) => ({
        file,
        args: ["-v"],
        options: { stdio: "ignore", timeout: 3000 },
      })),
    );
  });

  test("stops at the first successful probe and does not share injected results with the ambient cache", () => {
    const failing = discoveryRecorder(() => ({ status: 1 }));
    expect(findHDC(failing.deps)).toBeNull();
    const successful = discoveryRecorder((file) => ({ status: file === "hdc" ? 0 : 1 }));
    expect(findHDC(successful.deps)).toBe("hdc");
    expect(successful.calls).toEqual([
      { file: "hdc", args: ["-v"], options: { stdio: "ignore", timeout: 3000 } },
    ]);
  });

  test("lists exact targets and selects the first target", () => {
    const { calls, deps } = discoveryRecorder((_file, args) =>
      args[0] === "-v"
        ? { status: 0 }
        : { status: 0, stdout: "127.0.0.1:5555\r\nFMR0224100012345\n" },
    );

    expect(listHarmonyTargets(deps)).toEqual(["127.0.0.1:5555", "FMR0224100012345"]);
    expect(firstHarmonyTarget(deps)).toBe("127.0.0.1:5555");
    expect(calls[1]).toEqual({
      file: "hdc",
      args: ["list", "targets"],
      options: { encoding: "utf8", timeout: 5000 },
    });
  });

  test.each([
    ["an hdc error", { error: new Error("hdc failed"), status: 0, stdout: "target" }],
    ["a nonzero exit", { status: 1, stdout: "target" }],
    ["missing stdout", { status: 0 }],
  ])("returns no targets after %s", (_label, listResult) => {
    const { deps } = discoveryRecorder((_file, args) =>
      args[0] === "-v" ? { status: 0 } : listResult,
    );
    expect(listHarmonyTargets(deps)).toEqual([]);
    expect(firstHarmonyTarget(deps)).toBeNull();
  });
});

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

  test("the default command bridge maps stdio and capture options exactly", () => {
    const { calls, deps } = execFileRecorder();
    hdcInstall("device-1", "/tmp/app.hap", deps);

    expect(calls[0]?.options).toEqual({ stdio: "inherit", timeout: 60_000 });
    expect(calls[1]?.options).toEqual({
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(calls[2]?.options).toEqual({
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 32 * 1024 * 1024,
    });
  });

  test("accepts boundary TCP ports 1 and 65535", () => {
    const { calls, deps } = commandRecorder();
    hdcFport("device-1", 1, 65_535, deps);
    hdcRport("device-1", 1, 65_535, deps);
    expect(calls.map((call) => call.args)).toEqual([
      ["-t", "device-1", "fport", "tcp:1", "tcp:65535"],
      ["-t", "device-1", "rport", "tcp:1", "tcp:65535"],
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
