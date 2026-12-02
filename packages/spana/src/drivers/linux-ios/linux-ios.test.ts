import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { Effect } from "effect";
import {
  acquireLinuxIOSDevice,
  listLinuxIOSDevices,
  parseLinuxIOSStatusOutput,
  parseSimEnv,
  probeLinuxIOSSupport,
  resolveIOSEngine,
} from "../../device/linux-ios.js";
import { parseLinuxIOSHierarchy } from "./pagesource.js";
import { createLinuxIOSDriver, type LinuxIOSExecFn } from "./driver.js";
import { findElement } from "../../smart/element-matcher.js";
import { flow } from "../../api/flow.js";
import { executeFlow } from "../../core/engine.js";
import { validateConfig } from "../../schemas/config.js";
import { collectDoctorReport } from "../../cli/doctor-command.js";
import type { DomChannel } from "../../channels/dom-channel.js";

const AGENT_SIM_SNAPSHOT = JSON.stringify({
  app: "com.example.demo",
  locked: false,
  orientation: "portrait",
  elements: [
    {
      ref: "@e1",
      role: "textfield",
      label: "Email",
      value: "",
      id: "email-input",
      states: [],
      frame: [20, 120, 362, 44],
      owner: "DemoApp",
    },
    {
      ref: "@e2",
      role: "button",
      label: "Sign In",
      id: "login-button",
      states: [],
      frame: [20, 200, 362, 50],
      owner: "DemoApp",
    },
    {
      ref: "@e3",
      role: "button",
      label: "Disabled Action",
      id: "disabled-btn",
      states: ["disabled"],
      frame: [20, 270, 362, 44],
      owner: "DemoApp",
    },
    {
      ref: "@e4",
      role: "button",
      label: "Allow",
      id: null,
      states: [],
      frame: [210, 480, 140, 44],
      owner: "SpringBoard",
    },
  ],
});

const X86SIM_SNAPSHOT = JSON.stringify({
  phone: "qa",
  platform: "ios",
  screen: [402, 874],
  front: ["com.example.demo"],
  overlay: false,
  elements: [
    {
      ref: "e1",
      role: "heading",
      label: "Welcome back",
      id: "home-heading",
      frame: [24, 96, 354, 36],
      enabled: true,
      selected: false,
      focused: false,
      offscreen: false,
      covered: false,
      app: "com.example.demo",
      layer: "app",
    },
    {
      ref: "e2",
      role: "switch",
      label: "Dark Mode",
      value: "1",
      id: "dark-toggle",
      frame: [24, 160, 354, 44],
      enabled: true,
      selected: true,
      offscreen: false,
      covered: false,
      app: "com.example.demo",
      layer: "app",
    },
    {
      ref: "e3",
      role: "button",
      label: "Offscreen Item",
      id: "hidden-btn",
      frame: [24, 1200, 354, 44],
      enabled: true,
      offscreen: true,
      covered: false,
      app: "com.example.demo",
      layer: "app",
    },
  ],
});

