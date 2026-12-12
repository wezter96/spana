import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import {
  adbLaunchApp,
  adbForceStop,
  adbClearApp,
  adbOpenLink,
  adbShell,
  adbSetAirplaneMode,
  adbSetNetworkProfile,
  adbSetCustomNetwork,
  adbResetNetwork,
  adbSetWifi,
  adbSetData,
} from "../../device/android.js";
import { hasLaunchDeviceState } from "../launch-options.js";
import { resolveAndroidKeyCode } from "../native-keys.js";
import { androidDeviceControls, deviceEffect } from "../device-controls.js";
import { parseAndroidHierarchy } from "./pagesource.js";
import { centerOf, flattenElements } from "../../smart/element-matcher.js";
import type { RawDriverService, LaunchOptions, NetworkConditions } from "../raw-driver.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import { UiAutomator2Client } from "./client.js";
import type { DomChannel } from "../../channels/dom-channel.js";
import { createAndroidWebViewCdpChannel } from "../../channels/android-cdp.js";
import { createCompositeDomChannel } from "../../channels/bridge-server.js";

export interface UiAutomator2DriverOptions {
  /** Optional pre-configured DOM channel (e.g. spana-bridge) */
  domChannel?: DomChannel;
  /** Optional explicit local TCP port for Android WebView CDP forwarding */
  cdpPort?: number;
  /** Whether to expose the direct Android WebView CDP channel (default: true) */
  enableWebViewCdp?: boolean;
  /**
   * When a DOM channel (spana-bridge or WebView CDP) is already connected after initial boot,
   * reuse the running app via fast storage clear + reload (~40ms) on subsequent `launchApp()`
   * calls instead of cold-killing (`adbForceStop`) and relaunching the entire APK. Default: true.
   */
  fastWebViewReset?: boolean;
}

