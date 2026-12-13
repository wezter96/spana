#!/usr/bin/env bun
import { Option, Predicate, Schema } from "effect";
import { ifTruthy } from "../src/core/compact.js";
import { runEffectPromise } from "../src/effect/runtime.js";
/**
 * Real Physical/Simulator Mobile Device Benchmark for Spana.
 *
 * Measures actual, live end-to-end timings on attached Android (UiAutomator2 + Chrome CDP)
 * and iOS (WebDriverAgent) devices — zero fabricated or hardcoded constants.
 *
 * Usage:
 *   bun packages/spana/scripts/benchmark-mobile-devices.ts --android 47041FDJG000FB
 *   bun packages/spana/scripts/benchmark-mobile-devices.ts --ios-url http://[fd99:7988:6a33::1]:8100 --ios-name "iPhone 17 Pro" --ios-os "27.2.1" --ios-udid 00008150-001A70613AB8401C
 */
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { flow } from "../src/api/flow.js";
import { executeFlow } from "../src/core/engine.js";
import { setupUiAutomator2 } from "../src/drivers/uiautomator2/installer.js";
import { createUiAutomator2Driver } from "../src/drivers/uiautomator2/driver.js";
import { parseAndroidHierarchy } from "../src/drivers/uiautomator2/pagesource.js";
import { createWDADriver } from "../src/drivers/wda/driver.js";
import { parseIOSHierarchy } from "../src/drivers/wda/pagesource.js";
import { createLightweightCdpDriver } from "../src/drivers/cdp-browser.js";
import { parseWebHierarchy } from "../src/drivers/playwright-parser.js";
import { allocateFreePort } from "../src/core/port-allocator.js";
type BenchDriver = Parameters<typeof executeFlow>[1];

type HierarchyNode = ReturnType<typeof parseAndroidHierarchy>;

const ExistingBenchmarksJsonSchema = Schema.fromJsonString(Schema.JsonObject);

const CHROME_BENCH_HTML = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Spana Mobile Bench</title></head><body>
  <div id="login-view">
    <input data-testid="email" type="email" />
    <input data-testid="password" type="password" />
    <button data-testid="signin" type="button">Sign In</button>
  </div>
  <div id="app-view" style="display:none">
    <h1 data-testid="welcome">Dashboard Ready</h1>
    <input data-testid="task-input" type="text" />
    <button data-testid="add-task" type="button">Add Task</button>
    <ul data-testid="task-list"></ul>
  </div>
  <script>
    const render = () => {
      const authed = Boolean(localStorage.getItem("spana_token"));
      document.getElementById("login-view").style.display = authed ? "none" : "block";
      document.getElementById("app-view").style.display = authed ? "block" : "none";
    };
    document.querySelector('[data-testid="signin"]').onclick = () => {
      localStorage.setItem("spana_token", "live-mobile-token");
      render();
    };
    document.querySelector('[data-testid="add-task"]').onclick = () => {
      const inp = document.querySelector('[data-testid="task-input"]');
      const li = document.createElement("li");
      li.setAttribute("data-testid", "task-item");
      li.textContent = inp.value;
      document.querySelector('[data-testid="task-list"]').appendChild(li);
      inp.value = "";
    };
    render();
  </script>
