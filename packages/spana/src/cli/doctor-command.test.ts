import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { collectDoctorReport, runDoctorCommand } from "./doctor-command.js";

let fixtureDir = "";
let emptyConfigPath = "";
let playwrightConfigPath = "";

function writeConfig(name: string, source: string): string {
  const path = join(fixtureDir, name);
  writeFileSync(path, source);
  return path;
}

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "spana-doctor-"));
  emptyConfigPath = writeConfig("empty.config.ts", "export default {};\n");
  playwrightConfigPath = writeConfig(
    "playwright.config.ts",
    'export default { execution: { web: { engine: "playwright" } } };\n',
  );
});

const quietProbes = {
  isPortOpen: async () => false,
  commandExists: () => false,
  listIOSPhysicalDevices: () => [],
  listIOSSimulators: () => [],
  listAndroidDevices: () => [],
  getAndroidWebViewVersion: () => null,
  getAndroidWebViewSockets: () => [],
  listWarmDaemons: () => [],
  readCapacitorConfig: () => null,
  checkPlaywright: async () => ({ available: true, hasElectron: true }),
  findChromium: async () => undefined,
  findElectron: async () => undefined,
  probeHttp: async () => false,
  hostOs: "linux" as const,
  cwd: "/tmp",
};

describe("collectDoctorReport", () => {
  test("collects exact static Linux and WASM checks without environment probes", async () => {
    const report = await collectDoctorReport({
      configPath: emptyConfigPath,
      platforms: ["linux", "wasm"],
      probes: quietProbes,
    });

    expect(report.allGood).toBe(true);
    expect(report.warmDaemons).toEqual([]);
    expect(report.checks).toEqual([
      {
        name: "config",
        status: "ok",
        message: `Config is valid (${emptyConfigPath})`,
      },
      {
        name: "linux-o-negative",
        status: "ok",
        message: "Linux native O-negative driver ready",
      },
      {
        name: "wasm-runtime",
        status: "ok",
        message: "Headless WebAssembly runtime ready",
      },
    ]);
    expect(report.matrix.map((entry) => entry.platform)).toEqual(["linux", "wasm"]);
  });

  test("reports exact Android device, WebView, warm-daemon, and Capacitor states", async () => {
    const report = await collectDoctorReport({
      configPath: emptyConfigPath,
      platforms: ["android"],
      probes: {
        ...quietProbes,
        isPortOpen: async (_host, port) => port === 8200,
        listAndroidDevices: () => [{ serial: "emulator-5554", state: "device", type: "emulator" }],
        getAndroidWebViewVersion: () => "144.0.1",
        getAndroidWebViewSockets: () => [{ socketName: "webview_devtools_remote_123", pid: 123 }],
        listWarmDaemons: () => [
          {
            kind: "uiautomator2",
            deviceId: "emulator-5554",
            host: "127.0.0.1",
            port: 8200,
            startedAt: "2026-12-29T12:00:00.000Z",
          },
        ],
        readCapacitorConfig: () => "export default {};",
      },
    });

    expect(report.allGood).toBe(true);
    expect(report.checks).toEqual([
      { name: "config", status: "ok", message: `Config is valid (${emptyConfigPath})` },
      {
        name: "capacitor-webview-config",
        status: "warn",
        message: "Capacitor config detected without android.webContentsDebuggingEnabled: true",
        fix: "Set `android: { webContentsDebuggingEnabled: true }` in capacitor.config.ts (or include spana-bridge in test builds).",
      },
      {
        name: "android",
        status: "ok",
        message: "1 Android device(s) connected (emulator-5554)",
      },
      {
        name: "android-webview-version (emulator-5554)",
        status: "ok",
        message:
          "Android System WebView / Chrome 144.0.1 (direct CDP does not need a matching chromedriver)",
      },
      {
        name: "android-webview-inspectable (emulator-5554)",
        status: "ok",
        message: "1 inspectable WebView socket(s): webview_devtools_remote_123",
      },
      {
        name: "port-8200",
        status: "ok",
        message: "Warm UiAutomator2 daemon already listening on :8200 (emulator-5554)",
      },
    ]);
  });

  test("fails network-only iOS USB transport deterministically", async () => {
    const report = await collectDoctorReport({
      configPath: emptyConfigPath,
      platforms: ["ios"],
      probes: {
        ...quietProbes,
        listIOSPhysicalDevices: () => [
          { udid: "device-1", name: "Anton iPhone", connectionType: "Network" },
        ],
      },
    });

    expect(report.allGood).toBe(false);
    expect(report.checks).toEqual([
      { name: "config", status: "ok", message: `Config is valid (${emptyConfigPath})` },
      {
        name: "ios-usb-transport",
        status: "fail",
        message:
          "Network-only iOS device(s) detected: Anton iPhone (Network). Direct WDA + iproxy requires a USB cable.",
        fix: "Connect the iPhone/iPad over USB (not Wi-Fi only) so iproxy can tunnel port 8100.",
      },
      {
        name: "ios",
        status: "warn",
        message: "No iOS simulators or USB devices available",
        fix: "Install Xcode Simulator runtimes or connect an iPhone via USB.",
      },
      {
        name: "ios-agent-sim",
        status: "warn",
        message: "agent-sim not found (install to run iOS Simulators on Linux without a Mac)",
        fix: "Install agent-sim (https://github.com/Developing-Gamer/agent-sim) and run `agent-sim setup`.",
      },
      {
        name: "ios-iproxy",
        status: "warn",
        message: "iproxy not found (required for physical iPhones)",
        fix: "Install via Homebrew: `brew install libimobiledevice`",
      },
      {
        name: "ios-webkit-inspector",
        status: "warn",
        message:
          "ios_webkit_debug_proxy not installed (WKWebView direct DOM falls back to spana-bridge)",
        fix: "Install `brew install ios-webkit-debug-proxy` or include `spana-bridge` in test builds.",
      },
    ]);
  });
});

