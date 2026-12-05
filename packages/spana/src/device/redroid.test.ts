import { describe, expect, test } from "bun:test";
import { rejectionOf } from "../testing/rejection-of.js";
import { isTcpAdbSerial } from "./android.js";
import {
  buildRedroidDockerArgs,
  DEFAULT_REDROID_IMAGE,
  probeRedroidSupport,
  startRedroidContainer,
  startRedroidPool,
} from "./redroid.js";

describe("Android TCP serial & Redroid Linux lifecycle", () => {
  test("isTcpAdbSerial identifies Redroid / Waydroid TCP endpoints only", () => {
    expect(isTcpAdbSerial("127.0.0.1:5555")).toBe(true);
    expect(isTcpAdbSerial("localhost:5556")).toBe(true);
    expect(isTcpAdbSerial("192.168.240.112:5555")).toBe(true);
    expect(isTcpAdbSerial("emulator-5554")).toBe(false);
    expect(isTcpAdbSerial("R5CT12345AB")).toBe(false);
  });

  test("buildRedroidDockerArgs binds strictly to loopback and applies sensible CI defaults", () => {
    const args = buildRedroidDockerArgs({}, 5555, "spana-redroid-test");
    expect(args).toEqual([
      "run",
      "-d",
      "--rm",
      "--privileged",
      "--pull=missing",
      "--name",
      "spana-redroid-test",
      "-p",
      "127.0.0.1:5555:5555",
      DEFAULT_REDROID_IMAGE,
      "androidboot.redroid_width=1080",
      "androidboot.redroid_height=2400",
      "androidboot.redroid_dpi=420",
      "androidboot.redroid_gpu_mode=guest",
      "ro.setupwizard.mode=DISABLED",
    ]);

    const custom = buildRedroidDockerArgs(
      {
        image: "redroid/redroid:15.0.0-latest",
        width: 720,
        height: 1280,
        dpi: 320,
        gpuMode: "host",
        extraArgs: ["androidboot.redroid_fps=60"],
      },
      5560,
      "custom-redroid",
    );
    expect(custom).toContain("127.0.0.1:5560:5555");
    expect(custom).toContain("redroid/redroid:15.0.0-latest");
    expect(custom).toContain("androidboot.redroid_gpu_mode=host");
    expect(custom).toContain("androidboot.redroid_fps=60");
  });

  test("probeRedroidSupport reports platform, Docker, binderfs, and KVM accurately", () => {
    const mac = probeRedroidSupport({ platform: "darwin" });
    expect(mac.supported).toBe(false);
    expect(mac.isLinux).toBe(false);

    const noBinderWithKvm = probeRedroidSupport({
      platform: "linux",
      execFileSync: () => "27.1.0",
      existsSync: (p) => p === "/dev/kvm" || p === "/proc/filesystems",
      readFileSync: () => "nodev\ttmpfs\n",
    });
    expect(noBinderWithKvm.supported).toBe(false);
    expect(noBinderWithKvm.dockerRunning).toBe(true);
    expect(noBinderWithKvm.hasBinder).toBe(false);
    expect(noBinderWithKvm.hasKvm).toBe(true);
    expect(noBinderWithKvm.fix).toContain("modprobe binder_linux");
    expect(noBinderWithKvm.fix).toContain("/dev/kvm");

    const ready = probeRedroidSupport({
      platform: "linux",
      execFileSync: () => "27.1.0",
      existsSync: (p) => p === "/dev/binderfs" || p === "/dev/kvm",
    });
    expect(ready.supported).toBe(true);
    expect(ready.hasBinder).toBe(true);
    expect(ready.hasKvm).toBe(true);
  });

  test("startRedroidContainer boots, waits for sys.boot_completed=1, disables animations, and cleans up", async () => {
    const calls: string[] = [];
    let bootPollCount = 0;
    const disconnected: string[] = [];
    const animDisabled: string[] = [];

    const handle = await startRedroidContainer(
      { adbPort: 5571, containerName: "ci-redroid" },
      {
        disableAnimations: true,
        deps: {
          platform: "linux",
          existsSync: (p) => p === "/dev/binderfs",
          adbPath: () => "/usr/bin/adb",
          adbConnect: (addr) => {
            calls.push(`adb connect ${addr}`);
            return true;
          },
          adbDisconnect: (addr) => disconnected.push(addr),
          adbDisableAnimations: (serial) => animDisabled.push(serial),
          sleep: async () => {},
          execFileSync: (file, args) => {
            calls.push(`${file} ${args.join(" ")}`);
            if (file === "docker" && args[0] === "version") return "27.1.0";
            if (file === "/usr/bin/adb" && args.includes("sys.boot_completed")) {
              bootPollCount += 1;
              return bootPollCount >= 2 ? "1\n" : "\n";
            }
            return "container-id-123\n";
          },
        },
      },
    );

    expect(handle.serial).toBe("127.0.0.1:5571");
    expect(handle.adbPort).toBe(5571);
    expect(bootPollCount).toBe(2);
    expect(animDisabled).toEqual(["127.0.0.1:5571"]);

    await handle.stop();
    expect(disconnected).toEqual(["127.0.0.1:5571"]);
    expect(calls.some((c) => c.startsWith("docker rm -f ci-redroid-"))).toBe(true);
  });

  test("startRedroidPool boots N containers in parallel and cleans up on partial failure", async () => {
    const removed: string[] = [];
    const started: string[] = [];

    const handles = await startRedroidPool(
      2,
      { adbPort: 5580, containerName: "pool-android" },
      {
        deps: {
          platform: "linux",
          existsSync: (p) => p === "/dev/binderfs",
          adbPath: () => "/usr/bin/adb",
          adbConnect: () => true,
          adbDisconnect: () => {},
          adbDisableAnimations: () => {},
          sleep: async () => {},
          execFileSync: (file, args) => {
            if (file === "docker" && args[0] === "run") {
              started.push(args[args.indexOf("--name") + 1]!);
            }
            if (file === "docker" && args[0] === "rm") {
              removed.push(args[2]!);
            }
            if (file === "/usr/bin/adb") return "1";
            return "ok";
          },
        },
      },
    );

    expect(handles.map((h) => h.serial)).toEqual(["127.0.0.1:5580", "127.0.0.1:5581"]);
    await Promise.all(handles.map((h) => h.stop()));
    expect(removed).toHaveLength(2);

    // Partial failure cleans up the surviving container
    const cleanedAfterFail: string[] = [];
    let runCount = 0;
    expect(
      await rejectionOf(
        startRedroidPool(
          2,
          { adbPort: 5590, containerName: "fail-pool" },
          {
            deps: {
              platform: "linux",
              existsSync: (p) => p === "/dev/binderfs",
              adbPath: () => "/usr/bin/adb",
              adbConnect: () => true,
              adbDisconnect: () => {},
              adbDisableAnimations: () => {},
              sleep: async () => {},
              execFileSync: (file, args) => {
                if (file === "docker" && args[0] === "run") {
                  runCount += 1;
                  if (runCount === 2) throw new Error("port already allocated");
                }
                if (file === "docker" && args[0] === "rm") {
                  cleanedAfterFail.push(args[2]!);
                }
                if (file === "/usr/bin/adb") return "1";
                return "ok";
              },
            },
          },
        ),
      ),
    ).toMatch(/Failed to start Redroid pool/);
    expect(cleanedAfterFail).toHaveLength(1);
  });
});
