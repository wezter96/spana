import { ifTruthy } from "../../core/compact.js";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import type { LaunchOptions, RawDriverService } from "../raw-driver.js";
import { formatIOSLaunchArguments } from "../wda/driver.js";
import { parseAgentSimHierarchy } from "./snapshot.js";
import {
  readAgentSimScreenInfo,
  resolveSimHidSocketPath,
  SimHidSocketClient,
  type AgentSimOrientation,
} from "./simhid.js";

type AgentSimRunner = (args: string[], timeoutMs?: number) => Promise<string>;

interface ScreenSize {
  readonly width: number;
  readonly height: number;
}

interface AgentSimDriverOptions {
  /** Named `agent-sim` phone (`--device <name>`, defaults to `$AGENT_SIM_DEVICE` or default phone). */
  device?: string;
  /** Path to the `agent-sim` binary (default: `"agent-sim"` resolved via `PATH`). */
  binaryPath?: string;
  /** Optional DOM channel (e.g. `spana-bridge` WebSocket) for hybrid WebView DOM access. */
  domChannel?: DomChannel;
  /** Custom command runner (primarily for unit tests). */
  runner?: AgentSimRunner;
  /** Optional direct `simhid.sock` path (or `false` to force CLI-only input). Auto-detected when omitted. */
  simHidSocketPath?: string | false;
  /** Default logical screen size fallback if not yet observed from a screenshot. */
  defaultScreenSize?: ScreenSize;
}

type AgentSimKeyAction =
  | { readonly kind: "press"; readonly button: string }
  | { readonly kind: "type"; readonly text: string; readonly keys?: boolean };

interface AgentSimState {
  readonly bundleId: string;
  readonly device: string | undefined;
  readonly run: AgentSimRunner;
  readonly hasExactScreenSize: boolean;
  readonly deviceDisplayName: string;
  readonly domChannel: DomChannel | undefined;
  currentContext: string;
  currentOrientation: AgentSimOrientation;
  screenSize: ScreenSize;
  simHid: SimHidSocketClient | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SCREEN: ScreenSize = { width: 393, height: 852 };

const AGENT_SIM_KEY_MAP = new Map<string, AgentSimKeyAction>([
  ["home", { kind: "press", button: "home" }],
  ["lock", { kind: "press", button: "lock" }],
  ["power", { kind: "press", button: "lock" }],
  ["volumeup", { kind: "press", button: "volup" }],
  ["volume_up", { kind: "press", button: "volup" }],
  ["volumedown", { kind: "press", button: "voldown" }],
  ["volume_down", { kind: "press", button: "voldown" }],
  ["enter", { kind: "type", text: "\n" }],
  ["return", { kind: "type", text: "\n" }],
  ["tab", { kind: "type", text: "\t", keys: true }],
  ["backspace", { kind: "type", text: "\u0008", keys: true }],
  ["delete", { kind: "type", text: "\u0008", keys: true }],
  ["space", { kind: "type", text: " " }],
]);

/** Check whether the `agent-sim` CLI is installed and reachable on PATH (or at `binaryPath`). */
export function isAgentSimAvailable(binaryPath = "agent-sim"): boolean {
  const agentSimBin = binaryPath;
  const result = spawnSync(agentSimBin, ["--version"], { stdio: "ignore", timeout: 3000 });
  return result.error === undefined && result.status === 0;
}

function createExecRunner(binaryPath: string, device?: string): AgentSimRunner {
  return (args, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    const fullArgs = device ? ["--device", device, ...args] : args;
    return new Promise<string>((resolve, reject) => {
      execFile(
        binaryPath,
        fullArgs,
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr.trim() || err.message;
            reject(new Error(`agent-sim ${args.join(" ")} failed: ${detail}`));
            return;
          }
          resolve(stdout);
        },
      );
    });
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapKeyToAgentSim(key: string): AgentSimKeyAction {
  return AGENT_SIM_KEY_MAP.get(key.toLowerCase()) ?? { kind: "type", text: key };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "spana-agent-sim-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("agent-sim gesture coordinates and durations must be finite");
  }
  return value;
}

function agentSimEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `agent-sim ${label} failed: ${formatError(e)}` }),
  });
}

function resolveInitialSimHidPath(
  device: string | undefined,
  options?: AgentSimDriverOptions,
): string | null {
  if (options?.simHidSocketPath === false) return null;
  if (options?.simHidSocketPath !== undefined) return options.simHidSocketPath;
  return options?.runner ? null : resolveSimHidSocketPath(device);
}

