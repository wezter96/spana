import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import { isRecord } from "../../core/type-guards.js";
import type { Selector, SystemUIElementType } from "../../schemas/selector.js";
import {
  adbClearApp,
  adbForceStop,
  adbLaunchApp,
  adbOpenLink,
  adbResetNetwork,
  adbSetAirplaneMode,
  adbSetCustomNetwork,
  adbSetData,
  adbSetNetworkProfile,
  adbSetWifi,
  adbShell,
} from "../../device/android.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveAndroidKeyCode } from "../native-keys.js";
import { androidDeviceControls, deviceEffect } from "../device-controls.js";
import type { LaunchOptions, NetworkConditions, RawDriverService } from "../raw-driver.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { createAndroidWebViewCdpChannel } from "../../channels/android-cdp.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";
import { AndroidAgentClient, type AndroidAgentFindQuery } from "./client.js";

export interface AndroidAgentDriverOptions {
  /** Optional pre-configured DOM channel (e.g. spana-bridge) */
  domChannel?: DomChannel;
  /** Optional explicit local TCP port for Android WebView CDP forwarding */
  cdpPort?: number;
  /** Whether to expose the direct Android WebView CDP channel (default: true) */
  enableWebViewCdp?: boolean;
  /** Reuse live WebView via fast storage clear + reload on `launchApp({ clearState: true })`. Default: true. */
  fastWebViewReset?: boolean;
  /**
   * Wait synchronously for Android's input dispatcher on tap/swipe `ACTION_UP`.
   * Default: `false` (async — ~3–5× faster swipes/taps). Set `true` if a device drops rapid input.
   */
  syncInput?: boolean;
  /** Screenshot encoding format: `"png"` (default, lossless) or `"jpeg"` (~4× faster encoding). */
  screenshotFormat?: "png" | "jpeg";
  /** JPEG quality (10–100) when `screenshotFormat: "jpeg"`. Default: 80. */
  screenshotQuality?: number;
}

const ANDROID_SYSTEM_UI_CLASSES: Record<SystemUIElementType, string[]> = {
  textField: ["android.widget.EditText", "android.widget.AutoCompleteTextView"],
  secureTextField: ["android.widget.EditText"],
  button: ["android.widget.Button", "android.widget.ImageButton"],
  switch: ["android.widget.Switch", "android.widget.CheckBox", "android.widget.ToggleButton"],
  link: ["android.widget.TextView"],
  text: ["android.widget.TextView"],
};

/** Parse the native JSON hierarchy emitted directly by `SpanaAgent` (zero XML parsing). */
function isElement(value: unknown): value is Element {
  if (!isRecord(value)) return false;
  const bounds = value["bounds"];
  return (
    isRecord(bounds) &&
    typeof bounds["x"] === "number" &&
    typeof bounds["y"] === "number" &&
    typeof bounds["width"] === "number" &&
    typeof bounds["height"] === "number"
  );
}

export function parseAndroidAgentHierarchy(raw: string): Element {
  const parsed: unknown = JSON.parse(raw);
  if (!isElement(parsed)) {
    throw new Error("parseAndroidAgentHierarchy: invalid JSON hierarchy");
  }
  return parsed;
}

/**
 * Translate a simple selector into a 1-RTT on-device `SpanaAgent` query, or
 * return `null` when the selector requires full-tree matching (`within`, `has`, RegExp, etc.).
 */
export function buildAndroidAgentQuery(selector: Selector): AndroidAgentFindQuery | null {
  if (typeof selector === "string") {
    return { text: selector, exact: false };
  }
  if (typeof selector !== "object" || selector === null) return null;
  if ("point" in selector) return null;
  if (
    selector.within ||
    selector.frame ||
    selector.has ||
    selector.hasNot ||
    selector.hasText !== undefined ||
    selector.hasNotText !== undefined
  ) {
    return null;
  }
  if ("accessibilityLabel" in selector) {
    return { accessibilityLabel: selector.accessibilityLabel };
  }
  if ("text" in selector && typeof selector.text === "string") {
    return { text: selector.text, exact: selector.exact === true };
  }
  if ("type" in selector) {
    const classes = ANDROID_SYSTEM_UI_CLASSES[selector.type];
    return classes ? { classNames: classes } : null;
  }
  if ("testID" in selector) {
    return { id: selector.testID };
  }
  return null;
}