</body></html>`;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const midVal = sorted[mid] ?? 0;
  const prevVal = sorted[mid - 1] ?? midVal;
  return sorted.length % 2 === 1 ? midVal : Math.round((prevVal + midVal) / 2);
}

function countNodes(node: HierarchyNode | undefined): number {
  if (!node) return 0;
  let total = 1;
  for (const child of node.children ?? []) {
    total += countNodes(child);
  }
  return total;
}

function collectSampleLabels(node: HierarchyNode, out: string[]): void {
  if (node.text) out.push(node.text);
  else if (node.accessibilityLabel) out.push(node.accessibilityLabel);
  for (const child of node.children ?? []) {
    collectSampleLabels(child, out);
  }
}

async function runSequential<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  index = 0,
  results: R[] = [],
): Promise<R[]> {
  if (index >= items.length) return results;
  const item = items[index];
  if (item === undefined) return results;
  results.push(await fn(item, index));
  return runSequential(items, fn, index + 1, results);
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

function adb(serial: string, args: string[]): string {
  return execFileSync("adb", ["-s", serial, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: process.env.SPANA_ADB_HOME ?? "/tmp/spana-adb-home" },
  }).trim();
}

export interface AndroidDeviceBenchmarkResult {
  measuredAt: string;
  platform: "android";
  deviceType: "physical" | "emulator";
  model: string;
  osVersion: string;
  serial: string;
  screen: { width: number; height: number };
  coldDaemonSetupMs: number;
  warmDaemonReuseMs: number;
  dumpHierarchy: {
    samplesMs: number[];
    medianMs: number;
    avgBytes: number;
    avgNodes: number;
  };
  takeScreenshot: {
    samplesMs: number[];
    medianMs: number;
    avgBytes: number;
  };
  native5FlowsSettings: {
    flowCount: number;
    totalMs: number;
    avgFlowMs: number;
    perFlowMs: number[];
    passed: number;
  };
  chromeCdp5Flows?: {
    flowCount: number;
    uiLoginTotalMs: number;
    uiLoginAvgFlowMs: number;
    stateInjectTotalMs: number;
    stateInjectAvgFlowMs: number;
    speedup: number;
  };
}

export interface IOSDeviceBenchmarkResult {
  measuredAt: string;
  platform: "ios";
  deviceType: "physical" | "simulator";
  model: string;
  osVersion: string;
  udid: string;
  screen: { width: number; height: number };
  sessionInitMs: number;
  dumpHierarchy: {
    samplesMs: number[];
    medianMs: number;
    avgBytes: number;
    avgNodes: number;
  };
  takeScreenshot: {
    samplesMs: number[];
    medianMs: number;
    avgBytes: number;
  };
  native5FlowsSettings: {
    flowCount: number;
    totalMs: number;
    avgFlowMs: number;
    perFlowMs: number[];
    passed: number;
  };
}

interface MobileBenchmarksFile {
  android?: AndroidDeviceBenchmarkResult;
  ios?: IOSDeviceBenchmarkResult;
  iosSimulator?: IOSDeviceBenchmarkResult;
}

async function measureDumpHierarchy(
  driver: BenchDriver,
  parseHierarchy: (xml: string) => HierarchyNode,
  onFirstTree?: (tree: HierarchyNode) => void,
): Promise<AndroidDeviceBenchmarkResult["dumpHierarchy"]> {
  let totalXmlBytes = 0;
  let totalNodes = 0;
  const samplesMs = await runSequential([0, 1, 2, 3, 4], async (index) => {
    const t0 = performance.now();
    const xml = await runEffectPromise(driver.dumpHierarchy);
    const elapsed = Math.round(performance.now() - t0);
    totalXmlBytes += xml.length;
    const tree = parseHierarchy(xml);
    totalNodes += countNodes(tree);
    if (index === 0) onFirstTree?.(tree);
    return elapsed;
  });
  console.log(
    `  dumpHierarchy (5 runs): median=${median(samplesMs)}ms samples=[${samplesMs.join(",")}]`,
  );
  return {
    samplesMs,
    medianMs: median(samplesMs),
    avgBytes: Math.round(totalXmlBytes / samplesMs.length),
    avgNodes: Math.round(totalNodes / samplesMs.length),
  };
}

async function measureScreenshots(
  driver: BenchDriver,
): Promise<AndroidDeviceBenchmarkResult["takeScreenshot"]> {
  let totalPngBytes = 0;
  const samplesMs = await runSequential([0, 1, 2, 3, 4], async () => {
    const t0 = performance.now();
    const png = await runEffectPromise(driver.takeScreenshot);
    const elapsed = Math.round(performance.now() - t0);
    totalPngBytes += png.byteLength;
    return elapsed;
  });
  console.log(
    `  takeScreenshot (5 runs): median=${median(samplesMs)}ms samples=[${samplesMs.join(",")}]`,
  );
  return {
    samplesMs,
    medianMs: median(samplesMs),
    avgBytes: Math.round(totalPngBytes / samplesMs.length),
  };
}

async function runAndroidSettingsFlows(
  driver: BenchDriver,
  info: { screenWidth: number; screenHeight: number },
): Promise<AndroidDeviceBenchmarkResult["native5FlowsSettings"]> {
  const targetSections = [
    { menu: "Display and touch", verify: "Brightness level" },
    { menu: "Sound and vibration", verify: "Media volume" },
    { menu: "Notifications", verify: "Notification history" },
    { menu: "Apps", verify: "Default apps" },
    { menu: "Connected devices", verify: "Pair new device" },
  ];

  let passed = 0;
  const suiteT0 = performance.now();
  const perFlowMs = await runSequential(targetSections, async (sec, i) => {
    const f = flow(`Android Settings flow ${i + 1}: ${sec.menu}`, async ({ app, expect }) => {
      await app.launch();
      await expect({ text: sec.menu }).toBeVisible({ timeout: 8000 });
      await app.tap({ text: sec.menu }, { timeout: 8000 });
      await expect({ text: sec.verify }).toBeVisible({ timeout: 8000 });
      await app.back();
      await expect({ text: "Search Settings" }).toBeVisible({ timeout: 8000 });
    });
    const fT0 = performance.now();
    const res = await executeFlow(f, driver, {
      appId: "com.android.settings",
      platform: "android",
      coordinatorConfig: {
        parse: parseAndroidHierarchy,
        platform: "android",
        screenWidth: info.screenWidth,
        screenHeight: info.screenHeight,
      },
      autoLaunch: false,
      flowTimeout: 30_000,
    });
    const elapsed = Math.round(performance.now() - fT0);
    if (res.status === "passed") {
      passed += 1;
      console.log(`  Flow ${i + 1} (${sec.menu}): PASS in ${elapsed}ms`);
    } else {
      console.log(`  Flow ${i + 1} (${sec.menu}): FAIL (${res.error?.message}) in ${elapsed}ms`);
    }
    return elapsed;
  });
  const totalMs = Math.round(performance.now() - suiteT0);
  return {
    flowCount: targetSections.length,
    totalMs,
    avgFlowMs: Math.round(totalMs / targetSections.length),
    perFlowMs,
    passed,
  };
}

async function startChromeBenchServer(): Promise<{ server: Server; webPort: number }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(CHROME_BENCH_HTML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
  return { server, webPort: addr.port };
}

async function runChromeUiLoginFlows(cdpDriver: BenchDriver, webPort: number): Promise<number> {
  const emailSelector = { testID: "email" };
  const passwordSelector = { testID: "password" };
  const taskInputSelector = { testID: "task-input" };
  const uiT0 = performance.now();
  await runSequential([0, 1, 2, 3, 4], async (i) => {
    const f = flow(`Pixel Chrome UI Login ${i + 1}`, async ({ app, expect }) => {
      const fillField = app.fill.bind(app);
      await app.clearStorage();
      await app.openLink(`http://127.0.0.1:${webPort}/?run=${i}`);
      await fillField(emailSelector, `user${i}@spana.dev`);
      await fillField(passwordSelector, "secret-123");
      await app.tap({ testID: "signin" }, { tapMode: "dom" });
      await expect({ testID: "welcome" }).toBeVisible();
      await fillField(taskInputSelector, `Task ${i}`);
      await app.tap({ testID: "add-task" }, { tapMode: "dom" });
      await expect({ testID: "task-item" }).toHaveText(`Task ${i}`);
    });
    const res = await executeFlow(f, cdpDriver, {
      appId: `http://127.0.0.1:${webPort}`,
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
      autoLaunch: false,
      flowTimeout: 20_000,
    });
    if (res.status !== "passed") throw new Error(res.error?.message);
  });
  return Math.round(performance.now() - uiT0);
}