describe("Linux iOS discovery, engine resolution, and sim.env parsing", () => {
  test("parseSimEnv converts pixel geometry using SIMULATOR_MAINSCREEN_SCALE", () => {
    const fast = parseSimEnv(`
SIMULATOR_DEVICE_NAME="iPhone 17 Pro"
SIMULATOR_MAINSCREEN_WIDTH=804
SIMULATOR_MAINSCREEN_HEIGHT=1748
SIMULATOR_MAINSCREEN_SCALE=2
SIMULATOR_RUNTIME_VERSION=27.2
`);
    expect(fast).toEqual({
      deviceName: "iPhone 17 Pro",
      screenWidth: 402,
      screenHeight: 874,
      scale: 2,
      runtimeVersion: "27.2",
    });

    const high = parseSimEnv(
      "SIMULATOR_MAINSCREEN_WIDTH=1206\nSIMULATOR_MAINSCREEN_HEIGHT=2622\nSIMULATOR_MAINSCREEN_SCALE=3\n",
    );
    expect(high.screenWidth).toBe(402);
    expect(high.screenHeight).toBe(874);
    expect(high.scale).toBe(3);
  });

  test("resolveIOSEngine picks WDA on macOS, auto-detects agent-sim / x86sim on Linux, and respects explicit overrides", () => {
    expect(resolveIOSEngine({}, { hostOs: "darwin" })).toBe("wda");
    expect(
      resolveIOSEngine(
        {},
        {
          hostOs: "linux",
          env: { PATH: "/usr/local/bin" },
          existsSync: (p) => p === "/usr/local/bin/agent-sim",
        },
      ),
    ).toBe("agent-sim");
    expect(
      resolveIOSEngine(
        {},
        {
          hostOs: "linux",
          env: { PATH: "/usr/local/bin" },
          existsSync: (p) => p === "/usr/local/bin/x86sim",
        },
      ),
    ).toBe("x86sim");
    expect(
      resolveIOSEngine({ execution: { ios: { engine: "x86sim" } } }, { hostOs: "darwin" }),
    ).toBe("x86sim");
  });

  test("listLinuxIOSDevices parses sim.env + status and sorts Booted phones first", () => {
    const statusMap = parseLinuxIOSStatusOutput(
      "NAME   MODEL          STATE\npool1  iPhone 17 Pro  stopped\npool2  iPhone 17 Pro  running (home)\n",
    );
    expect(statusMap.get("pool1")).toBe("Shutdown");
    expect(statusMap.get("pool2")).toBe("Booted");

    const devices = listLinuxIOSDevices(
      { dataDir: "/mnt/x86sim", backend: "agent-sim" },
      {
        platform: "linux",
        env: { PATH: "/usr/local/bin" },
        existsSync: (p) =>
          p === "/usr/local/bin/agent-sim" || p === "/mnt/x86sim/var" || p.endsWith("/sim.env"),
        readdirSync: () => ["device-a64-pool1", "device-a64-pool2"],
        readFileSync: () =>
          "SIMULATOR_DEVICE_NAME=iPhone 17 Pro\nSIMULATOR_MAINSCREEN_WIDTH=804\nSIMULATOR_MAINSCREEN_HEIGHT=1748\nSIMULATOR_MAINSCREEN_SCALE=2\n",
        execFileSync: () => "pool1 stopped\npool2 running\n",
      },
    );

    expect(devices).toHaveLength(2);
    expect(devices[0]!.id).toBe("pool2");
    expect(devices[0]!.state).toBe("Booted");
    expect(devices[1]!.id).toBe("pool1");
    expect(devices[1]!.state).toBe("Shutdown");
  });

  test("acquireLinuxIOSDevice leases from pool, installs app, and releases cleanly", async () => {
    const cmds: string[] = [];
    const lease = await acquireLinuxIOSDevice("agent-sim", {
      appPath: "/tmp/MyApp.app",
      config: { usePool: true, dataDir: "/mnt/x86sim" },
      deps: {
        env: { PATH: "/usr/local/bin" },
        existsSync: (p) => p === "/usr/local/bin/agent-sim" || p.endsWith("/sim.env"),
        readFileSync: () =>
          "SIMULATOR_MAINSCREEN_WIDTH=804\nSIMULATOR_MAINSCREEN_HEIGHT=1748\nSIMULATOR_MAINSCREEN_SCALE=2\n",
        execFileSync: (file, args) => {
          cmds.push(`${file} ${args.join(" ")}`);
          if (args[0] === "pool" && args[1] === "take") return "pool2\n";
          return "";
        },
      },
    });

    expect(lease.deviceName).toBe("pool2");
    expect(lease.fromPool).toBe(true);
    expect(lease.screenWidth).toBe(402);
    expect(lease.screenHeight).toBe(874);
    expect(cmds).toContain("/usr/local/bin/agent-sim --device pool2 install /tmp/MyApp.app");

    await lease.release();
    expect(cmds).toContain("/usr/local/bin/agent-sim pool release pool2");

    // Verify x86sim pool take/release honors X86SIM_POOL and uses --phone for install
    const x86Cmds: string[] = [];
    const x86Lease = await acquireLinuxIOSDevice("x86sim", {
      appPath: "/tmp/App.app",
      config: { usePool: true, dataDir: "/mnt/x86sim" },
      deps: {
        env: { PATH: "/usr/local/bin", X86SIM_POOL: "ci" },
        existsSync: (p) => p === "/usr/local/bin/x86sim" || p.endsWith("/sim.env"),
        readFileSync: () =>
          "SIMULATOR_MAINSCREEN_WIDTH=804\nSIMULATOR_MAINSCREEN_HEIGHT=1748\nSIMULATOR_MAINSCREEN_SCALE=2\n",
        execFileSync: (file, args) => {
          x86Cmds.push(`${file} ${args.join(" ")}`);
          if (args[0] === "pool" && args[1] === "take") return "ci-1\n";
          return "";
        },
      },
    });
    expect(x86Lease.deviceName).toBe("ci-1");
    expect(x86Cmds).toContain("/usr/local/bin/x86sim pool take --pool ci --ttl 1800");
    expect(x86Cmds).toContain("/usr/local/bin/x86sim --phone ci-1 install /tmp/App.app");
    await x86Lease.release();
    expect(x86Cmds).toContain("/usr/local/bin/x86sim pool release ci-1 --pool ci");
  });

  test("probeLinuxIOSSupport validates x86_64 Linux + binaries", () => {
    const wrongArch = probeLinuxIOSSupport({}, { platform: "linux", arch: "arm64" });
    expect(wrongArch.supported).toBe(false);
    expect(wrongArch.reason).toContain("x86-64");

    const ready = probeLinuxIOSSupport(
      { dataDir: "/mnt/x86sim" },
      {
        platform: "linux",
        arch: "x64",
        env: { PATH: "/usr/local/bin" },
        existsSync: (p) => p === "/usr/local/bin/agent-sim" || p === "/mnt/x86sim/var",
        readdirSync: () => [],
        execFileSync: () => "",
      },
    );
    expect(ready.supported).toBe(true);
    expect(ready.preferredBackend).toBe("agent-sim");
    expect(ready.hasRuntimeData).toBe(true);
  });
});

