/**
 * iOS raw driver implemented on top of the generic Appium client.
 *
 * All operations go through Appium HTTP endpoints --- no xcrun, no iproxy,
 * no local WDA tooling. This makes the driver suitable for cloud providers
 * (BrowserStack, Sauce Labs, etc.) as well as remote Appium servers.
 *
 * ## Endpoint conventions
 *
 * See `docs/internals/appium-endpoints.md` for the full allow/avoid list.
 *
 * Summary: prefer W3C-standard endpoints (`/actions`, `/execute/sync` with
 * `mobile:` commands, `/source`, `/screenshot`) over Appium-proprietary
 * extensions. Proprietary extensions diverge across Appium versions and
 * cloud providers.
 *
 * Key differences from the Android Appium driver:
 * - back() is not supported (iOS has no system back button)
 * - clearAppState uses terminate + clearApp; mobile: clearApp may not exist on
 *   older XCUITest driver versions (e.g. BrowserStack), so we fall back to
 *   terminate-only and log a warning.
 */

import { Effect } from "effect";
import { DriverError, formatError } from "../../errors.js";
import { splitGraphemes } from "../../core/graphemes.js";
import { buildIOSLaunchConfiguration } from "../launch-options.js";
import { deviceEffect } from "../device-controls.js";
import type { RawDriverService, LaunchOptions, NetworkConditions } from "../raw-driver.js";
import { resolveNetworkConditions } from "../network-profiles.js";
import type { AppiumClient } from "./client.js";
import { getAppiumWindowSize } from "./window-size.js";