async function runChromeStateInjectFlows(cdpDriver: BenchDriver, webPort: number): Promise<number> {
  const taskInputSelector = { testID: "task-input" };
  const injT0 = performance.now();
  await runSequential([0, 1, 2, 3, 4], async (i) => {
    const f = flow(`Pixel Chrome State Inject ${i + 1}`, async ({ app, expect }) => {
      const fillField = app.fill.bind(app);
      await app.setStorage({ localStorage: { spana_token: "live-mobile-token" } });
      await app.openLink(`http://127.0.0.1:${webPort}/?inject=${i}`);
      await expect({ testID: "welcome" }).toBeVisible();
      await fillField(taskInputSelector, `Fast ${i}`);
      await app.tap({ testID: "add-task" }, { tapMode: "dom" });
      await expect({ testID: "task-item" }).toHaveText(`Fast ${i}`);
    });
    const res = await executeFlow(f, cdpDriver, {
      appId: `http://127.0.0.1:${webPort}`,
      platform: "web",
      coordinatorConfig: { parse: parseWebHierarchy, platform: "web" },
      autoLaunch: false,
      flowTimeout: 20_000,
    });
    if (res.status !== "passed") throw new Error(res.error?.message);
  });
  return Math.round(performance.now() - injT0);
}

function cleanupChromePortForwards(serial: string, webPort: number, cdpHostPort: number): void {
  try {
    adb(serial, ["reverse", "--remove", `tcp:${webPort}`]);
    adb(serial, ["forward", "--remove", `tcp:${cdpHostPort}`]);
  } catch {
    // ignore
  }
}