describe("parseLinuxIOSHierarchy & Spana element matcher compatibility", () => {
  test("parses agent-sim snapshot --json and resolves testID, text, disabled, and SpringBoard alerts", () => {
    const root = parseLinuxIOSHierarchy(AGENT_SIM_SNAPSHOT);
    expect(root.id).toBe("com.example.demo");
    expect(root.children).toHaveLength(4);

    const email = findElement(root, { testID: "email-input" });
    expect(email).not.toBeNull();
    expect(email!.role).toBe("textbox");
    expect(email!.editable).toBe(true);
    expect(email!.bounds).toEqual({ x: 20, y: 120, width: 362, height: 44 });

    const signIn = findElement(root, { text: "Sign In" });
    expect(signIn).not.toBeNull();
    expect(signIn!.id).toBe("login-button");
    expect(signIn!.clickable).toBe(true);

    const byRoleSignIn = findElement(root, { role: "button", name: "Sign In" });
    expect(byRoleSignIn).toBeDefined();
    expect(byRoleSignIn!.id).toBe("login-button");

    const byRoleEmail = findElement(root, { role: "textbox", name: "Email" });
    expect(byRoleEmail).toBeDefined();
    expect(byRoleEmail!.id).toBe("email-input");

    const disabledBtn = findElement(root, { testID: "disabled-btn" });
    expect(disabledBtn).not.toBeNull();
    expect(disabledBtn!.enabled).toBe(false);

    const alertAllow = findElement(root, { text: "Allow" });
    expect(alertAllow).not.toBeNull();
    expect(alertAllow!.attributes?.["systemUI"]).toBe("true");
  });

  test("parses x86sim snapshot --json with screen bounds, switches, and offscreen visibility", () => {
    const root = parseLinuxIOSHierarchy(X86SIM_SNAPSHOT);
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 402, height: 874 });

    const heading = findElement(root, { text: "Welcome back" });
    expect(heading).not.toBeNull();
    expect(heading!.id).toBe("home-heading");

    const toggle = findElement(root, { testID: "dark-toggle" });
    expect(toggle).not.toBeNull();
    expect(toggle!.checked).toBe(true);

    // Offscreen elements have visible=false and are excluded by findElement()
    expect(findElement(root, { testID: "hidden-btn" })).toBeUndefined();
    const offscreenNode = root.children?.find((c) => c.id === "hidden-btn");
    expect(offscreenNode).toBeDefined();
    expect(offscreenNode!.visible).toBe(false);
  });
});