export function createAppiumIOSDriver(
  client: AppiumClient,
): Effect.Effect<RawDriverService, DriverError> {
  const mobile = async (command: string, params: Record<string, unknown>) => {
    await client.request("POST", client.sessionPath("/execute/sync"), {
      script: `mobile: ${command}`,
      args: [params],
    });
  };
  const service: RawDriverService = {
    setOrientation: (orientation) =>
      deviceEffect("setOrientation", async () => {
        await client.request("POST", client.sessionPath("/orientation"), {
          orientation: orientation.toUpperCase(),
        });
      }),
    setGeolocation: ({ latitude, longitude }) =>
      deviceEffect("setGeolocation", () => mobile("setSimulatedLocation", { latitude, longitude })),
    setPermission: (bundleId, permission, state) =>
      deviceEffect("setPermission", () =>
        mobile("setPermission", {
          bundleId,
          access: { [permission]: state === "grant" ? "yes" : "no" },
        }),
      ),
    setBiometricEnrollment: (isEnabled) =>
      deviceEffect("setBiometricEnrollment", () => mobile("enrollBiometric", { isEnabled })),
    simulateBiometric: (options) =>
      deviceEffect("simulateBiometric", () => {
        if (options.type === "fingerprint") throw new Error("Use touchId or faceId on iOS");
        return mobile("sendBiometricMatch", { type: options.type, match: options.match ?? true });
      }),
    sendPushNotification: (bundleId, payload) =>
      deviceEffect("sendPushNotification", () => mobile("pushNotification", { bundleId, payload })),
    // -----------------------------------------------------------------------
    // Hierarchy
    // -----------------------------------------------------------------------
    dumpHierarchy: () =>
      Effect.tryPromise({
        try: () => client.request<string>("GET", client.sessionPath("/source")),
        catch: (e) => new DriverError({ message: `Failed to get page source: ${formatError(e)}` }),
      }),

    // -----------------------------------------------------------------------
    // Coordinate-level actions (W3C touch pointer actions for iOS)
    // -----------------------------------------------------------------------
    tapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "pointer",
                id: "finger1",
                parameters: { pointerType: "touch" },
                actions: [
                  { type: "pointerMove", duration: 0, x, y },
                  { type: "pointerDown", button: 0 },
                  { type: "pointerUp", button: 0 },
                ],
              },
            ],
          }),
        catch: (e) => new DriverError({ message: `Tap failed: ${formatError(e)}` }),
      }),

    doubleTapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "pointer",
                id: "finger1",
                parameters: { pointerType: "touch" },
                actions: [
                  { type: "pointerMove", duration: 0, x, y },
                  { type: "pointerDown", button: 0 },
                  { type: "pointerUp", button: 0 },
                  { type: "pause", duration: 40 },
                  { type: "pointerDown", button: 0 },
                  { type: "pointerUp", button: 0 },
                ],
              },
            ],
          }),
        catch: (e) => new DriverError({ message: `Double tap failed: ${formatError(e)}` }),
      }),

    longPressAtCoordinate: (x, y, duration) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "pointer",
                id: "finger1",
                parameters: { pointerType: "touch" },
                actions: [
                  { type: "pointerMove", duration: 0, x, y },
                  { type: "pointerDown", button: 0 },
                  { type: "pause", duration },
                  { type: "pointerUp", button: 0 },
                ],
              },
            ],
          }),
        catch: (e) => new DriverError({ message: `Long press failed: ${formatError(e)}` }),
      }),

    swipe: (sx, sy, ex, ey, dur) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "pointer",
                id: "finger1",
                parameters: { pointerType: "touch" },
                actions: [
                  { type: "pointerMove", duration: 0, x: sx, y: sy },
                  { type: "pointerDown", button: 0 },
                  { type: "pointerMove", duration: dur, x: ex, y: ey },
                  { type: "pointerUp", button: 0 },
                ],
              },
            ],
          }),
        catch: (e) => new DriverError({ message: `Swipe failed: ${formatError(e)}` }),
      }),

    // -----------------------------------------------------------------------
    // Text input
    // -----------------------------------------------------------------------
    inputText: (text) =>
      Effect.tryPromise({
        try: () => {
          const keyActions: Array<{ type: string; value?: string }> = [];
          for (const segment of splitGraphemes(text)) {
            keyActions.push({ type: "keyDown", value: segment });
            keyActions.push({ type: "keyUp", value: segment });
          }
          return client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "key",
                id: "keyboard",
                actions: keyActions,
              },
            ],
          });
        },
        catch: (e) => new DriverError({ message: `Input text failed: ${formatError(e)}` }),
      }),

    pressKey: (key) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/actions"), {
            actions: [
              {
                type: "key",
                id: "keyboard",
                actions: [
                  { type: "keyDown", value: key },
                  { type: "keyUp", value: key },
                ],
              },
            ],
          }),
        catch: (e) => new DriverError({ message: `Press key failed: ${formatError(e)}` }),
      }),

    hideKeyboard: () =>
      Effect.tryPromise({
        try: () => client.request("POST", client.sessionPath("/appium/device/hide_keyboard")),
        catch: (e) => new DriverError({ message: `Hide keyboard failed: ${formatError(e)}` }),
      }),

    // -----------------------------------------------------------------------
    // Queries
    // -----------------------------------------------------------------------
    takeScreenshot: () =>
      Effect.tryPromise({
        try: async () => {
          const base64 = await client.request<string>("GET", client.sessionPath("/screenshot"));
          return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        },
        catch: (e) => new DriverError({ message: `Screenshot failed: ${formatError(e)}` }),
      }),

    getDeviceInfo: () =>
      Effect.tryPromise({
        try: async () => {
          const size = await getAppiumWindowSize(client);
          const caps = client.getSessionCaps();
          return {
            platform: "ios" as const,
            deviceId: client.getSessionId() ?? "appium",
            name:
              typeof caps["deviceName"] === "string" ? caps["deviceName"] : "iOS Device (Appium)",
            isEmulator: false,
            screenWidth: size.width,
            screenHeight: size.height,
            driverType: "appium" as const,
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
          const launchConfig = buildIOSLaunchConfiguration(opts);
          if (opts?.clearState) {
            // Terminate -> clearApp -> relaunch (clean launch without uninstalling).
            // mobile: clearApp requires appium-xcuitest-driver 4.17+ and may not be
            // available on all cloud providers; fall back to terminate-only, which
            // still clears in-memory state (text fields, current route, etc.) even
            // though AsyncStorage and keychain persist.
            try {
              await client.request("POST", client.sessionPath("/appium/device/terminate_app"), {
                appId: bundleId,
              });
            } catch {
              /* app may not be running */
            }
            try {
              await client.executeScript("mobile: clearApp", [{ bundleId }]);
            } catch (e) {
              console.warn(
                `mobile: clearApp unavailable on this provider; falling back to terminate-only. In-memory state will still be reset. (${formatError(e)})`,
              );
            }
          }

          if (!launchConfig) {
            await client.request("POST", client.sessionPath("/appium/device/activate_app"), {
              appId: bundleId,
            });
          }

          if (opts?.clearKeychain) {
            console.warn(
              "clearKeychain is not available via Appium on iOS. " +
                "Use local mode with xcrun simctl for keychain operations.",
            );
          }

          if (launchConfig) {
            try {
              await client.request("POST", client.sessionPath("/appium/device/terminate_app"), {
                appId: bundleId,
              });
            } catch {
              /* app may not be running */
            }
            await client.executeScript("mobile: launchApp", [
              {
                bundleId,
                arguments: launchConfig.arguments,
                environment: launchConfig.environment,
              },
            ]);
          }

          if (opts?.deepLink) {
            await client.request("POST", client.sessionPath("/url"), {
              url: opts.deepLink,
            });
          }
        },
        catch: (e) => new DriverError({ message: `Launch app failed: ${formatError(e)}` }),
      }),

    stopApp: (bundleId) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/appium/device/terminate_app"), {
            appId: bundleId,
          }),
        catch: (e) => new DriverError({ message: `Stop app failed: ${formatError(e)}` }),
      }),

    killApp: (bundleId) =>
      Effect.tryPromise({
        try: () =>
          client.request("POST", client.sessionPath("/appium/device/terminate_app"), {
            appId: bundleId,
          }),
        catch: (e) => new DriverError({ message: `Kill app failed: ${formatError(e)}` }),
      }),

    clearAppState: (bundleId) =>
      Effect.tryPromise({
        try: async () => {
          try {
            await client.request("POST", client.sessionPath("/appium/device/terminate_app"), {
              appId: bundleId,
            });
          } catch {
            /* app may not be running */
          }
          await client.executeScript("mobile: clearApp", [{ bundleId }]);
        },
        catch: (e) =>
          new DriverError({
            message:
              `Clear app state failed: ${formatError(e)}. ` +
              "Note: clearApp may not be available on all iOS Appium providers. " +
              "If this persists, consider using terminate + uninstall + install instead.",
          }),
      }),

    // -----------------------------------------------------------------------
    // Navigation
    // -----------------------------------------------------------------------
    openLink: (url) =>
      Effect.tryPromise({
        try: () => client.request("POST", client.sessionPath("/url"), { url }),
        catch: (e) => new DriverError({ message: `Open link failed: ${formatError(e)}` }),
      }),

    back: () =>
      Effect.fail(
        new DriverError({
          message:
            "back() is not supported on iOS. Use navigation within the app or swipe gestures.",
        }),
      ),

    // -----------------------------------------------------------------------
    // Scripting (works when switched to a WebView context)
    // -----------------------------------------------------------------------
    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      Effect.tryPromise({
        try: () =>
          client.request<T>("POST", client.sessionPath("/execute/sync"), {
            script:
              typeof script === "function" ? `return (${script.toString()})(...arguments)` : script,
            args,
          }),
        catch: (e) => new DriverError({ message: `evaluate() failed: ${formatError(e)}` }),
      }),

    // -----------------------------------------------------------------------
    // WebView / hybrid context switching
    // -----------------------------------------------------------------------
    getContexts: () =>
      Effect.tryPromise({
        try: () => client.getContexts(),
        catch: (e) => new DriverError({ message: `getContexts failed: ${formatError(e)}` }),
      }),

    getCurrentContext: () =>
      Effect.tryPromise({
        try: () => client.getCurrentContext(),
        catch: (e) => new DriverError({ message: `getCurrentContext failed: ${formatError(e)}` }),
      }),

    setContext: (contextId: string) =>
      Effect.tryPromise({
        try: () => client.setContext(contextId),
        catch: (e) => new DriverError({ message: `setContext failed: ${formatError(e)}` }),
      }),

    // -----------------------------------------------------------------------
    // Network conditions
    // -----------------------------------------------------------------------
    setNetworkConditions: (conditions: NetworkConditions) =>
      Effect.tryPromise({
        try: () => {
          const resolved = resolveNetworkConditions(conditions);
          const hasAnyValue =
            conditions.profile !== undefined ||
            conditions.offline !== undefined ||
            conditions.latencyMs !== undefined ||
            conditions.downloadThroughputKbps !== undefined ||
            conditions.uploadThroughputKbps !== undefined;

          if (!hasAnyValue) {
            // Reset: restore full connectivity
            return client.executeScript("mobile: setConnectivity", [
              { wifi: true, data: true, airplaneMode: false },
            ]);
          }

          if (resolved.offline) {
            return client.executeScript("mobile: setConnectivity", [
              { wifi: false, data: false, airplaneMode: true },
            ]);
          }

          // Non-offline (profile or custom values): set connectivity to online.
          // True throttling requires provider-specific commands.
          return client.executeScript("mobile: setConnectivity", [
            { wifi: true, data: true, airplaneMode: false },
          ]);
        },
        catch: (e) =>
          new DriverError({ message: `setNetworkConditions failed: ${formatError(e)}` }),
      }),
  };

  return Effect.succeed(service);
}