async function runAndroidChromeCdpBenchmark(
  serial: string,
): Promise<AndroidDeviceBenchmarkResult["chromeCdp5Flows"]> {
  try {
    const { server, webPort } = await startChromeBenchServer();
    const cdpHostPort = await allocateFreePort(9422);

    adb(serial, ["reverse", `tcp:${webPort}`, `tcp:${webPort}`]);
    adb(serial, ["forward", `tcp:${cdpHostPort}`, "localabstract:chrome_devtools_remote"]);
    adb(serial, [
      "shell",
      "am",
      "start",
      "-n",
      "com.android.chrome/com.google.android.apps.chrome.Main",
      "-d",
      `http://127.0.0.1:${webPort}/`,
    ]);
    await new Promise((r) => setTimeout(r, 1200));

    const cdpDriver = await runEffectPromise(
      createLightweightCdpDriver({
        cdpUrl: `http://127.0.0.1:${cdpHostPort}`,
        baseUrl: `http://127.0.0.1:${webPort}`,
        engineLabel: "android-chrome-cdp",
        useBrowserContexts: false,
      }),
    );

    try {
      const uiLoginTotalMs = await runChromeUiLoginFlows(cdpDriver, webPort);
      const stateInjectTotalMs = await runChromeStateInjectFlows(cdpDriver, webPort);
      const summary = {
        flowCount: 5,
        uiLoginTotalMs,
        uiLoginAvgFlowMs: Math.round(uiLoginTotalMs / 5),
        stateInjectTotalMs,
        stateInjectAvgFlowMs: Math.round(stateInjectTotalMs / 5),
        speedup: Number((uiLoginTotalMs / Math.max(1, stateInjectTotalMs)).toFixed(2)),
      };
      console.log(
        `  Pixel Chrome CDP 5-flow: UI-login=${uiLoginTotalMs}ms (${summary.uiLoginAvgFlowMs}ms/flow), state-inject=${stateInjectTotalMs}ms (${summary.stateInjectAvgFlowMs}ms/flow), speedup=${summary.speedup}x`,
      );
      return summary;
    } finally {
      await runEffectPromise(cdpDriver.killApp("")).catch(() => {});
      cleanupChromePortForwards(serial, webPort, cdpHostPort);
      await new Promise<void>((r) => server.close(() => r()));
    }
  } catch (err) {
    const message = Predicate.isError(err)
      ? err.message
      : typeof err === "string"
        ? err
        : JSON.stringify(err);
    console.warn(`  Pixel Chrome CDP benchmark skipped: ${message}`);
    return undefined;
  }
}

async function stopBenchmarkDaemons(stateFile: string): Promise<void> {
  try {
    const { stopAllWarmDaemons } = await import("../src/runtime/daemon-manager.js");
    stopAllWarmDaemons(stateFile);
  } catch {
    // ignore
  }
}