function resolveInitialScreen(
  simEnvScreen: ReturnType<typeof readAgentSimScreenInfo>,
  options?: AgentSimDriverOptions,
): ScreenSize {
  if (options?.defaultScreenSize) return options.defaultScreenSize;
  if (simEnvScreen) return { width: simEnvScreen.width, height: simEnvScreen.height };
  return DEFAULT_SCREEN;
}

function initAgentSimState(bundleId: string, options?: AgentSimDriverOptions): AgentSimState {
  const binaryPath = options?.binaryPath ?? "agent-sim";
  const device = options?.device ?? process.env["AGENT_SIM_DEVICE"] ?? undefined;
  const run = options?.runner ?? createExecRunner(binaryPath, device);
  const simEnvScreen = options?.runner ? null : readAgentSimScreenInfo(device);
  const resolvedSimHidPath = resolveInitialSimHidPath(device, options);

  return {
    bundleId,
    device,
    run,
    hasExactScreenSize: Boolean(options?.defaultScreenSize || simEnvScreen),
    deviceDisplayName:
      simEnvScreen?.deviceName ??
      (device ? `iOS Simulator (${device})` : "iOS Simulator (agent-sim)"),
    domChannel: options?.domChannel,
    currentContext: "NATIVE_APP",
    currentOrientation: "portrait",
    screenSize: resolveInitialScreen(simEnvScreen, options),
    simHid: resolvedSimHidPath ? new SimHidSocketClient(resolvedSimHidPath) : null,
  };
}

async function withSimHidFallback(
  state: AgentSimState,
  hidFn: (hid: SimHidSocketClient) => Promise<void>,
  cliFn: () => Promise<void>,
): Promise<void> {
  if (state.simHid) {
    try {
      await hidFn(state.simHid);
      return;
    } catch {
      // Fall back to agent-sim CLI if simhid.sock disconnects or rejects
      state.simHid.close();
      state.simHid = null;
    }
  }
  await cliFn();
}

function updateScreenSizeFromSnapshot(state: AgentSimState, rawJson: string): void {
  if (state.hasExactScreenSize) return;
  const root = parseAgentSimHierarchy(rawJson);
  if (root.bounds.width >= 320 && root.bounds.height >= 480) {
    state.screenSize = { width: root.bounds.width, height: root.bounds.height };
  }
}

async function executePressKey(run: AgentSimRunner, key: string): Promise<void> {
  const mapped = mapKeyToAgentSim(key);
  if (mapped.kind === "press") {
    await run(["press", mapped.button]);
  } else if (mapped.keys) {
    await run(["type", "--keys", mapped.text]);
  } else {
    await run(["type", mapped.text]);
  }
}

async function executeLaunchApp(
  run: AgentSimRunner,
  appBundleId: string,
  opts?: LaunchOptions,
): Promise<void> {
  // `agent-sim launch` only foregrounds an already-running app, leaving stale state.
  // Terminate first so every flow starts clean.
  await run(["terminate", appBundleId]).catch(() => {});
  if (opts?.clearState) {
    await run(["privacy", "reset", "all", appBundleId]).catch(() => {});
  }
  if (opts?.clearKeychain) {
    await run(["env", "--keychain-reset"]).catch(() => {});
  }
  if (opts?.deepLink) {
    await run(["open", opts.deepLink]);
    return;
  }
  const launchArgs = formatIOSLaunchArguments(opts?.launchArguments);
  const cmdArgs = ["launch", appBundleId];
  if (launchArgs.length > 0) {
    cmdArgs.push("--", ...launchArgs);
  }
  await run(cmdArgs);
}

async function executePinchOrZoom(
  state: AgentSimState,
  cx: number,
  cy: number,
  r1: number,
  r2: number,
  durationMs: number,
): Promise<void> {
  await withSimHidFallback(
    state,
    (hid) =>
      hid.pinch(
        cx,
        cy,
        r1,
        r2,
        durationMs,
        state.screenSize.width,
        state.screenSize.height,
        state.currentOrientation,
      ),
    async () => {
      await state.run([
        "pinch",
        String(Math.round(cx)),
        String(Math.round(cy)),
        String(r1),
        String(r2),
        "--ms",
        String(Math.max(50, Math.round(durationMs))),
      ]);
    },
  );
}