describe("runDoctorCommand", () => {
  test("prints the exact machine failure contract and returns false for failed checks", async () => {
    const output: string[] = [];
    const originalLog: typeof console.log = Reflect.get(console, "log");
    Reflect.set(console, "log", (value: unknown) => {
      output.push(String(value));
    });
    let result = false;
    try {
      result = await runDoctorCommand({
        configPath: playwrightConfigPath,
        platforms: ["web"],
        json: true,
        pretty: false,
        probes: {
          ...quietProbes,
          checkPlaywright: async () => ({ available: false, hasElectron: false }),
        },
      });
    } finally {
      Reflect.set(console, "log", originalLog);
    }

    expect(result).toBe(false);
    expect(output).toHaveLength(1);
    const payload = uncheckedCast<{
      schemaVersion: number;
      command: string;
      success: boolean;
      error: Record<string, string>;
      data: { allGood: boolean; checks: Array<Record<string, string>> };
    }>(JSON.parse(output[0] ?? ""));
    expect(payload.schemaVersion).toBe(1);
    expect(payload.command).toBe("doctor");
    expect(payload.success).toBe(false);
    expect(payload.error).toEqual({
      errorCode: "DOCTOR_CHECKS_FAILED",
      message: "1 doctor check(s) failed.",
      suggestedFix: "Inspect the failed checks, apply their fixes, then rerun `spana doctor`.",
      docsUrl: "https://wezter96.github.io/spana/cli/commands",
    });
    expect(payload.data.allGood).toBe(false);
    expect(payload.data.checks.map((check) => check["name"])).toEqual(["config", "web"]);
    expect(payload.data.checks[1]).toEqual({
      name: "web",
      status: "fail",
      message: "This config uses the Playwright engine, but playwright-core is not installed",
      fix: 'Run `npm install playwright-core` and `npx playwright install`, or use Chromium on engine "cdp".',
    });
  });
});