async function runAndroidBenchmark(serial: string): Promise<AndroidDeviceBenchmarkResult> {
  const model = adb(serial, ["shell", "getprop", "ro.product.model"]);
  const osVersion = adb(serial, ["shell", "getprop", "ro.build.version.release"]);
  const isEmulator = serial.startsWith("emulator-");

  console.log(
    `\n=== Running LIVE Android benchmark on ${model} (Android ${osVersion}, ${serial}) ===`,
  );

  const port = await allocateFreePort(8210);
  const stateFile = `/tmp/spana-bench-android-${Date.now()}.json`;

  const coldStart = performance.now();
  const conn = await setupUiAutomator2(serial, port, { warm: true, daemonStateFile: stateFile });
  const coldDaemonSetupMs = Math.round(performance.now() - coldStart);
  console.log(`  Cold UiAutomator2 daemon start: ${coldDaemonSetupMs}ms`);

  const warmStart = performance.now();
  const warmConn = await setupUiAutomator2(serial, port, {
    warm: true,
    daemonStateFile: stateFile,
  });
  const warmDaemonReuseMs = Math.round(performance.now() - warmStart);
  console.log(
    `  Warm UiAutomator2 daemon reuse: ${warmDaemonReuseMs}ms (reused=${warmConn.reusedWarmDaemon})`,
  );

  const driver = await runEffectPromise(
    createUiAutomator2Driver(conn.host, conn.port, serial, "com.android.settings"),
  );
  const info = await runEffectPromise(driver.getDeviceInfo);

  try {
    await runEffectPromise(driver.launchApp("com.android.settings"));
    await new Promise((r) => setTimeout(r, 800));

    const dumpHierarchy = await measureDumpHierarchy(driver, parseAndroidHierarchy);
    const takeScreenshot = await measureScreenshots(driver);
    const native5FlowsSettings = await runAndroidSettingsFlows(driver, info);
    const chromeCdp5Flows = await runAndroidChromeCdpBenchmark(serial);

    return {
      measuredAt: new Date().toISOString(),
      platform: "android",
      deviceType: isEmulator ? "emulator" : "physical",
      model,
      osVersion,
      serial,
      screen: { width: info.screenWidth, height: info.screenHeight },
      coldDaemonSetupMs,
      warmDaemonReuseMs,
      dumpHierarchy,
      takeScreenshot,
      native5FlowsSettings,
      ...ifTruthy(chromeCdp5Flows, (v) => ({ chromeCdp5Flows: v })),
    };
  } finally {
    await runEffectPromise(driver.killApp("com.android.settings")).catch(() => {});
    await stopBenchmarkDaemons(stateFile);
    conn.cleanup();
  }
}

async function runIOSSettingsFlows(
  driver: BenchDriver,
  info: { screenWidth: number; screenHeight: number },
  deviceType: "physical" | "simulator",
): Promise<IOSDeviceBenchmarkResult["native5FlowsSettings"]> {
  // On physical iOS devices, avoid carrier-entitlement panes (Personal Hotspot / Mobile Service)
  // that trigger live cellular network calls and can stall XCUITest/WDA.
  const sections: Array<{ menu: string; verify: string; scrollFirst?: boolean }> =
    deviceType === "physical"
      ? [
          { menu: "Wi-Fi", verify: "Wi-Fi" },
          { menu: "Bluetooth", verify: "Bluetooth" },
          { menu: "Battery", verify: "Battery" },
          { menu: "General", verify: "About", scrollFirst: true },
          { menu: "General", verify: "Software Update", scrollFirst: true },
        ]
      : [
          { menu: "General", verify: "About" },
          { menu: "General", verify: "Software Update" },
          { menu: "General", verify: "Language & Region" },
          { menu: "General", verify: "Keyboard" },
          { menu: "General", verify: "Fonts" },
        ];

  let passed = 0;
  const suiteT0 = performance.now();
  const perFlowMs = await runSequential(sections, async (sec, i) => {
    const f = flow(
      `iOS Settings flow ${i + 1}: ${sec.menu} > ${sec.verify}`,
      async ({ app, expect }) => {
        await app.stop();
        await app.launch();
        if (sec.scrollFirst) {
          await app.swipe("up");
        }
        await expect({ text: sec.menu }).toBeVisible({ timeout: 8000 });
        await app.tap({ text: sec.menu }, { timeout: 8000 });
        await expect({ text: sec.verify }).toBeVisible({ timeout: 8000 });
      },
    );
    const fT0 = performance.now();
    const res = await executeFlow(f, driver, {
      appId: "com.apple.Preferences",
      platform: "ios",
      coordinatorConfig: {
        parse: parseIOSHierarchy,
        platform: "ios",
        screenWidth: info.screenWidth,
        screenHeight: info.screenHeight,
      },
      autoLaunch: false,
      flowTimeout: 30_000,
    });
    const elapsed = Math.round(performance.now() - fT0);
    if (res.status === "passed") {
      passed += 1;
      console.log(`  Flow ${i + 1} (${sec.verify}): PASS in ${elapsed}ms`);
    } else {
      console.log(`  Flow ${i + 1} (${sec.verify}): FAIL (${res.error?.message}) in ${elapsed}ms`);
    }
    return elapsed;
  });
  const totalMs = Math.round(performance.now() - suiteT0);
  return {
    flowCount: sections.length,
    totalMs,
    avgFlowMs: Math.round(totalMs / sections.length),
    perFlowMs,
    passed,
  };
}