describe("createLinuxIOSDriver (agent-sim & x86sim) + full Spana flow execution", () => {
  test("agent-sim backend passes screen points directly and executes a full Spana E2E flow", async () => {
    const recorded: string[] = [];
    let loggedIn = false;

    const execFn: LinuxIOSExecFn = async (file, args) => {
      recorded.push(`${file} ${args.join(" ")}`);
      if (args.includes("snapshot")) {
        return {
          stdout: loggedIn ? X86SIM_SNAPSHOT : AGENT_SIM_SNAPSHOT,
          stderr: "",
        };
      }
      if (args.includes("tap") && args.includes("201") && args.includes("225")) {
        loggedIn = true;
      }
      if (args.includes("screenshot")) {
        const outIdx = args.indexOf("-o");
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        }
      }
      return { stdout: "ok\n", stderr: "" };
    };

    const driver = await Effect.runPromise(
      createLinuxIOSDriver({
        backend: "agent-sim",
        binary: "/usr/local/bin/agent-sim",
        deviceName: "pool1",
        bundleId: "com.example.demo",
        screenWidth: 402,
        screenHeight: 874,
        scale: 2,
        execFn,
      }),
    );

    const loginFlow = flow("linux iOS login flow", async ({ app, expect: ex }) => {
      await app.tap({ testID: "email-input" });
      await app.inputText("anton@spana.dev");
      await app.tap({ testID: "login-button" });
      await ex({ testID: "home-heading" }).toBeVisible();
    });

    const result = await executeFlow(loginFlow, driver, {
      appId: "com.example.demo",
      platform: "ios",
      coordinatorConfig: {
        parse: parseLinuxIOSHierarchy,
        defaults: { timeout: 3000, pollInterval: 20, initialPollInterval: 10 },
        screenWidth: 402,
        screenHeight: 874,
        platform: "ios",
      },
      autoLaunch: true,
    });

    expect(result.status).toBe("passed");
    expect(recorded).toContain("/usr/local/bin/agent-sim --device pool1 launch com.example.demo");
    // Email input frame [20, 120, 362, 44] -> center (201, 142) in screen points
    expect(recorded).toContain("/usr/local/bin/agent-sim --device pool1 tap 201 142");
    expect(recorded).toContain("/usr/local/bin/agent-sim --device pool1 type anton@spana.dev");
    // Login button frame [20, 200, 362, 50] -> center (201, 225) in screen points
    expect(recorded).toContain("/usr/local/bin/agent-sim --device pool1 tap 201 225");

    // Verify screenshot + device controls
    const png = await Effect.runPromise(driver.takeScreenshot());
    expect(Array.from(png)).toEqual([0x89, 0x50, 0x4e, 0x47]);

    await Effect.runPromise(driver.setGeolocation!({ latitude: 59.3293, longitude: 18.0686 }));
    expect(recorded).toContain(
      "/usr/local/bin/agent-sim --device pool1 location set 59.3293000,18.0686000",
    );

    await Effect.runPromise(driver.setPermission!("com.example.demo", "photos", "grant"));
    expect(recorded).toContain(
      "/usr/local/bin/agent-sim --device pool1 privacy grant photos com.example.demo",
    );
  });

  test("x86sim backend scales point coordinates by sim.env scale for pixel-based simtouch commands", async () => {
    const recorded: string[] = [];
    const execFn: LinuxIOSExecFn = async (file, args) => {
      recorded.push(`${file} ${args.join(" ")}`);
      return { stdout: "", stderr: "" };
    };

    const driver = await Effect.runPromise(
      createLinuxIOSDriver({
        backend: "x86sim",
        binary: "/opt/x86sim.AppImage",
        prefixArgs: ["x86sim"],
        deviceName: "qa",
        bundleId: "com.example.demo",
        screenWidth: 402,
        screenHeight: 874,
        scale: 3,
        execFn,
      }),
    );

    await Effect.runPromise(driver.tapAtCoordinate(100, 200));
    expect(recorded).toContain("/opt/x86sim.AppImage x86sim --phone qa tap 300 600");

    await Effect.runPromise(driver.swipe(50, 500, 50, 100, 250));
    expect(recorded).toContain("/opt/x86sim.AppImage x86sim --phone qa swipe 150 1500 150 300 250");

    await Effect.runPromise(driver.openLink("demo://home"));
    expect(recorded).toContain("/opt/x86sim.AppImage x86sim --phone qa openurl demo://home");

    await Effect.runPromise(driver.back());
    expect(recorded).toContain("/opt/x86sim.AppImage x86sim --phone qa swipe back");
  });

  test("fastWebViewReset reuses running app via spana-bridge on subsequent launches", async () => {
    const recorded: string[] = [];
    let cleared = 0;
    let reloaded = 0;
    const bridge: DomChannel = {
      kind: "bridge",
      isConnected: () => true,
      connect: async () => {},
      disconnect: async () => {},
      evaluate: async <T = unknown>() => "ok" as T,
      query: async () => [],
      tapDom: async () => true,
      clearStorage: async () => {
        cleared += 1;
      },
      reload: async () => {
        reloaded += 1;
      },
    };

    const driver = await Effect.runPromise(
      createLinuxIOSDriver({
        backend: "agent-sim",
        binary: "agent-sim",
        deviceName: "p",
        bundleId: "com.example.demo",
        screenWidth: 402,
        screenHeight: 874,
        scale: 2,
        domChannel: bridge,
        execFn: async (file, args) => {
          recorded.push(`${file} ${args.join(" ")}`);
          return { stdout: "", stderr: "" };
        },
      }),
    );

    await Effect.runPromise(driver.launchApp("com.example.demo"));
    await Effect.runPromise(driver.launchApp("com.example.demo"));

    expect(recorded.filter((c) => c.includes(" launch "))).toHaveLength(1);
    expect(cleared).toBe(1);
    expect(reloaded).toBe(1);
  });
});

