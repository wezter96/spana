import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  encodeWebInspectorPacket,
  parseWebInspectorXmlFrame,
} from "../channels/apple-webinspector.js";
import type { MinimalWebSocketEvent } from "../channels/cdp-client.js";
import { WebKitInspectorChannel } from "../channels/webkit-inspector.js";
import { isRecord } from "../core/type-guards.js";
import { canFastResetLaunch, settleSystemAlertAction } from "./wda/driver.js";
import { driverName } from "../report/html.js";
import { rejectionOf } from "../testing/rejection-of.js";

describe("v0.34.1 native iOS & Android regression fixes", () => {
  test("v0.34-01: SpanaAgent.java prepares main looper before UiAutomation connects", () => {
    const src = readFileSync(
      resolve(import.meta.dir, "../../android-agent/src/com/spana/agent/SpanaAgent.java"),
      "utf-8",
    );
    expect(src).toContain("Looper.prepareMainLooper()");
  });

  test("v0.34-02: canFastResetLaunch returns false after killApp/stopApp even when webinspector socket stays connected", () => {
    expect(
      canFastResetLaunch({
        hasLaunchedOnce: true,
        appStopped: false,
        domConnected: true,
      }),
    ).toBe(true);

    // After killApp()/stopApp(), appStopped is true -> MUST do a real native launch
    expect(
      canFastResetLaunch({
        hasLaunchedOnce: true,
        appStopped: true,
        domConnected: true,
      }),
    ).toBe(false);

    expect(
      canFastResetLaunch({
        hasLaunchedOnce: false,
        appStopped: false,
        domConnected: true,
      }),
    ).toBe(false);

    expect(
      canFastResetLaunch({
        hasLaunchedOnce: true,
        appStopped: false,
        domConnected: true,
        opts: { deepLink: "myapp://home" },
      }),
    ).toBe(false);
  });

  test("v0.34-03: _rpc_applicationUpdated: is parsed like _rpc_applicationConnected:", () => {
    const packet = encodeWebInspectorPacket("_rpc_applicationUpdated:", {
      WIRApplicationIdentifierKey: "PID:9876",
      WIRApplicationBundleIdentifierKey: "com.acme.hybrid",
    });
    const xml = packet.subarray(4).toString("utf-8");
    const parsed = parseWebInspectorXmlFrame(xml);
    expect(parsed.selector).toBe("_rpc_applicationUpdated:");
    expect(parsed.connectedApps).toEqual([{ appId: "PID:9876", bundleId: "com.acme.hybrid" }]);
  });

  test("v0.34-04: WebKitInspectorChannel.evaluate retries raw string program on SyntaxError, never retries function SyntaxError", async () => {
    const expressions: string[] = [];
    const channel = new WebKitInspectorChannel({
      webSocketUrl: "ws://fake",
      createWebSocket: () => {
        const listeners = new Map<string, Array<(ev: MinimalWebSocketEvent) => void>>();
        return {
          readyState: 1,
          addEventListener(type: string, fn: (ev: MinimalWebSocketEvent) => void) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
          },
          send(raw: string) {
            const parsed: unknown = JSON.parse(raw);
            if (!isRecord(parsed) || typeof parsed["id"] !== "number") {
              throw new Error(`Invalid WebKit RPC message: ${raw}`);
            }
            const params = isRecord(parsed["params"]) ? parsed["params"] : undefined;
            const expr = typeof params?.["expression"] === "string" ? params["expression"] : "";
            expressions.push(expr);
            const result = expr.includes("globalThis.__spanaPendingPromises")
              ? // Wrapped expression: simulate SyntaxError for statement program
                {
                  wasThrown: true,
                  result: { description: "SyntaxError: Unexpected token ';'" },
                }
              : // Direct retry: return completion value
                { result: { type: "number", value: 3 } };
            const msgId = parsed["id"];
            queueMicrotask(() => {
              for (const fn of listeners.get("message") ?? []) {
                fn({ data: JSON.stringify({ id: msgId, result }) });
              }
            });
          },
          close() {},
        };
      },
    });

    await channel.connect();

    // String program with statements -> retried as-is and returns completion value
    expressions.length = 0;
    const val = await channel.evaluate<number>("const a = 1; a + 2;");
    expect(val).toBe(3);
    expect(expressions).toHaveLength(2);
    expect(expressions[1]).toBe("const a = 1; a + 2;");

    // Function script throwing SyntaxError -> NOT retried
    expressions.length = 0;
    const errMsg = await rejectionOf(channel.evaluate(() => 1));
    expect(errMsg).toMatch(/SyntaxError/);
    expect(expressions).toHaveLength(1);

    await channel.disconnect();
  });

  test("v0.34-05: settleSystemAlertAction retries while alert animates in, returns false if no alert, throws if alert never clears", async () => {
    // 1. No alert present -> returns false immediately
    const noAlert = await settleSystemAlertAction({
      label: "accept",
      action: async () => {
        throw new Error("WDA POST /alert/accept → 404: no such alert");
      },
      getAlertText: async () => "unused",
      sleepFn: async () => {},
    });
    expect(noAlert).toBe(false);

    // 2. First accept lands during animation (alert stays); second accept clears it -> returns true
    let acceptCalls = 0;
    let alertPresent = true;
    const retried = await settleSystemAlertAction({
      label: "accept",
      action: async () => {
        acceptCalls += 1;
        if (acceptCalls >= 2) alertPresent = false;
      },
      getAlertText: async () => {
        if (!alertPresent) throw new Error("WDA GET /alert/text → 404: no such alert");
        return "Allow notifications?";
      },
      settleTimeoutMs: 1,
      pollIntervalMs: 1,
      sleepFn: async () => {},
    });
    expect(retried).toBe(true);
    expect(acceptCalls).toBe(2);

    // 3. Alert never clears after 3 attempts -> throws error instead of returning true
    let stuckCalls = 0;
    const stuckErr = await rejectionOf(
      settleSystemAlertAction({
        label: "accept",
        action: async () => {
          stuckCalls += 1;
        },
        getAlertText: async () => "Allow notifications?",
        maxAttempts: 3,
        settleTimeoutMs: 1,
        pollIntervalMs: 1,
        sleepFn: async () => {},
      }),
    );
    expect(stuckCalls).toBe(3);
    expect(stuckErr).toMatch(/remained on screen after 3 accept attempts/);
  });

  test("Section 2: HTML report driverName reflects actual Android engine used", () => {
    expect(driverName("android", "android-agent")).toBe("Spana Android Agent");
    expect(driverName("android", "uiautomator2")).toBe("UiAutomator2");
    expect(driverName("android")).toBe("UiAutomator2");
    expect(driverName("ios", "wda")).toBe("WebDriverAgent");
  });
});