async function runIOSBenchmark(opts: {
  wdaHost: string;
  wdaPort: number;
  model: string;
  osVersion: string;
  udid: string;
  deviceType: "physical" | "simulator";
}): Promise<IOSDeviceBenchmarkResult> {
  console.log(
    `\n=== Running LIVE iOS benchmark on ${opts.model} (iOS ${opts.osVersion}, ${opts.deviceType}) via WDA ${opts.wdaHost}:${opts.wdaPort} ===`,
  );

  const initT0 = performance.now();
  const driver = await runEffectPromise(
    createWDADriver(
      opts.wdaHost,
      opts.wdaPort,
      "com.apple.Preferences",
      opts.deviceType === "simulator" ? opts.udid : undefined,
      60,
    ),
  );
  const info = await runEffectPromise(driver.getDeviceInfo);
  const sessionInitMs = Math.round(performance.now() - initT0);
  console.log(`  WDA session init: ${sessionInitMs}ms (${info.screenWidth}x${info.screenHeight})`);

  try {
    await runEffectPromise(driver.launchApp("com.apple.Preferences"));
    await new Promise((r) => setTimeout(r, 800));

    const sampleLabels: string[] = [];
    const dumpHierarchy = await measureDumpHierarchy(driver, parseIOSHierarchy, (tree) => {
      collectSampleLabels(tree, sampleLabels);
    });
    console.log(`  sample Settings labels: ${sampleLabels.slice(0, 15).join(", ")}`);

    const takeScreenshot = await measureScreenshots(driver);
    const native5FlowsSettings = await runIOSSettingsFlows(driver, info, opts.deviceType);

    return {
      measuredAt: new Date().toISOString(),
      platform: "ios",
      deviceType: opts.deviceType,
      model: opts.model,
      osVersion: opts.osVersion,
      udid: opts.udid,
      screen: { width: info.screenWidth, height: info.screenHeight },
      sessionInitMs,
      dumpHierarchy,
      takeScreenshot,
      native5FlowsSettings,
    };
  } finally {
    await runEffectPromise(driver.killApp("com.apple.Preferences")).catch(() => {});
  }
}

interface ParsedBenchArgs {
  androidSerial: string | undefined;
  iosHost: string | undefined;
  iosPort: number;
  iosModel: string;
  iosOs: string;
  iosUdid: string;
  iosType: "physical" | "simulator";
}

function parseBenchArgs(): ParsedBenchArgs {
  const iosPortArg = parseArg("--ios-port");
  return {
    androidSerial: parseArg("--android"),
    iosHost: parseArg("--ios-host"),
    iosPort: iosPortArg ? Number.parseInt(iosPortArg, 10) : 8100,
    iosModel: parseArg("--ios-model") ?? "iPhone",
    iosOs: parseArg("--ios-os") ?? "unknown",
    iosUdid: parseArg("--ios-udid") ?? "unknown",
    iosType: parseArg("--ios-type") === "simulator" ? "simulator" : "physical",
  };
}

function loadExistingBenchmarks(outPath: string): MobileBenchmarksFile {
  const existing: MobileBenchmarksFile = {};
  if (!existsSync(outPath)) return existing;
  const parsed = Schema.decodeOption(ExistingBenchmarksJsonSchema)(readFileSync(outPath, "utf8"));
  if (Option.isSome(parsed)) {
    Object.assign(existing, parsed.value);
  }
  return existing;
}

async function main() {
  const args = parseBenchArgs();
  const outPath = resolve(
    import.meta.dirname,
    "../../../benchmarks/framework-comparison/mobile-devices.json",
  );
  mkdirSync(resolve(outPath, ".."), { recursive: true });
  const existing = loadExistingBenchmarks(outPath);

  if (args.androidSerial) {
    existing.android = await runAndroidBenchmark(args.androidSerial);
  }
  if (args.iosHost) {
    const iosRes = await runIOSBenchmark({
      wdaHost: args.iosHost,
      wdaPort: args.iosPort,
      model: args.iosModel,
      osVersion: args.iosOs,
      udid: args.iosUdid,
      deviceType: args.iosType,
    });
    if (args.iosType === "simulator") {
      existing.iosSimulator = iosRes;
    } else {
      existing.ios = iosRes;
    }
  }

  writeFileSync(outPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  console.log(`\nSaved live mobile device benchmarks to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