describe("Config schema & Linux doctor integration", () => {
  test("validateConfig accepts execution.android (redroid) and execution.ios (agent-sim/x86sim)", () => {
    const valid = validateConfig({
      platforms: ["web", "android", "ios"],
      execution: {
        android: {
          engine: "redroid",
          disableAnimations: true,
          adbAddresses: ["127.0.0.1:5555"],
          redroid: {
            image: "redroid/redroid:14.0.0-latest",
            adbPort: 5555,
            gpuMode: "guest",
          },
        },
        ios: {
          engine: "agent-sim",
          linuxSimulator: {
            usePool: true,
            fidelity: "fast",
            dataDir: "/mnt/x86sim",
          },
        },
      },
    });
    expect(valid.execution?.android?.engine).toBe("redroid");
    expect(valid.execution?.ios?.engine).toBe("agent-sim");

    expect(() =>
      validateConfig({
        execution: {
          ios: { engine: "invalid-engine" as any },
        },
      }),
    ).toThrow();
  });

  test("spana doctor reports Linux Android (Redroid/KVM) and Linux iOS (agent-sim) cleanly without requiring macOS tools", async () => {
    const report = await collectDoctorReport({
      platforms: ["android", "ios"],
      probes: {
        hostOs: "linux",
        commandExists: () => false,
        isPortOpen: async () => false,
        listAndroidDevices: () => [],
        listIOSPhysicalDevices: () => [],
        listIOSSimulators: () => [],
        listWarmDaemons: () => [],
        readCapacitorConfig: () => null,
        probeRedroid: () => ({
          supported: true,
          isLinux: true,
          hasDocker: true,
          dockerRunning: true,
          hasBinder: true,
          hasKvm: true,
        }),
        probeLinuxIOS: () => ({
          supported: true,
          isLinux: true,
          arch: "x64",
          agentSimBinary: "/usr/local/bin/agent-sim",
          preferredBackend: "agent-sim",
          dataDir: "/mnt/x86sim",
          hasRuntimeData: true,
          devices: [
            {
              id: "pool1",
              name: "iPhone 17 Pro [pool1]",
              backend: "agent-sim",
              state: "Booted",
              runtime: "iOS 27.2 (Linux)",
              screenWidth: 402,
              screenHeight: 874,
              scale: 2,
            },
          ],
        }),
      },
    });

    expect(report.allGood).toBe(true);
    const iosCheck = report.checks.find((c) => c.name === "ios");
    expect(iosCheck?.status).toBe("ok");
    expect(iosCheck?.message).toContain("agent-sim");
    // Must not emit macOS-only iproxy failure on Linux
    expect(report.checks.find((c) => c.name === "ios-iproxy")).toBeUndefined();

    const androidLinux = report.checks.find((c) => c.name === "android-linux-runtime");
    expect(androidLinux?.status).toBe("ok");
    expect(androidLinux?.message).toContain("Redroid");
  });
});
