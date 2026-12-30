import { runEffectPromise } from "../effect/runtime.js";
import { beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { Effect } from "effect";
import { z } from "zod";
import {
  AppleWebInspectorClient,
  decodeWebInspectorFrames,
  encodeWebInspectorPacket,
  parseLaunchdSimPid,
  parseWebInspectorXmlFrame,
  parseWebInspectorSocketFromLsof,
} from "../channels/apple-webinspector.js";
import type { MinimalWebSocket } from "../channels/cdp-client.js";
import { WebKitInspectorChannel } from "../channels/webkit-inspector.js";
import { AndroidWebViewCdpChannel, selectAndroidWebViewSocket } from "../channels/android-cdp.js";
import { parseDevicectlPhysicalDevices } from "../device/ios.js";
import {
  buildWdaSystemUIPredicate,
  formatIOSLaunchArguments,
  wdaInlineElementToElement,
} from "./wda/driver.js";
import { WDAClient } from "./wda/client.js";
import { parseIOSHierarchy } from "./wda/pagesource.js";
import { UiAutomator2Client } from "./uiautomator2/client.js";
import { resolveAndroidKeyCode, resolveIOSKey } from "./native-keys.js";
import { validateConfig } from "../schemas/config.js";
import { systemUI } from "../schemas/selector.js";
import { findElement, findElements } from "../smart/element-matcher.js";
import { waitForElement } from "../smart/auto-wait.js";
import { suite } from "../api/suite.js";
import { orchestrate } from "../core/orchestrator.js";
import type { RawDriverService } from "./raw-driver.js";
import { DriverError } from "../errors.js";

type WsListener = Parameters<MinimalWebSocket["addEventListener"]>[1];

const OuterSocketDataSchema = z.object({
  method: z.string(),
  params: z.object({ targetId: z.string().optional() }).optional(),
});

const WebKitRpcSchema = z.object({
  id: z.number(),
  method: z.string(),
  params: z
    .object({
      returnByValue: z.boolean().optional(),
      expression: z.string().optional(),
    })
    .optional(),
});

function buildWebKitRpcResult(msg: z.infer<typeof WebKitRpcSchema>) {
  switch (msg.method) {
    case "Runtime.evaluate":
      if (msg.params?.returnByValue) {
        if ((msg.params.expression ?? "").includes("asyncValue")) {
          return {
            result: { type: "object", value: { __spanaAsync: true, token: "t1" } },
          };
        }
        return {
          result: { type: "object", value: { __spanaAsync: false, value: 42 } },
        };
      }
      return { result: { type: "object", objectId: "promise-obj-1" } };
    case "Runtime.awaitPromise":
      return { result: { type: "string", value: "resolved-async" } };
    case "Runtime.releaseObject":
      return {};
    default:
      return undefined;
  }
}

function makeBinaryPlistFrame(xmlPacket: Buffer): Buffer {
  // Strip 4-byte length prefix, convert XML to binary1 via plutil, re-prefix
  const xml = xmlPacket.subarray(4);
  const bin = execFileSync("plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
    input: xml,
  });
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bin.length, 0);
  return Buffer.concat([header, bin]);
}

const hasPlutil = process.platform === "darwin";