export function createAndroidAgentDriver(
  host: string,
  port: number,
  serial: string,
  packageName: string,
  driverOptions?: AndroidAgentDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.gen(function* () {
    const client = new AndroidAgentClient(host, port);
    let currentContext = "NATIVE_APP";
    let hasLaunchedOnce = false;
    let appStopped = false;

    const waitForAndroidReady = async (maxMs: number): Promise<void> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        try {
          if (await client.ping(250)) return;
        } catch {
          // retry
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    };

    const cdpChannel =
      driverOptions?.enableWebViewCdp === false
        ? undefined
        : createAndroidWebViewCdpChannel({
            serial,
            packageName: packageName || undefined,
            localPort: driverOptions?.cdpPort,
          });

    const channels: DomChannel[] = [];
    if (driverOptions?.domChannel) channels.push(driverOptions.domChannel);
    if (cdpChannel) channels.push(cdpChannel);
    const domChannel: DomChannel | undefined =
      channels.length > 1 ? createCompositeDomChannel(channels) : channels[0];

    // Verify agent connectivity up front
    const healthy = yield* Effect.tryPromise({
      try: () => client.ping(1500),
      catch: (e) =>
        new DriverError({ message: `Failed to connect to Spana Android agent: ${formatError(e)}` }),
    });
    if (!healthy) {
      return yield* new DriverError({
        message: `Spana Android agent at ${host}:${port} did not respond to ping`,
      });
    }

    const service: RawDriverService = {
      domChannel,
      ...androidDeviceControls(serial),

      setOrientation: (orientation) =>
        deviceEffect("setOrientation", () =>
          client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
        ),

      dumpHierarchy: () =>
        Effect.tryPromise({
          try: async () => JSON.stringify(await client.dumpHierarchy()),
          catch: (e) =>
            new DriverError({ message: `Failed to dump Android hierarchy: ${formatError(e)}` }),
        }),

      findNativeElement: (selector) => {
        const query = buildAndroidAgentQuery(selector);
        if (!query) return Effect.undefined;
        return Effect.tryPromise({
          try: async () => {
            const matches = await client.findElements(query);
            if (matches.length === 0) return null;
            if (typeof selector === "object" && selector !== null && !("point" in selector)) {
              if (selector.first) return matches[0] ?? null;
              if (selector.last) return matches[matches.length - 1] ?? null;
              if (selector.nth !== undefined) {
                const idx = selector.nth < 0 ? matches.length + selector.nth : selector.nth;
                return idx >= 0 && idx < matches.length ? (matches[idx] ?? null) : null;
              }
            }
            const clickable = matches.filter((el) => el.clickable);
            return (
              (clickable.length > 0
                ? clickable[clickable.length - 1]
                : matches[matches.length - 1]) ?? null
            );
          },
          catch: (e) =>
            new DriverError({
              message: `AndroidAgent findNativeElement failed: ${formatError(e)}`,
            }),
        });
      },

      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () => client.tap(x, y, driverOptions?.syncInput ?? false),
          catch: (e) => new DriverError({ message: `Tap failed: ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () => client.doubleTap(x, y, driverOptions?.syncInput ?? false),
          catch: (e) => new DriverError({ message: `Double tap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, duration) =>
        Effect.tryPromise({
          try: () => client.longPress(x, y, duration, driverOptions?.syncInput ?? false),
          catch: (e) => new DriverError({ message: `Long press failed: ${formatError(e)}` }),
        }),

      swipe: (sx, sy, ex, ey, dur) =>
        Effect.tryPromise({
          try: () => client.swipe(sx, sy, ex, ey, dur, driverOptions?.syncInput ?? false),
          catch: (e) => new DriverError({ message: `Swipe failed: ${formatError(e)}` }),
        }),

      pinch: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () => {
            const dist = 200 * scale;
            return client.multiTouch([
              {
                id: 1,
                actions: [
                  { type: "move", x: Math.round(cx - dist), y: Math.round(cy), duration: 0 },
                  { type: "down" },
                  { type: "move", x: Math.round(cx - 10), y: Math.round(cy), duration },
                  { type: "up" },
                ],
              },
              {
                id: 2,
                actions: [
                  { type: "move", x: Math.round(cx + dist), y: Math.round(cy), duration: 0 },
                  { type: "down" },
                  { type: "move", x: Math.round(cx + 10), y: Math.round(cy), duration },
                  { type: "up" },
                ],
              },
            ]);
          },
          catch: (e) => new DriverError({ message: `Pinch failed: ${formatError(e)}` }),
        }),

      zoom: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () => {
            const dist = 200 * scale;
            return client.multiTouch([
              {
                id: 1,
                actions: [
                  { type: "move", x: Math.round(cx - 10), y: Math.round(cy), duration: 0 },
                  { type: "down" },
                  { type: "move", x: Math.round(cx - dist), y: Math.round(cy), duration },
                  { type: "up" },
                ],
              },
              {
                id: 2,
                actions: [
                  { type: "move", x: Math.round(cx + 10), y: Math.round(cy), duration: 0 },
                  { type: "down" },
                  { type: "move", x: Math.round(cx + dist), y: Math.round(cy), duration },
                  { type: "up" },
                ],
              },
            ]);
          },
          catch: (e) => new DriverError({ message: `Zoom failed: ${formatError(e)}` }),
        }),

      multiTouch: (sequences) =>
        Effect.tryPromise({
          try: () => client.multiTouch(sequences),
          catch: (e) => new DriverError({ message: `Multi-touch failed: ${formatError(e)}` }),
        }),

      inputText: (text) =>
        Effect.tryPromise({
          try: async () => {
            await client.inputText(text);
          },
          catch: (e) => new DriverError({ message: `Input text failed: ${formatError(e)}` }),
        }),

      replaceFocusedText: (text) =>
        Effect.tryPromise({
          try: async () => {
            await client.replaceFocusedText(text);
          },
          catch: (e) =>
            new DriverError({ message: `Replace focused text failed: ${formatError(e)}` }),
        }),

      pressKey: (key) =>
        Effect.tryPromise({
          try: () => client.pressKeyCode(resolveAndroidKeyCode(key)),
          catch: (e) => new DriverError({ message: `Press key failed: ${formatError(e)}` }),
        }),

      hideKeyboard: () =>
        Effect.tryPromise({
          try: () => client.pressKeyCode(111), // KEYCODE_ESCAPE / dismiss IME cleanly
          catch: (e) => new DriverError({ message: `Hide keyboard failed: ${formatError(e)}` }),
        }),

      takeScreenshot: () =>
        Effect.tryPromise({
          try: () =>
            client.getScreenshot({
              format: driverOptions?.screenshotFormat ?? "png",
              quality: driverOptions?.screenshotQuality ?? 80,
            }),
          catch: (e) => new DriverError({ message: `Screenshot failed: ${formatError(e)}` }),
        }),

      getDeviceInfo: () =>
        Effect.tryPromise({
          try: async () => {
            const size = await client.getWindowSize();
            return {
              platform: "android" as const,
              deviceId: `${host}:${port}`,
              name: "Android Device",
              isEmulator: serial.startsWith("emulator-"),
              screenWidth: size.width,
              screenHeight: size.height,
              driverType: "android-agent" as const,
            };
          },
          catch: (e) => new DriverError({ message: `Get device info failed: ${formatError(e)}` }),
        }),

      launchApp: (bundleId, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
            const canFastReset =
              hasLaunchedOnce &&
              !appStopped &&
              driverOptions?.fastWebViewReset !== false &&
              domChannel?.isConnected() &&
              !opts?.deepLink &&
              !opts?.clearKeychain &&
              !hasLaunchDeviceState(opts?.deviceState) &&
              !(opts?.launchArguments && Object.keys(opts.launchArguments).length > 0);
            if (canFastReset) {
              if (!opts?.clearState) return;
              try {
                if (domChannel!.clearStorage) {
                  await domChannel!.clearStorage({
                    localStorage: true,
                    sessionStorage: true,
                    cookies: true,
                    indexedDB: true,
                    capacitorPreferences: true,
                  });
                }
                if (domChannel!.reload) {
                  await domChannel!.reload();
                } else {
                  await domChannel!.evaluate("window.location.reload()");
                }
                return;
              } catch {
                // Fall back to native relaunch
              }
            }

            if (opts?.clearState) {
              await domChannel?.disconnect().catch(() => {});
              adbClearApp(serial, bundleId);
            }
            if (opts?.deepLink) {
              adbOpenLink(serial, opts.deepLink, bundleId);
              await waitForAndroidReady(500);
            } else {
              await domChannel?.disconnect().catch(() => {});
              adbForceStop(serial, bundleId);
              if (opts?.launchArguments && Object.keys(opts.launchArguments).length > 0) {
                const { execFileSync } = await import("node:child_process");
                const { findADB } = await import("../../device/android.js");
                const adb = findADB();
                if (!adb) throw new Error("adb not found");
                const startArgs = [
                  "-s",
                  serial,
                  "shell",
                  "am",
                  "start",
                  "-a",
                  "android.intent.action.MAIN",
                  "-c",
                  "android.intent.category.LAUNCHER",
                  bundleId,
                ];
                for (const [k, v] of Object.entries(opts.launchArguments)) {
                  startArgs.push("--es", k, String(v));
                }
                execFileSync(adb, startArgs, { stdio: "ignore" });
              } else {
                adbLaunchApp(serial, bundleId);
              }
              await waitForAndroidReady(800);
            }
            hasLaunchedOnce = true;
            appStopped = false;
          },
          catch: (e) => new DriverError({ message: `Launch app failed: ${formatError(e)}` }),
        }),

      stopApp: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            appStopped = true;
            await domChannel?.disconnect().catch(() => {});
            adbForceStop(serial, bundleId);
          },
          catch: (e) => new DriverError({ message: `Stop app failed: ${formatError(e)}` }),
        }),

      killApp: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            await domChannel?.disconnect().catch(() => {});
            if (!bundleId) {
              client.close();
              return;
            }
            appStopped = true;
            adbForceStop(serial, bundleId);
          },
          catch: (e) => new DriverError({ message: `Kill app failed: ${formatError(e)}` }),
        }),

      clearAppState: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel?.isConnected() && domChannel.clearStorage) {
              await domChannel.clearStorage({
                localStorage: true,
                sessionStorage: true,
                cookies: true,
                indexedDB: true,
                capacitorPreferences: true,
              });
              if (domChannel.reload) await domChannel.reload();
              return;
            }
            await domChannel?.disconnect().catch(() => {});
            adbForceStop(serial, bundleId);
            adbClearApp(serial, bundleId);
          },
          catch: (e) => new DriverError({ message: `Clear app state failed: ${formatError(e)}` }),
        }),

      backgroundApp: () =>
        Effect.tryPromise({
          try: () => client.pressKeyCode(3),
          catch: (e) => new DriverError({ message: `Background app failed: ${formatError(e)}` }),
        }),

      activateApp: (targetPackage) =>
        Effect.tryPromise({
          try: async () => {
            const pkg = targetPackage ?? packageName;
            if (!pkg) return;
            adbLaunchApp(serial, pkg);
          },
          catch: (e) => new DriverError({ message: `Activate app failed: ${formatError(e)}` }),
        }),

      getAppState: (targetPackage) =>
        Effect.tryPromise({
          try: async () => {
            const pkg = targetPackage ?? packageName;
            if (!pkg) return "unknown" as const;
            const pids = adbShell(serial, `pidof ${pkg}`).trim();
            if (!pids) {
              const installed = adbShell(serial, `pm list packages ${pkg}`).trim();
              return installed.includes(pkg)
                ? ("not_running" as const)
                : ("not_installed" as const);
            }
            const focus = adbShell(serial, "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'");
            return focus.includes(pkg) ? ("foreground" as const) : ("background" as const);
          },
          catch: (e) => new DriverError({ message: `Get app state failed: ${formatError(e)}` }),
        }),

      acceptSystemAlert: () =>
        Effect.tryPromise({
          try: () => client.acceptSystemAlert(),
          catch: (e) =>
            new DriverError({ message: `Accept system alert failed: ${formatError(e)}` }),
        }),

      dismissSystemAlert: () =>
        Effect.tryPromise({
          try: () => client.dismissSystemAlert(),
          catch: (e) =>
            new DriverError({ message: `Dismiss system alert failed: ${formatError(e)}` }),
        }),

      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            adbOpenLink(serial, url, packageName);
            await waitForAndroidReady(500);
          },
          catch: (e) => new DriverError({ message: `Open link failed: ${formatError(e)}` }),
        }),

      back: () =>
        Effect.tryPromise({
          try: () => client.pressKeyCode(4),
          catch: (e) => new DriverError({ message: `Back failed: ${formatError(e)}` }),
        }),

      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel) {
              throw new Error(
                "evaluate() on Android requires WebView debugging enabled or spana-bridge",
              );
            }
            return domChannel.evaluate<T>(script, ...args);
          },
          catch: (e) => new DriverError({ message: `evaluate() failed: ${formatError(e)}` }),
        }),

      getContexts: () =>
        Effect.tryPromise({
          try: async () => {
            const contexts = new Set<string>(["NATIVE_APP"]);
            if (domChannel?.listTargets) {
              try {
                const targets = await domChannel.listTargets();
                for (const t of targets) contexts.add(`WEBVIEW_${t.id}`);
              } catch {
                /* no webview */
              }
            }
            return Array.from(contexts);
          },
          catch: (e) => new DriverError({ message: `getContexts failed: ${formatError(e)}` }),
        }),

      getCurrentContext: () => Effect.succeed(currentContext),

      setContext: (contextId: string) =>
        Effect.tryPromise({
          try: async () => {
            if (contextId === "NATIVE_APP") {
              currentContext = "NATIVE_APP";
              return;
            }
            if (contextId.startsWith("WEBVIEW_") && domChannel?.selectTarget) {
              await domChannel.selectTarget(contextId.slice("WEBVIEW_".length));
              currentContext = contextId;
              return;
            }
            throw new Error(`Unknown context "${contextId}"`);
          },
          catch: (e) => new DriverError({ message: `setContext failed: ${formatError(e)}` }),
        }),

      mockNetwork: (matcher, response) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel?.mockNetwork) {
              throw new Error("mockNetwork() requires WebView CDP or spana-bridge on Android");
            }
            await domChannel.mockNetwork(matcher, response);
          },
          catch: (e) => new DriverError({ message: `mockNetwork failed: ${formatError(e)}` }),
        }),

      blockNetwork: (matcher) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel?.blockNetwork) {
              throw new Error("blockNetwork() requires WebView CDP or spana-bridge on Android");
            }
            await domChannel.blockNetwork(matcher);
          },
          catch: (e) => new DriverError({ message: `blockNetwork failed: ${formatError(e)}` }),
        }),

      clearNetworkMocks: () =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel?.clearNetworkMocks) await domChannel.clearNetworkMocks();
          },
          catch: (e) => new DriverError({ message: `clearNetworkMocks failed: ${formatError(e)}` }),
        }),

      getConsoleLogs: () =>
        Effect.tryPromise({
          try: async () => (domChannel?.getConsoleLogs ? domChannel.getConsoleLogs() : []),
          catch: (e) => new DriverError({ message: `getConsoleLogs failed: ${formatError(e)}` }),
        }),

      getJSErrors: () =>
        Effect.tryPromise({
          try: async () => (domChannel?.getJSErrors ? domChannel.getJSErrors() : []),
          catch: (e) => new DriverError({ message: `getJSErrors failed: ${formatError(e)}` }),
        }),

      setNetworkConditions: (conditions: NetworkConditions) =>
        Effect.tryPromise({
          try: async () => {
            const isEmulator = serial.startsWith("emulator-");
            const resolved = resolveNetworkConditions(conditions);
            const hasThrottling =
              conditions.profile !== undefined ||
              conditions.latencyMs !== undefined ||
              conditions.downloadThroughputKbps !== undefined ||
              conditions.uploadThroughputKbps !== undefined;
            if (!resolved.offline && !hasThrottling) {
              if (isEmulator) adbResetNetwork(serial);
              else adbSetAirplaneMode(serial, false);
              return;
            }
            if (resolved.offline) {
              if (isEmulator) {
                adbSetWifi(serial, false);
                adbSetData(serial, false);
              } else {
                adbSetAirplaneMode(serial, true);
              }
              return;
            }
            if (hasThrottling) {
              if (!isEmulator) {
                throw new DriverError({
                  message: "Network throttling is only supported on Android emulators.",
                });
              }
              adbSetWifi(serial, true);
              adbSetData(serial, true);
              if (conditions.profile) {
                adbSetNetworkProfile(serial, conditions.profile);
              } else {
                adbSetCustomNetwork(
                  serial,
                  resolved.downloadThroughputKbps,
                  resolved.uploadThroughputKbps,
                  resolved.latencyMs,
                );
              }
            }
          },
          catch: (e) =>
            e instanceof DriverError
              ? e
              : new DriverError({ message: `setNetworkConditions failed: ${formatError(e)}` }),
        }),
    };

    return service;
  });
}