function buildAgentSimService(state: AgentSimState): RawDriverService {
  const { run, bundleId } = state;
  return {
    ...ifTruthy(state.domChannel, (domChannel) => ({ domChannel })),

    dumpHierarchy: agentSimEffect("snapshot", async () => {
      const raw = await run(["snapshot", "--json"]);
      updateScreenSizeFromSnapshot(state, raw);
      return raw;
    }),

    tapAtCoordinate: (x, y) =>
      agentSimEffect("tap", () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        return withSimHidFallback(
          state,
          (hid) =>
            hid.tap(x, y, state.screenSize.width, state.screenSize.height, {
              orientation: state.currentOrientation,
            }),
          async () => {
            await run(["tap", String(Math.round(x)), String(Math.round(y))]);
          },
        );
      }),

    doubleTapAtCoordinate: (x, y) =>
      agentSimEffect("doubleTap", () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        return withSimHidFallback(
          state,
          async (hid) => {
            const tapOpts = { orientation: state.currentOrientation };
            await hid.tap(x, y, state.screenSize.width, state.screenSize.height, tapOpts);
            await sleep(50);
            await hid.tap(x, y, state.screenSize.width, state.screenSize.height, tapOpts);
          },
          async () => {
            const rx = String(Math.round(x));
            const ry = String(Math.round(y));
            await run(["tap", rx, ry]);
            await sleep(50);
            await run(["tap", rx, ry]);
          },
        );
      }),

    longPressAtCoordinate: (x, y, durationMs) =>
      agentSimEffect("longPress", () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        finiteGestureValue(durationMs);
        const holdMs = Math.max(80, Math.round(durationMs));
        return withSimHidFallback(
          state,
          (hid) =>
            hid.tap(x, y, state.screenSize.width, state.screenSize.height, {
              holdMs,
              orientation: state.currentOrientation,
            }),
          async () => {
            await run([
              "tap",
              String(Math.round(x)),
              String(Math.round(y)),
              "--hold-ms",
              String(holdMs),
            ]);
          },
        );
      }),

    swipe: (sx, sy, ex, ey, durationMs) =>
      agentSimEffect("swipe", () => {
        finiteGestureValue(sx);
        finiteGestureValue(sy);
        finiteGestureValue(ex);
        finiteGestureValue(ey);
        finiteGestureValue(durationMs);
        return withSimHidFallback(
          state,
          (hid) =>
            hid.swipe(
              sx,
              sy,
              ex,
              ey,
              durationMs,
              state.screenSize.width,
              state.screenSize.height,
              state.currentOrientation,
            ),
          async () => {
            await run([
              "swipe",
              String(Math.round(sx)),
              String(Math.round(sy)),
              String(Math.round(ex)),
              String(Math.round(ey)),
              "--ms",
              String(Math.max(50, Math.round(durationMs))),
            ]);
          },
        );
      }),

    pinch: (cx, cy, scale, durationMs) =>
      agentSimEffect("pinch", () => {
        finiteGestureValue(cx);
        finiteGestureValue(cy);
        finiteGestureValue(scale);
        finiteGestureValue(durationMs);
        return executePinchOrZoom(
          state,
          cx,
          cy,
          Math.max(20, Math.round(200 * scale)),
          10,
          durationMs,
        );
      }),

    zoom: (cx, cy, scale, durationMs) =>
      agentSimEffect("zoom", () => {
        finiteGestureValue(cx);
        finiteGestureValue(cy);
        finiteGestureValue(scale);
        finiteGestureValue(durationMs);
        return executePinchOrZoom(
          state,
          cx,
          cy,
          10,
          Math.max(20, Math.round(200 * scale)),
          durationMs,
        );
      }),

    inputText: (text) =>
      agentSimEffect("type", async () => {
        await run(["type", text]);
      }),

    pressKey: (key) => agentSimEffect("pressKey", () => executePressKey(run, key)),

    hideKeyboard: agentSimEffect("hideKeyboard", async () => {
      await run([
        "tap",
        String(Math.round(state.screenSize.width / 2)),
        String(Math.round(state.screenSize.height * 0.2)),
      ]);
    }),

    takeScreenshot: agentSimEffect("screenshot", () =>
      withTempDir(async (dir) => {
        const outFile = join(dir, "screen.png");
        await run(["screenshot", "--out", outFile]);
        return new Uint8Array(readFileSync(outFile));
      }),
    ),

    getDeviceInfo: agentSimEffect("getDeviceInfo", async () => {
      try {
        const raw = await run(["snapshot", "--json"]);
        updateScreenSizeFromSnapshot(state, raw);
      } catch {
        // Fall back to defaultScreenSize
      }
      return {
        platform: "ios" as const,
        deviceId: state.device ?? "agent-sim",
        name: state.deviceDisplayName,
        isEmulator: true,
        screenWidth: state.screenSize.width,
        screenHeight: state.screenSize.height,
        driverType: "agent-sim" as const,
      };
    }),

    launchApp: (appBundleId, opts?: LaunchOptions) =>
      agentSimEffect("launchApp", () => executeLaunchApp(run, appBundleId, opts)),

    stopApp: (appBundleId) =>
      agentSimEffect("stopApp", async () => {
        if (!appBundleId) return;
        await run(["terminate", appBundleId]);
      }),

    killApp: (appBundleId) =>
      agentSimEffect("killApp", async () => {
        if (!appBundleId) {
          state.simHid?.close();
          state.simHid = null;
          await state.domChannel?.disconnect().catch(() => {});
          return;
        }
        await run(["terminate", appBundleId]);
      }),

    backgroundApp: () =>
      agentSimEffect("backgroundApp", async () => {
        await run(["press", "home"]);
      }),

    activateApp: (targetBundleId) =>
      agentSimEffect("activateApp", async () => {
        await run(["launch", targetBundleId ?? bundleId]);
      }),

    openLink: (url) =>
      agentSimEffect("openLink", async () => {
        await run(["open", url]);
      }),

    setOrientation: (orientation) =>
      agentSimEffect("setOrientation", async () => {
        const next: AgentSimOrientation = orientation === "portrait" ? "portrait" : "landscapeLeft";
        await run(["orientation", next]);
        state.currentOrientation = next;
      }),

    setClipboard: (text) =>
      agentSimEffect("setClipboard", async () => {
        await run(["clipboard", text]);
      }),

    getClipboard: () =>
      agentSimEffect("getClipboard", async () => (await run(["clipboard"])).trimEnd()),

    setGeolocation: ({ latitude, longitude }) =>
      agentSimEffect("setGeolocation", async () => {
        await run(["location", "set", `${latitude},${longitude}`]);
      }),

    setPermission: (appId, permission, stateArg) =>
      agentSimEffect("setPermission", async () => {
        await run(["privacy", stateArg === "grant" ? "grant" : "revoke", permission, appId]);
      }),

    sendPushNotification: (appId, payload) =>
      agentSimEffect("sendPushNotification", () =>
        withTempDir(async (dir) => {
          const payloadFile = join(dir, "push.json");
          writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
          await run(["push", appId || bundleId, payloadFile]);
        }),
      ),

    clearAppState: (appBundleId) =>
      agentSimEffect("clearAppState", async () => {
        await run(["terminate", appBundleId]).catch(() => {});
        await run(["privacy", "reset", "all", appBundleId]).catch(() => {});
      }),

    back: agentSimEffect("back", async () => {
      // iOS edge-swipe back gesture
      await run([
        "swipe",
        "5",
        String(Math.round(state.screenSize.height / 2)),
        String(Math.round(state.screenSize.width * 0.8)),
        String(Math.round(state.screenSize.height / 2)),
        "--ms",
        "250",
      ]);
    }),

    evaluate: (js) =>
      agentSimEffect("evaluate", async () => {
        if (state.domChannel?.isConnected()) {
          return await state.domChannel.evaluate(js);
        }
        throw new Error(
          "agent-sim does not expose Safari Web Inspector yet; attach spana-bridge for JS evaluate() in WKWebViews",
        );
      }),

    getContexts: () => Effect.succeed(["NATIVE_APP"]),
    getCurrentContext: () => Effect.succeed(state.currentContext),
    setContext: (ctx) => {
      state.currentContext = ctx;
      return Effect.void;
    },
  };
}

/**
 * Create a Spana `RawDriverService` backed by `Developing-Gamer/agent-sim` (`x86Sim`),
 * enabling native iOS Simulator E2E test execution on x86-64 Linux hosts without macOS/Xcode/WDA.
 *
 * Note: `agent-sim` does not yet expose Safari Web Inspector (`webinspectord`), so WKWebView
 * content is driven via `agent-sim snapshot` accessibility elements (which include WebKit
 * WebContent trees in screen points) or an attached `spana-bridge` `domChannel`.
 */
export function createAgentSimDriver(
  bundleId: string,
  options?: AgentSimDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => buildAgentSimService(initAgentSimState(bundleId, options))).pipe(
    Effect.withSpan("Spana.createAgentSimDriver"),
  );
}