describe("v0.34 native iOS & Android field report fixes", () => {
  let bplistFixtures: {
    apps1: Buffer;
    listing1: Buffer;
    listing2: Buffer;
    targetCreated1: Buffer;
    targetCreated2: Buffer;
    disconnect1: Buffer;
    connect2: Buffer;
    reply1: Buffer;
    reply2: Buffer;
  } | null = null;

  beforeAll(() => {
    if (!hasPlutil) return;
    bplistFixtures = {
      apps1: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_reportConnectedApplicationList:", {
          WIRApplicationDictionaryKey: {
            "PID:1001": {
              WIRApplicationIdentifierKey: "PID:1001",
              WIRApplicationBundleIdentifierKey: "com.acme.hybrid",
              WIRIsApplicationProxyKey: false,
            },
          },
        }),
      ),
      listing1: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentListing:", {
          WIRApplicationIdentifierKey: "PID:1001",
          WIRListingKey: {
            "1": {
              WIRPageIdentifierKey: 1,
              WIRURLKey: "capacitor://localhost/home",
              WIRTitleKey: "Acme",
            },
          },
        }),
      ),
      listing2: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentListing:", {
          WIRApplicationIdentifierKey: "PID:2002",
          WIRListingKey: {
            "1": {
              WIRPageIdentifierKey: 1,
              WIRURLKey: "capacitor://localhost/home",
              WIRTitleKey: "Acme",
            },
          },
        }),
      ),
      targetCreated1: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentData:", {
          WIRApplicationIdentifierKey: "PID:1001",
          WIRMessageDataKey: Buffer.from(
            JSON.stringify({
              method: "Target.targetCreated",
              params: { targetInfo: { targetId: "page-1", type: "page" } },
            }),
          ),
        }),
      ),
      targetCreated2: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentData:", {
          WIRApplicationIdentifierKey: "PID:2002",
          WIRMessageDataKey: Buffer.from(
            JSON.stringify({
              method: "Target.targetCreated",
              params: { targetInfo: { targetId: "page-1", type: "page" } },
            }),
          ),
        }),
      ),
      disconnect1: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationDisconnected:", {
          WIRApplicationIdentifierKey: "PID:1001",
        }),
      ),
      connect2: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationConnected:", {
          WIRApplicationIdentifierKey: "PID:2002",
          WIRApplicationBundleIdentifierKey: "com.acme.hybrid",
        }),
      ),
      reply1: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentData:", {
          WIRApplicationIdentifierKey: "PID:1001",
          WIRMessageDataKey: Buffer.from(
            JSON.stringify({
              method: "Target.dispatchMessageFromTarget",
              params: {
                targetId: "page-1",
                message: JSON.stringify({
                  id: 1,
                  result: { result: { type: "string", value: "PID:1001" } },
                }),
              },
            }),
          ),
        }),
      ),
      reply2: makeBinaryPlistFrame(
        encodeWebInspectorPacket("_rpc_applicationSentData:", {
          WIRApplicationIdentifierKey: "PID:2002",
          WIRMessageDataKey: Buffer.from(
            JSON.stringify({
              method: "Target.dispatchMessageFromTarget",
              params: {
                targetId: "page-1",
                message: JSON.stringify({
                  id: 3,
                  result: { result: { type: "string", value: "PID:2002" } },
                }),
              },
            }),
          ),
        }),
      ),
    };
  });
  test("0001: parseDevicectlPhysicalDevices skips booted simulators reported by Xcode 27 devicectl", () => {
    const devicectlJson = {
      result: {
        devices: [
          {
            identifier: "SIM-1",
            hardwareProperties: {
              deviceType: "iPhone",
              reality: "simulated",
              udid: "00000000-SIM-1",
            },
            connectionProperties: {
              transportType: "sameMachine",
              tunnelState: "connected",
            },
            deviceProperties: { name: "iPhone 17 Pro" },
          },
          {
            identifier: "REAL-1",
            hardwareProperties: {
              deviceType: "iPhone",
              reality: "physical",
              udid: "00008130-REAL1",
            },
            connectionProperties: {
              transportType: "wired",
              tunnelState: "connected",
            },
            deviceProperties: { name: "Anton's iPhone" },
          },
          {
            identifier: "REAL-OFFLINE",
            hardwareProperties: {
              deviceType: "iPhone",
              reality: "physical",
              udid: "00008130-OFFLINE",
            },
            connectionProperties: {
              transportType: "localNetwork",
              tunnelState: "disconnected",
            },
            deviceProperties: { name: "Offline iPhone" },
          },
        ],
      },
    };

    const physical = parseDevicectlPhysicalDevices(devicectlJson);
    expect(physical).toEqual([
      { udid: "00008130-REAL1", name: "Anton's iPhone", connectionType: "USB" },
    ]);
  });

  test("0001: parses launchd_sim PID and webinspectord_sim socket from ps + lsof", () => {
    const psOut = [
      "  101 /sbin/launchd",
      " 4210 /Library/Developer/CoreSimulator/Volumes/iOS_27/launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/AAA-111/data/var/run/launchd_bootstrap.plist",
      " 5312 /Library/Developer/CoreSimulator/Volumes/iOS_27/launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/BBB-222/data/var/run/launchd_bootstrap.plist",
    ].join("\n");

    expect(parseLaunchdSimPid(psOut, "BBB-222")).toBe(5312);
    expect(parseLaunchdSimPid(psOut, "CCC-333")).toBeNull();
    expect(parseLaunchdSimPid(psOut)).toBe(4210);

    const lsofOut = [
      "p5312",
      "f12",
      "n/private/var/tmp/com.apple.launchd.abc123/Listeners",
      "f15",
      "n/private/var/tmp/com.apple.launchd.abc123/com.apple.webinspectord_sim.socket",
    ].join("\n");

    expect(parseWebInspectorSocketFromLsof(lsofOut)).toBe(
      "/private/var/tmp/com.apple.launchd.abc123/com.apple.webinspectord_sim.socket",
    );
  });

  test.if(hasPlutil)(
    "0001 + 0004: AppleWebInspectorClient handles binary plist, PID:<n>, Target model, and detachPage across relaunches",
    async () => {
      if (!bplistFixtures) throw new Error("Expected bplistFixtures to be initialized");
      const fx = bplistFixtures;
      let phase: 1 | 2 = 1;
      let socketDestroyed = false;
      const receivedOuters: Array<{ method: string; targetId?: string | undefined }> = [];

      class ModernWebInspectorSocket extends Socket {
        override write(data: string | Uint8Array): boolean {
          const buf = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
          const { frames } = decodeWebInspectorFrames(buf);
          for (const frame of frames) {
            const parsed = parseWebInspectorXmlFrame(frame);
            if (parsed.selector === "_rpc_reportIdentifier:") {
              queueMicrotask(() => this.emit("data", fx.apps1));
            } else if (parsed.selector === "_rpc_forwardGetListing:") {
              queueMicrotask(() => this.emit("data", phase === 1 ? fx.listing1 : fx.listing2));
            } else if (parsed.selector === "_rpc_forwardSocketSetup:") {
              queueMicrotask(() =>
                this.emit("data", phase === 1 ? fx.targetCreated1 : fx.targetCreated2),
              );
            } else if (parsed.selector === "_rpc_forwardSocketData:") {
              const rawMatch = frame.match(
                /<key>WIRSocketDataKey<\/key>\s*<data>([\s\S]*?)<\/data>/,
              );
              const encoded = rawMatch?.[1];
              if (!encoded) throw new Error("Expected WIRSocketDataKey payload");
              const outerRaw: unknown = JSON.parse(
                Buffer.from(encoded, "base64").toString("utf-8"),
              );
              const outer = OuterSocketDataSchema.parse(outerRaw);
              receivedOuters.push({ method: outer.method, targetId: outer.params?.targetId });
              queueMicrotask(() => this.emit("data", phase === 1 ? fx.reply1 : fx.reply2));
            }
          }
          return true;
        }
        override destroy(error?: Error): this {
          socketDestroyed = true;
          return super.destroy(error);
        }
      }

      let sockInstance!: ModernWebInspectorSocket;
      const client = new AppleWebInspectorClient({
        socketPath: "/tmp/modern-webinspector.sock",
        bundleId: "com.acme.hybrid",
        connectSocket: () => {
          sockInstance = new ModernWebInspectorSocket();
          queueMicrotask(() => sockInstance.emit("connect"));
          return sockInstance;
        },
      });

      await client.connect();
      const first = await client.sendInspectorCommand<{ result: { value: string } }>(
        "Runtime.evaluate",
        { expression: "1" },
      );
      expect(first.result.value).toBe("PID:1001");

      // Simulate relaunch: detachPage() keeps socket open, old app disconnects, new PID connects
      client.detachPage();
      expect(socketDestroyed).toBe(false);
      expect(client.isConnected()).toBe(true);

      phase = 2;
      sockInstance.emit("data", fx.disconnect1);
      sockInstance.emit("data", fx.connect2);

      const second = await client.sendInspectorCommand<{ result: { value: string } }>(
        "Runtime.evaluate",
        { expression: "2" },
      );
      expect(second.result.value).toBe("PID:2002");
      expect(receivedOuters).toEqual([
        { method: "Target.sendMessageToTarget", targetId: "page-1" },
        { method: "Target.sendMessageToTarget", targetId: "page-1" },
      ]);
      expect(socketDestroyed).toBe(false);

      await client.disconnect();
      expect(socketDestroyed).toBe(true);
    },
  );

  test("0002 + 0008: WebKitInspectorChannel.evaluate uses 1 RTT for sync values and Runtime.awaitPromise for promises", async () => {
    const sentMethods: string[] = [];
    const channel = new WebKitInspectorChannel({
      webSocketUrl: "ws://fake",
      createWebSocket: () => {
        const listeners = new Map<string, Array<WsListener>>();
        const ws = {
          readyState: 1,
          addEventListener(type: string, fn: WsListener) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
          },
          send(raw: string) {
            const parsed: unknown = JSON.parse(raw);
            const msg = WebKitRpcSchema.parse(parsed);
            sentMethods.push(msg.method);
            const result = buildWebKitRpcResult(msg);
            queueMicrotask(() => {
              for (const fn of listeners.get("message") ?? []) {
                fn({ data: JSON.stringify({ id: msg.id, result }) });
              }
            });
          },
          close() {},
        };
        return ws;
      },
    });

    await channel.connect();

    // Sync value: 1 round trip
    sentMethods.length = 0;
    const syncVal = await channel.evaluate("21 * 2");
    expect(syncVal).toBe(42);
    expect(sentMethods).toEqual(["Runtime.evaluate"]);

    // Async Promise: evaluate wrapper + fetch objectId + Runtime.awaitPromise + Runtime.releaseObject
    sentMethods.length = 0;
    const asyncVal = await channel.evaluate("asyncValue()");
    expect(asyncVal).toBe("resolved-async");
    expect(sentMethods).toEqual([
      "Runtime.evaluate",
      "Runtime.evaluate",
      "Runtime.awaitPromise",
      "Runtime.releaseObject",
    ]);

    await channel.disconnect();
  });

  test("0005: selectAndroidWebViewSocket does not fall back to Chrome when strictPackageMatch is true", async () => {
    const sockets = [
      { socketName: "chrome_devtools_remote" },
      { socketName: "webview_devtools_remote_9999", pid: 9999 },
    ];
    expect(selectAndroidWebViewSocket(sockets, [1234], true)).toBeUndefined();
    expect(selectAndroidWebViewSocket(sockets, [9999], true)?.socketName).toBe(
      "webview_devtools_remote_9999",
    );

    // Connect polls until app's own socket appears instead of taking Chrome's
    let polls = 0;
    const channel = new AndroidWebViewCdpChannel({
      serial: "emulator-5554",
      packageName: "com.acme.app",
      timeoutMs: 1000,
      runAdb: (args) => {
        if (args.includes("cat /proc/net/unix")) {
          polls += 1;
          return polls < 2
            ? "0000: 00000002 00000000 00010000 0001 01 12345 @chrome_devtools_remote\n"
            : "0000: 00000002 00000000 00010000 0001 01 12345 @chrome_devtools_remote\n" +
                "0000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_7777\n";
        }
        if (args.includes("pidof 'com.acme.app'")) return "7777\n";
        return "";
      },
      fetchFn: Object.assign(
        async () =>
          new Response(
            JSON.stringify([
              {
                id: "1",
                type: "page",
                url: "https://localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1",
              },
            ]),
          ),
        { preconnect: fetch.preconnect },
      ),
      createWebSocket: () => ({
        readyState: 1,
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await channel.connect();
    expect(channel.socketName).toBe("webview_devtools_remote_7777");
    expect(polls).toBeGreaterThanOrEqual(2);
    await channel.disconnect();
  });

  test("0006: UiAutomator2Client.setFocusedText sends POST /keys with replace: true", async () => {
    const requests: Array<{ url: string; method?: string | undefined; body?: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        const body: unknown = raw ? JSON.parse(raw) : undefined;
        requests.push({
          url: req.url ?? "",
          method: req.method,
          body,
        });
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/session") {
          res.end(JSON.stringify({ sessionId: "ua2-1", value: {} }));
        } else {
          res.end(JSON.stringify({ value: null }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    const { port } = addr;

    try {
      const client = new UiAutomator2Client("127.0.0.1", port);
      await client.createSession("com.acme.app");
      await client.setFocusedText("user@example.com");

      const keysReq = requests.find((r) => r.url === "/session/ua2-1/keys");
      expect(keysReq).toBeDefined();
      expect(keysReq?.method).toBe("POST");
      expect(keysReq?.body).toEqual({
        text: "user@example.com",
        value: ["user@example.com"],
        replace: true,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("0007 + 0009: WDAClient configures inline attributes once per session and builds systemUI predicates", async () => {
    expect(buildWdaSystemUIPredicate(systemUI({ accessibilityLabel: "Email" }))).toBe(
      "label == 'Email'",
    );
    expect(buildWdaSystemUIPredicate(systemUI({ type: "textField", nth: 0 }))).toContain(
      "XCUIElementTypeTextField",
    );
    expect(buildWdaSystemUIPredicate({ accessibilityLabel: "Email" })).toBeNull();

    const el = wdaInlineElementToElement({
      type: "XCUIElementTypeButton",
      label: "Continue",
      rect: { x: 10, y: 20, width: 100, height: 44 },
      enabled: true,
    });
    expect(el.text).toBe("Continue");
    expect(el.accessibilityLabel).toBe("Continue");
    expect(el.clickable).toBe(true);

    const fieldEl = wdaInlineElementToElement({
      type: "XCUIElementTypeTextField",
      label: "Email",
      rect: { x: 10, y: 80, width: 200, height: 40 },
      enabled: true,
    });
    expect(fieldEl.text).toBeUndefined();
    expect(fieldEl.accessibilityLabel).toBe("Email");

    const paths: string[] = [];
    let sessionCounter = 0;
    const server = createServer((req, res) => {
      const pathname = req.url ?? "";
      paths.push(pathname);
      res.setHeader("Content-Type", "application/json");
      if (pathname === "/session") {
        sessionCounter += 1;
        res.end(JSON.stringify({ sessionId: `wda-${sessionCounter}`, value: {} }));
      } else if (pathname.endsWith("/elements")) {
        res.end(
          JSON.stringify({
            value: [
              {
                type: "XCUIElementTypeButton",
                label: "Continue",
                rect: { x: 0, y: 0, width: 80, height: 40 },
                enabled: true,
              },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({ value: null }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Server failed to bind a TCP port");
    const { port } = addr;

    try {
      const client = new WDAClient("127.0.0.1", port);
      await client.createSession("com.acme.app");
      await client.findElementsByPredicate("label == 'Continue'");
      await client.findElementsByPredicate("label == 'Continue'");
      // /appium/settings should only be called ONCE for this session
      expect(paths.filter((p) => p.endsWith("/appium/settings"))).toHaveLength(1);

      // Creating a new session re-applies settings once
      await client.createSession("com.acme.app");
      await client.findElementsByPredicate("label == 'Continue'");
      expect(paths.filter((p) => p.endsWith("/appium/settings"))).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("0003 + 0011 + 0012: launchArguments formatting, typingFrequency schema, unified pressKey, and iOS button text", () => {
    expect(formatIOSLaunchArguments({ env: "staging", "-debug": true })).toEqual([
      "-env",
      "staging",
      "-debug",
      "true",
    ]);

    // typingFrequency is accepted by strict config schema
    const validated = validateConfig({ defaults: { typingFrequency: 30 } });
    expect(validated.defaults?.typingFrequency).toBe(30);

    // Unified pressKey mapping
    expect(resolveIOSKey("Enter")).toEqual({ kind: "text", text: "\n" });
    expect(resolveIOSKey("Tab")).toEqual({ kind: "text", text: "\t" });
    expect(resolveIOSKey("Backspace")).toEqual({ kind: "text", text: "\b" });
    expect(resolveIOSKey("Space")).toEqual({ kind: "text", text: " " });
    expect(resolveIOSKey("home")).toEqual({ kind: "button", button: "home" });
    expect(() => resolveIOSKey("F12")).toThrow(/Unsupported key/);

    expect(resolveAndroidKeyCode("Enter")).toBe(66);
    expect(resolveAndroidKeyCode("Tab")).toBe(61);
    expect(resolveAndroidKeyCode("Backspace")).toBe(67);
    expect(resolveAndroidKeyCode("Space")).toBe(62);
    expect(resolveAndroidKeyCode("home")).toBe(3);
    expect(resolveAndroidKeyCode("back")).toBe(4);
    expect(resolveAndroidKeyCode("66")).toBe(66);
    expect(() => resolveAndroidKeyCode("BogusKey")).toThrow(/Unsupported key/);

    // iOS pagesource: button takes label as text; text field does not
    const iosXml = `<AppiumAUT><XCUIElementTypeApplication name="App" x="0" y="0" width="390" height="844" visible="true">
      <XCUIElementTypeButton label="Continue" enabled="true" visible="true" x="20" y="100" width="350" height="48"/>
      <XCUIElementTypeTextField label="Email" enabled="true" visible="true" x="20" y="160" width="350" height="44"/>
    </XCUIElementTypeApplication></AppiumAUT>`;
    const root = parseIOSHierarchy(iosXml);
    expect(findElement(root, systemUI({ text: "Continue" }))?.elementType).toBe(
      "XCUIElementTypeButton",
    );
    expect(findElement(root, systemUI({ text: "Email" }))).toBeUndefined();
    expect(findElement(root, systemUI({ type: "textField", nth: 0 }))?.accessibilityLabel).toBe(
      "Email",
    );
  });

  test("0010: waitForElement skips timeout diagnostics hierarchy dump when diagnoseOnTimeout is false", async () => {
    let dumpCount = 0;
    const driver: RawDriverService = {
      dumpHierarchy: Effect.sync(() => {
        dumpCount += 1;
        return "<AppiumAUT><XCUIElementTypeApplication x='0' y='0' width='390' height='844' visible='true'/></AppiumAUT>";
      }),
      tapAtCoordinate: () => Effect.void,
      doubleTapAtCoordinate: () => Effect.void,
      longPressAtCoordinate: () => Effect.void,
      swipe: () => Effect.void,
      inputText: () => Effect.void,
      pressKey: () => Effect.void,
      hideKeyboard: Effect.void,
      takeScreenshot: Effect.succeed(new Uint8Array()),
      getDeviceInfo: Effect.succeed({
        platform: "ios",
        deviceId: "mock",
        name: "mock",
        isEmulator: true,
        screenWidth: 390,
        screenHeight: 844,
        driverType: "wda",
      }),
      launchApp: () => Effect.void,
      stopApp: () => Effect.void,
      killApp: () => Effect.void,
      clearAppState: () => Effect.void,
      openLink: () => Effect.void,
      back: Effect.void,
      evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
    };

    const res = await runEffectPromise(
      Effect.result(
        waitForElement(driver, systemUI({ text: "Missing" }), parseIOSHierarchy, {
          timeout: 0, // a single poll
          diagnoseOnTimeout: false,
        }),
      ),
    );
    expect(res._tag).toBe("Failure");
    // Only 1 dump for the poll attempt — 0 extra dumps for timeout diagnostics!
    expect(dumpCount).toBe(1);
  });

  test("Section 4: systemUI({ type: 'textField', nth }) matches Android EditText cross-platform", () => {
    const androidTree = {
      elementType: "hierarchy",
      bounds: { x: 0, y: 0, width: 1080, height: 1920 },
      children: [
        {
          elementType: "android.widget.EditText",
          bounds: { x: 20, y: 100, width: 1000, height: 100 },
          visible: true,
        },
        {
          elementType: "android.widget.EditText",
          bounds: { x: 20, y: 240, width: 1000, height: 100 },
          visible: true,
        },
      ],
    };

    const secondField = findElements(androidTree, systemUI({ type: "textField", nth: 1 }));
    expect(secondField).toHaveLength(1);
    expect(secondField[0]?.bounds.y).toBe(240);
  });

  test("Section 4: suite.afterAll runs when flows are filtered (e.g. --grep)", async () => {
    const events: string[] = [];
    const flows = suite("Auth", (s) => {
      s.beforeAll(async () => {
        events.push("beforeAll");
      });
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("login with email", async () => {
        events.push("login");
      });
      s.flow("signup new account", async () => {
        events.push("signup");
      });
      s.flow("reset password", async () => {
        events.push("reset");
      });
    });

    // Simulate --grep "login" selecting only 1 of the 3 flows
    const grepped = flows.filter((f) => f.name.includes("login"));
    expect(grepped).toHaveLength(1);

    const noopDriver: RawDriverService = {
      dumpHierarchy: Effect.succeed("{}"),
      tapAtCoordinate: () => Effect.void,
      doubleTapAtCoordinate: () => Effect.void,
      longPressAtCoordinate: () => Effect.void,
      swipe: () => Effect.void,
      inputText: () => Effect.void,
      pressKey: () => Effect.void,
      hideKeyboard: Effect.void,
      takeScreenshot: Effect.succeed(new Uint8Array()),
      getDeviceInfo: Effect.succeed({
        platform: "web",
        deviceId: "mock",
        name: "mock",
        isEmulator: true,
        screenWidth: 1280,
        screenHeight: 720,
        driverType: "playwright",
      }),
      launchApp: () => Effect.void,
      stopApp: () => Effect.void,
      killApp: () => Effect.void,
      clearAppState: () => Effect.void,
      openLink: () => Effect.void,
      back: Effect.void,
      evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
    };

    const result = await orchestrate(grepped, [
      {
        platform: "web",
        driver: noopDriver,
        engineConfig: {
          appId: "http://localhost:3000",
          platform: "web",
          autoLaunch: false,
          coordinatorConfig: {
            parse: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 } }),
            platform: "web",
          },
        },
      },
    ]);

    expect(result.passed).toBe(1);
    expect(events).toEqual(["beforeAll", "login", "afterAll"]);
  });
});