export function createUiAutomator2Driver(
  host: string,
  port: number,
  serial: string,
  packageName: string,
  driverOptions?: UiAutomator2DriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.gen(function* () {
    const client = new UiAutomator2Client(host, port);
    let currentContext = "NATIVE_APP";
    let hasLaunchedOnce = false;
    let appStopped = false;

    const waitForAndroidReady = async (maxMs: number): Promise<void> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        try {
          await client.getWindowSize();
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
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

    // Create session — must succeed before we can do anything
    yield* Effect.tryPromise({
      try: () => client.createSession(packageName),
      catch: (e) =>
        new DriverError({
          message: `Failed to create UiAutomator2 session: ${formatError(e)}`,
        }),
    });

    const service: RawDriverService = {
      domChannel,
      ...androidDeviceControls(serial),
      setOrientation: (orientation) =>
        deviceEffect("setOrientation", () =>
          client.setOrientation(orientation === "portrait" ? "PORTRAIT" : "LANDSCAPE"),
        ),

      // -----------------------------------------------------------------------
      // Hierarchy
      // -----------------------------------------------------------------------
      dumpHierarchy: () =>
        Effect.tryPromise({
          try: () => client.getSource(),
          catch: (e) =>
            new DriverError({ message: `Failed to get page source: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Coordinate-level actions
      // -----------------------------------------------------------------------
      tapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: () => client.performTap(x, y),
          catch: (e) => new DriverError({ message: `Tap failed: ${formatError(e)}` }),
        }),

      doubleTapAtCoordinate: (x, y) =>
        Effect.tryPromise({
          try: async () => {
            // Use two quick taps instead of native double-click gesture,
            // because React Native Pressable treats onPress as individual taps
            // and the native double_click gesture doesn't fire onPress twice.
            // Send both taps as fast as possible — the React handler
            // checks Date.now() gap < 400ms between onPress events.
            // Network latency to UiAutomator2 server adds ~100-200ms per tap,
            // so we don't add any extra delay.
            await client.performTap(x, y);
            await client.performTap(x, y);
          },
          catch: (e) => new DriverError({ message: `Double tap failed: ${formatError(e)}` }),
        }),

      longPressAtCoordinate: (x, y, duration) =>
        Effect.tryPromise({
          try: () => client.performLongPress(x, y, duration),
          catch: (e) => new DriverError({ message: `Long press failed: ${formatError(e)}` }),
        }),

      swipe: (sx, sy, ex, ey, dur) =>
        Effect.tryPromise({
          try: () => client.performSwipe(sx, sy, ex, ey, dur),
          catch: (e) => new DriverError({ message: `Swipe failed: ${formatError(e)}` }),
        }),

      pinch: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () => client.performPinch(cx, cy, scale, duration),
          catch: (e) => new DriverError({ message: `Pinch failed: ${formatError(e)}` }),
        }),

      zoom: (cx, cy, scale, duration) =>
        Effect.tryPromise({
          try: () => client.performZoom(cx, cy, scale, duration),
          catch: (e) => new DriverError({ message: `Zoom failed: ${formatError(e)}` }),
        }),

      multiTouch: (sequences) =>
        Effect.tryPromise({
          try: () => client.performMultiTouch(sequences),
          catch: (e) => new DriverError({ message: `Multi-touch failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Text input
      // -----------------------------------------------------------------------
      inputText: (text) =>
        Effect.tryPromise({
          try: () => client.sendKeys(text),
          catch: (e) => new DriverError({ message: `Input text failed: ${formatError(e)}` }),
        }),

      replaceFocusedText: (text) =>
        Effect.tryPromise({
          try: () => client.setFocusedText(text),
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
          try: () => client.hideKeyboard(),
          catch: (e) => new DriverError({ message: `Hide keyboard failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Queries
      // -----------------------------------------------------------------------
      takeScreenshot: () =>
        Effect.tryPromise({
          try: async () => {
            const base64 = await client.getScreenshot();
            return new Uint8Array(Buffer.from(base64, "base64"));
          },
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
              isEmulator: host === "localhost" || host === "127.0.0.1",
              screenWidth: size.width,
              screenHeight: size.height,
              driverType: "uiautomator2" as const,
            };
          },
          catch: (e) => new DriverError({ message: `Get device info failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // App lifecycle
      // -----------------------------------------------------------------------
      launchApp: (bundleId, opts?: LaunchOptions) =>
        Effect.tryPromise({
          try: async () => {
            // Fast WebView reset path: skip cold adbForceStop + APK restart (~1–2s) when
            // a DOM channel is live and no native relaunch flags are requested.
            // Only reload when `clearState` explicitly requests a reset.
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
              if (!opts?.clearState) {
                return;
              }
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
                // Fall back to full native relaunch if WebView reload fails
              }
            }

            if (opts?.clearState) {
              await domChannel?.disconnect().catch(() => {});
              adbClearApp(serial, bundleId);
            }
            if (opts?.clearKeychain) {
              console.warn("clearKeychain is not supported on Android, skipping.");
            }
            if (hasLaunchDeviceState(opts?.deviceState)) {
              console.warn(
                "deviceState launch overrides are not supported in local Android mode yet. " +
                  "Use Appium Android mode for language/locale/timeZone session defaults.",
              );
            }
            if (opts?.deepLink) {
              adbOpenLink(serial, opts.deepLink, bundleId);
              await waitForAndroidReady(500);
            } else {
              // Disconnect old WebView CDP forward before force-stopping so dead
              // `adb forward` entries don't leak across relaunches.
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
            try {
              await client.activateApp(pkg);
            } catch {
              adbLaunchApp(serial, pkg);
            }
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
            if (focus.includes(pkg)) return "foreground" as const;
            return "background" as const;
          },
          catch: (e) => new DriverError({ message: `Get app state failed: ${formatError(e)}` }),
        }),

      acceptSystemAlert: () =>
        Effect.tryPromise({
          try: async () => {
            const xml = await client.getSource();
            const root = parseAndroidHierarchy(xml);
            const all = flattenElements(root);
            const acceptIds = new Set([
              "com.android.permissioncontroller:id/permission_allow_button",
              "com.android.permissioncontroller:id/permission_allow_foreground_only_button",
              "com.android.permissioncontroller:id/permission_allow_one_time_button",
              "com.android.packageinstaller:id/permission_allow_button",
              "android:id/button1",
            ]);
            const match = all.find(
              (el) =>
                el.visible !== false &&
                ((el.id !== undefined && acceptIds.has(el.id)) ||
                  (el.clickable &&
                    el.text !== undefined &&
                    /^(allow|while using the app|ok)$/i.test(el.text.trim()) &&
                    (el.attributes?.["package"] === "com.android.permissioncontroller" ||
                      el.attributes?.["package"] === "com.google.android.permissioncontroller" ||
                      el.attributes?.["package"] === "android"))),
            );
            if (!match) return false;
            const { x, y } = centerOf(match);
            await client.performTap(x, y);
            return true;
          },
          catch: (e) =>
            new DriverError({ message: `Accept system alert failed: ${formatError(e)}` }),
        }),

      dismissSystemAlert: () =>
        Effect.tryPromise({
          try: async () => {
            const xml = await client.getSource();
            const root = parseAndroidHierarchy(xml);
            const all = flattenElements(root);
            const denyIds = new Set([
              "com.android.permissioncontroller:id/permission_deny_button",
              "com.android.permissioncontroller:id/permission_deny_and_dont_ask_again_button",
              "com.android.packageinstaller:id/permission_deny_button",
              "android:id/button2",
            ]);
            const match = all.find(
              (el) =>
                el.visible !== false &&
                ((el.id !== undefined && denyIds.has(el.id)) ||
                  (el.clickable &&
                    el.text !== undefined &&
                    /^(don't allow|deny|cancel)$/i.test(el.text.trim()) &&
                    (el.attributes?.["package"] === "com.android.permissioncontroller" ||
                      el.attributes?.["package"] === "com.google.android.permissioncontroller" ||
                      el.attributes?.["package"] === "android"))),
            );
            if (!match) return false;
            const { x, y } = centerOf(match);
            await client.performTap(x, y);
            return true;
          },
          catch: (e) =>
            new DriverError({ message: `Dismiss system alert failed: ${formatError(e)}` }),
        }),

      killApp: (bundleId) =>
        Effect.tryPromise({
          try: async () => {
            await domChannel?.disconnect().catch(() => {});
            if (!bundleId) return;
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
              if (domChannel.reload) {
                await domChannel.reload();
              }
              return;
            }
            adbForceStop(serial, bundleId);
            adbClearApp(serial, bundleId);
          },
          catch: (e) => new DriverError({ message: `Clear app state failed: ${formatError(e)}` }),
        }),

      resetFast: () =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel) {
              throw new Error("resetFast() requires a connected DOM channel (spana-bridge or CDP)");
            }
            if (domChannel.clearStorage) {
              await domChannel.clearStorage({
                localStorage: true,
                sessionStorage: true,
                cookies: true,
                indexedDB: true,
                capacitorPreferences: true,
              });
            } else {
              await domChannel.evaluate(`(() => {
                try { localStorage.clear(); } catch {}
                try { sessionStorage.clear(); } catch {}
              })()`);
            }
            if (domChannel.reload) {
              await domChannel.reload();
            } else {
              await domChannel.evaluate("window.location.reload()");
            }
          },
          catch: (e) => new DriverError({ message: `Fast reset failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Navigation
      // -----------------------------------------------------------------------
      openLink: (url) =>
        Effect.tryPromise({
          try: async () => {
            adbOpenLink(serial, url, packageName);
            // Poll briefly for the target package to foreground instead of sleeping a fixed 1000 ms.
            const deadline = Date.now() + 1000;
            while (Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 40));
              try {
                const src = await client.getSource();
                if (!packageName || src.includes(`package="${packageName}"`)) break;
              } catch {
                // Keep polling until the intent finishes settling.
              }
            }
          },
          catch: (e) => new DriverError({ message: `Open link failed: ${formatError(e)}` }),
        }),

      back: () =>
        Effect.tryPromise({
          // KEYCODE_BACK = 4
          try: () => client.pressKeyCode(4),
          catch: (e) => new DriverError({ message: `Back failed: ${formatError(e)}` }),
        }),

      // -----------------------------------------------------------------------
      // Direct DOM evaluation via spana-bridge or Android WebView CDP,
      // falling back to UiAutomator2 /execute/sync when no DOM channel attaches.
      // -----------------------------------------------------------------------
      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel) {
              try {
                return await domChannel.evaluate<T>(script, ...args);
              } catch (domErr) {
                // Fall back to UiAutomator2 executeScript if direct CDP/bridge isn't reachable
                if (typeof client.executeScript === "function") {
                  try {
                    return (await client.executeScript(
                      typeof script === "function"
                        ? `return (${script.toString()})(...arguments)`
                        : script,
                      args,
                    )) as T;
                  } catch {
                    throw domErr;
                  }
                }
                throw domErr;
              }
            }
            return (await client.executeScript(
              typeof script === "function" ? `return (${script.toString()})(...arguments)` : script,
              args,
            )) as T;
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
                for (const target of targets) {
                  contexts.add(`WEBVIEW_${target.id}`);
                }
              } catch {
                // Ignore if no debuggable webview is active
              }
            }
            if (typeof client.getContexts === "function") {
              try {
                const uaContexts = await client.getContexts();
                for (const ctx of uaContexts) contexts.add(ctx);
              } catch {
                // Direct UiAutomator2 server may not implement /contexts
              }
            }
            return Array.from(contexts);
          },
          catch: (e) => new DriverError({ message: `getContexts failed: ${formatError(e)}` }),
        }),

      getCurrentContext: () =>
        Effect.tryPromise({
          try: async () => {
            if (currentContext !== "NATIVE_APP") return currentContext;
            if (typeof client.getCurrentContext === "function") {
              try {
                return await client.getCurrentContext();
              } catch {
                return currentContext;
              }
            }
            return currentContext;
          },
          catch: (e) => new DriverError({ message: `getCurrentContext failed: ${formatError(e)}` }),
        }),

      setContext: (contextId: string) =>
        Effect.tryPromise({
          try: async () => {
            if (contextId === "NATIVE_APP") {
              currentContext = "NATIVE_APP";
              if (typeof client.setContext === "function") {
                await client.setContext("NATIVE_APP").catch(() => {});
              }
              return;
            }
            if (contextId.startsWith("WEBVIEW_") && domChannel) {
              const targetId = contextId.slice("WEBVIEW_".length);
              if (domChannel.selectTarget) {
                try {
                  await domChannel.selectTarget(targetId);
                  currentContext = contextId;
                  return;
                } catch {
                  // Fall through to client.setContext
                }
              }
            }
            await client.setContext(contextId);
            currentContext = contextId;
          },
          catch: (e) => new DriverError({ message: `setContext failed: ${formatError(e)}` }),
        }),

      mockNetwork: (matcher, response) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel?.mockNetwork) {
              throw new Error(
                "mockNetwork() is not supported on native Android traffic; enable WebView debugging or install spana-bridge for WebView requests",
              );
            }
            await domChannel.mockNetwork(matcher, response);
          },
          catch: (e) => new DriverError({ message: `mockNetwork failed: ${formatError(e)}` }),
        }),

      blockNetwork: (matcher) =>
        Effect.tryPromise({
          try: async () => {
            if (!domChannel?.blockNetwork) {
              throw new Error(
                "blockNetwork() is not supported on native Android traffic; enable WebView debugging or install spana-bridge for WebView requests",
              );
            }
            await domChannel.blockNetwork(matcher);
          },
          catch: (e) => new DriverError({ message: `blockNetwork failed: ${formatError(e)}` }),
        }),

      clearNetworkMocks: () =>
        Effect.tryPromise({
          try: async () => {
            if (domChannel?.clearNetworkMocks) {
              await domChannel.clearNetworkMocks();
            }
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

      // -----------------------------------------------------------------------
      // Network conditions
      // -----------------------------------------------------------------------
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

            // Reset case: no profile, no offline, no custom values
            if (!resolved.offline && !hasThrottling) {
              if (isEmulator) {
                adbResetNetwork(serial);
              } else {
                adbSetAirplaneMode(serial, false);
              }
              return;
            }

            // Offline
            if (resolved.offline) {
              if (isEmulator) {
                adbSetWifi(serial, false);
                adbSetData(serial, false);
              } else {
                adbSetAirplaneMode(serial, true);
              }
              return;
            }

            // Throttling
            if (hasThrottling) {
              if (!isEmulator) {
                throw new DriverError({
                  message:
                    "Network throttling is not supported on physical Android devices. " +
                    "Use an emulator or a cloud provider.",
                });
              }

              // Ensure wifi/data are on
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
          catch: (e) => {
            if (e instanceof DriverError) return e;
            return new DriverError({ message: `setNetworkConditions failed: ${formatError(e)}` });
          },
        }),
    };

    return service;
  });
}
