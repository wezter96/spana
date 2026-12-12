import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import type { LaunchOptions, RawDriverService } from "../raw-driver.js";
import { formatIOSLaunchArguments } from "../wda/driver.js";
import { isRecord } from "../../core/type-guards.js";
import {
  readAgentSimScreenInfo,
  resolveSimHidSocketPath,
  SimHidSocketClient,
  type AgentSimOrientation,
} from "./simhid.js";

export type AgentSimRunner = (args: string[], timeoutMs?: number) => Promise<string>;

export interface AgentSimDriverOptions {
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
  defaultScreenSize?: { width: number; height: number };
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SCREEN = { width: 393, height: 852 };

/** Check whether the `agent-sim` CLI is installed and reachable on PATH (or at `binaryPath`). */
export function isAgentSimAvailable(binaryPath = "agent-sim"): boolean {
  try {
    execFileSync(binaryPath, ["--version"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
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
            const detail = stderr?.trim() || err.message;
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

function mapKeyToAgentSim(
  key: string,
): { kind: "press"; button: string } | { kind: "type"; text: string; keys?: boolean } {
  const lower = key.toLowerCase();
  switch (lower) {
    case "home":
      return { kind: "press", button: "home" };
    case "lock":
    case "power":
      return { kind: "press", button: "lock" };
    case "volumeup":
    case "volume_up":
      return { kind: "press", button: "volup" };
    case "volumedown":
    case "volume_down":
      return { kind: "press", button: "voldown" };
    case "enter":
    case "return":
      return { kind: "type", text: "\n" };
    case "tab":
      return { kind: "type", text: "\t", keys: true };
    case "backspace":
    case "delete":
      return { kind: "type", text: "\u0008", keys: true };
    case "space":
      return { kind: "type", text: " " };
    default:
      return { kind: "type", text: key };
  }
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
  return Effect.sync(() => {
    const binaryPath = options?.binaryPath ?? "agent-sim";
    const device = options?.device ?? process.env["AGENT_SIM_DEVICE"] ?? undefined;
    const run = options?.runner ?? createExecRunner(binaryPath, device);
    let currentContext = "NATIVE_APP";
    let currentOrientation: AgentSimOrientation = "portrait";
    const simEnvScreen = options?.runner ? null : readAgentSimScreenInfo(device);
    let screenSize =
      options?.defaultScreenSize ??
      (simEnvScreen ? { width: simEnvScreen.width, height: simEnvScreen.height } : DEFAULT_SCREEN);
    const hasExactScreenSize = Boolean(options?.defaultScreenSize || simEnvScreen);
    const deviceDisplayName =
      simEnvScreen?.deviceName ??
      (device ? `iOS Simulator (${device})` : "iOS Simulator (agent-sim)");

    const resolvedSimHidPath =
      options?.simHidSocketPath === false
        ? null
        : (options?.simHidSocketPath ?? (options?.runner ? null : resolveSimHidSocketPath(device)));
    let simHid: SimHidSocketClient | null = resolvedSimHidPath
      ? new SimHidSocketClient(resolvedSimHidPath)
      : null;

    const withSimHidFallback = async (
      hidFn: (hid: SimHidSocketClient) => Promise<void>,
      cliFn: () => Promise<void>,
    ): Promise<void> => {
      if (simHid) {
        try {
          await hidFn(simHid);
          return;
        } catch {
          // Fall back to agent-sim CLI if simhid.sock disconnects or rejects
          simHid.close();
          simHid = null;
        }
      }
      await cliFn();
    };

    const inferScreenSizeFromSnapshot = (rawJson: string): void => {
      if (hasExactScreenSize) return;
      try {
        const snap: unknown = JSON.parse(rawJson);
        if (!isRecord(snap) || !Array.isArray(snap["elements"]) || snap["elements"].length === 0)
          return;
        let maxX = 0;
        let maxY = 0;
        for (const el of snap["elements"]) {
          if (!isRecord(el) || !Array.isArray(el["frame"]) || el["frame"].length < 4) continue;
          const [f0, f1, f2, f3] = el["frame"];
          const x = typeof f0 === "number" ? f0 : 0;
          const y = typeof f1 === "number" ? f1 : 0;
          const w = typeof f2 === "number" ? f2 : 0;
          const h = typeof f3 === "number" ? f3 : 0;
          maxX = Math.max(maxX, x + w);
          maxY = Math.max(maxY, y + h);
        }
        if (maxX >= 320 && maxY >= 480) {
          screenSize = { width: Math.round(maxX), height: Math.round(maxY) };
        }
      } catch {
        // Keep current screenSize
      }
    };

    const withTempDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
      const dir = mkdtempSync(join(tmpdir(), "spana-agent-sim-"));
      try {
        return await fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const service: RawDriverService = {
      ...(options?.domChannel ? { domChannel: options.domChannel } : {}),

      dumpHierarchy: () =>
        Effect.tryPromise({
          try: async () => {
            const raw = await run(["snapshot", "--json"]);
            inferScreenSizeFromSnapshot(raw);
            return raw;
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim snapshot failed: ${formatError(e)}` }),
        }),

      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () =>
            withSimHidFallback(
              (hid) =>
                hid.tap(x, y, screenSize.width, screenSize.height, {
                  orientation: currentOrientation,
                }),
              async () => {
                await run(["tap", String(Math.round(x)), String(Math.round(y))]);
              },
            ),
          catch: (e) => new DriverError({ message: `agent-sim tap failed: ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () =>
            withSimHidFallback(
              async (hid) => {
                await hid.tap(x, y, screenSize.width, screenSize.height, {
                  orientation: currentOrientation,
                });
                await sleep(50);
                await hid.tap(x, y, screenSize.width, screenSize.height, {
                  orientation: currentOrientation,
                });
              },
              async () => {
                const rx = String(Math.round(x));
                const ry = String(Math.round(y));
                await run(["tap", rx, ry]);
                await sleep(50);
                await run(["tap", rx, ry]);
              },
            ),
          catch: (e) =>
            new DriverError({ message: `agent-sim doubleTap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, durationMs) =>
        Effect.tryPromise({
          try: () =>
            withSimHidFallback(
              (hid) =>
                hid.tap(x, y, screenSize.width, screenSize.height, {
                  holdMs: Math.max(80, Math.round(durationMs)),
                  orientation: currentOrientation,
                }),
              async () => {
                await run([
                  "tap",
                  String(Math.round(x)),
                  String(Math.round(y)),
                  "--hold-ms",
                  String(Math.max(80, Math.round(durationMs))),
                ]);
              },
            ),
          catch: (e) =>
            new DriverError({ message: `agent-sim longPress failed: ${formatError(e)}` }),
        }),

      swipe: (sx, sy, ex, ey, durationMs) =>
        Effect.tryPromise({
          try: () =>
            withSimHidFallback(
              (hid) =>
                hid.swipe(
                  sx,
                  sy,
                  ex,
                  ey,
                  durationMs,
                  screenSize.width,
                  screenSize.height,
                  currentOrientation,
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
            ),
          catch: (e) => new DriverError({ message: `agent-sim swipe failed: ${formatError(e)}` }),
        }),

      pinch: (cx, cy, scale, durationMs) =>
        Effect.tryPromise({
          try: () => {
            const r1 = Math.max(20, Math.round(200 * scale));
            return withSimHidFallback(
              (hid) =>
                hid.pinch(
                  cx,
                  cy,
                  r1,
                  10,
                  durationMs,
                  screenSize.width,
                  screenSize.height,
                  currentOrientation,
                ),
              async () => {
                await run([
                  "pinch",
                  String(Math.round(cx)),
                  String(Math.round(cy)),
                  String(r1),
                  "10",
                  "--ms",
                  String(Math.max(50, Math.round(durationMs))),
                ]);
              },
            );
          },
          catch: (e) => new DriverError({ message: `agent-sim pinch failed: ${formatError(e)}` }),
        }),

      zoom: (cx, cy, scale, durationMs) =>
        Effect.tryPromise({
          try: () => {
            const r2 = Math.max(20, Math.round(200 * scale));
            return withSimHidFallback(
              (hid) =>
                hid.pinch(
                  cx,
                  cy,
                  10,
                  r2,
                  durationMs,
                  screenSize.width,
                  screenSize.height,
                  currentOrientation,
                ),
              async () => {
                await run([
                  "pinch",
                  String(Math.round(cx)),
                  String(Math.round(cy)),
                  "10",
                  String(r2),
                  "--ms",
                  String(Math.max(50, Math.round(durationMs))),
                ]);
              },
            );
          },
          catch: (e) => new DriverError({ message: `agent-sim zoom failed: ${formatError(e)}` }),
        }),

      inputText: (text) =>
        Effect.tryPromise({
          try: async () => {
            await run(["type", text]);
          },
          catch: (e) => new DriverError({ message: `agent-sim type failed: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: async () => {
            const mapped = mapKeyToAgentSim(key);
            if (mapped.kind === "press") {
              await run(["press", mapped.button]);
            } else if (mapped.keys) {
              await run(["type", "--keys", mapped.text]);
            } else {
              await run(["type", mapped.text]);
            }
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim pressKey failed: ${formatError(e)}` }),
        }),

      hideKeyboard: () =>
        Effect.tryPromise({
          try: async () => {
            await run([
              "tap",
              String(Math.round(screenSize.width / 2)),
              String(Math.round(screenSize.height * 0.2)),
            ]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim hideKeyboard failed: ${formatError(e)}` }),
        }),

      takeScreenshot: () =>
        Effect.tryPromise({
          try: () =>
            withTempDir(async (dir) => {
              const outFile = join(dir, "screen.png");
              await run(["screenshot", "--out", outFile]);
              return new Uint8Array(readFileSync(outFile));
            }),
          catch: (e) =>
            new DriverError({ message: `agent-sim screenshot failed: ${formatError(e)}` }),
        }),

      getDeviceInfo: () =>
        Effect.tryPromise({
          try: async () => {
            try {
              const raw = await run(["snapshot", "--json"]);
              inferScreenSizeFromSnapshot(raw);
            } catch {
              // Fall back to defaultScreenSize
            }
            return {
              platform: "ios" as const,
              deviceId: device ?? "agent-sim",
              name: deviceDisplayName,
              isEmulator: true,
              screenWidth: screenSize.width,
              screenHeight: screenSize.height,
              driverType: "agent-sim" as const,
            };
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim getDeviceInfo failed: ${formatError(e)}` }),
        }),

      launchApp: (appBundleId, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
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
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim launchApp failed: ${formatError(e)}` }),
        }),

      stopApp: (appBundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (!appBundleId) return;
            await run(["terminate", appBundleId]);
          },
          catch: (e) => new DriverError({ message: `agent-sim stopApp failed: ${formatError(e)}` }),
        }),

      killApp: (appBundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (!appBundleId) {
              simHid?.close();
              simHid = null;
              await options?.domChannel?.disconnect().catch(() => {});
              return;
            }
            await run(["terminate", appBundleId]);
          },
          catch: (e) => new DriverError({ message: `agent-sim killApp failed: ${formatError(e)}` }),
        }),

      backgroundApp: () =>
        Effect.tryPromise({
          try: async () => {
            await run(["press", "home"]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim backgroundApp failed: ${formatError(e)}` }),
        }),

      activateApp: (targetBundleId) =>
        Effect.tryPromise({
          try: async () => {
            await run(["launch", targetBundleId ?? bundleId]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim activateApp failed: ${formatError(e)}` }),
        }),

      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            await run(["open", url]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim openLink failed: ${formatError(e)}` }),
        }),

      setOrientation: (orientation) =>
        Effect.tryPromise({
          try: async () => {
            const next: AgentSimOrientation =
              orientation === "portrait" ? "portrait" : "landscapeLeft";
            await run(["orientation", next]);
            currentOrientation = next;
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim setOrientation failed: ${formatError(e)}` }),
        }),

      setClipboard: (text) =>
        Effect.tryPromise({
          try: async () => {
            await run(["clipboard", text]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim setClipboard failed: ${formatError(e)}` }),
        }),

      getClipboard: () =>
        Effect.tryPromise({
          try: async () => (await run(["clipboard"])).trimEnd(),
          catch: (e) =>
            new DriverError({ message: `agent-sim getClipboard failed: ${formatError(e)}` }),
        }),

      setGeolocation: ({ latitude, longitude }) =>
        Effect.tryPromise({
          try: async () => {
            await run(["location", "set", `${latitude},${longitude}`]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim setGeolocation failed: ${formatError(e)}` }),
        }),

      setPermission: (appId, permission, state) =>
        Effect.tryPromise({
          try: async () => {
            await run(["privacy", state === "grant" ? "grant" : "revoke", permission, appId]);
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim setPermission failed: ${formatError(e)}` }),
        }),

      sendPushNotification: (appId, payload) =>
        Effect.tryPromise({
          try: () =>
            withTempDir(async (dir) => {
              const payloadFile = join(dir, "push.json");
              writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
              await run(["push", appId || bundleId, payloadFile]);
            }),
          catch: (e) =>
            new DriverError({
              message: `agent-sim sendPushNotification failed: ${formatError(e)}`,
            }),
        }),

      clearAppState: (appBundleId) =>
        Effect.tryPromise({
          try: async () => {
            await run(["terminate", appBundleId]).catch(() => {});
            await run(["privacy", "reset", "all", appBundleId]).catch(() => {});
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim clearAppState failed: ${formatError(e)}` }),
        }),

      back: () =>
        Effect.tryPromise({
          try: async () => {
            // iOS edge-swipe back gesture
            await run([
              "swipe",
              "5",
              String(Math.round(screenSize.height / 2)),
              String(Math.round(screenSize.width * 0.8)),
              String(Math.round(screenSize.height / 2)),
              "--ms",
              "250",
            ]);
          },
          catch: (e) => new DriverError({ message: `agent-sim back failed: ${formatError(e)}` }),
        }),

      evaluate: (js) =>
        Effect.tryPromise({
          try: async () => {
            if (options?.domChannel?.isConnected()) {
              return await options.domChannel.evaluate(js);
            }
            throw new Error(
              "agent-sim does not expose Safari Web Inspector yet; attach spana-bridge for JS evaluate() in WKWebViews",
            );
          },
          catch: (e) =>
            new DriverError({ message: `agent-sim evaluate failed: ${formatError(e)}` }),
        }),

      getContexts: () => Effect.succeed(["NATIVE_APP"]),
      getCurrentContext: () => Effect.succeed(currentContext),
      setContext: (ctx) => {
        currentContext = ctx;
        return Effect.void;
      },
    };

    return service;
  });
}
