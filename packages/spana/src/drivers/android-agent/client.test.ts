import { runEffectPromise } from "../../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { existsSync, statSync } from "node:fs";
import { AndroidAgentClient } from "./client.js";
import {
  buildAndroidAgentQuery,
  createAndroidAgentDriver,
  parseAndroidAgentHierarchy,
} from "./driver.js";
import { findAndroidAgentJar } from "./installer.js";
import { systemUI } from "../../schemas/selector.js";
import { validateConfig } from "../../schemas/config.js";
import { isRecord } from "../../core/type-guards.js";
import { rejectionOf } from "../../testing/rejection-of.js";

type AgentMockResponse =
  | { readonly id: number; readonly error: string }
  | { readonly id: number; readonly result: boolean | string | object };

function handleAgentMethod(id: number, method: string): AgentMockResponse {
  switch (method) {
    case "ping":
      return { id, result: { ok: true, agent: "spana-android-agent" } };
    case "windowSize":
      return { id, result: { width: 1080, height: 2400 } };
    case "dumpHierarchy":
      return {
        id,
        result: {
          elementType: "android.widget.FrameLayout",
          bounds: { x: 0, y: 0, width: 1080, height: 2400 },
          children: [
            {
              id: "com.acme:id/email",
              elementType: "android.widget.EditText",
              bounds: { x: 40, y: 200, width: 1000, height: 120 },
              visible: true,
              enabled: true,
              clickable: true,
            },
          ],
        },
      };
    case "findElements":
      return {
        id,
        result: [
          {
            elementType: "android.widget.EditText",
            bounds: { x: 40, y: 200, width: 1000, height: 120 },
            visible: true,
            enabled: true,
            clickable: true,
          },
          {
            elementType: "android.widget.EditText",
            bounds: { x: 40, y: 360, width: 1000, height: 120 },
            visible: true,
            enabled: true,
            clickable: true,
          },
        ],
      };
    case "screenshot":
      return { id, result: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") };
    case "acceptSystemAlert":
      return { id, result: true };
    case "dismissSystemAlert":
      return { id, result: false };
    case "boom":
      return { id, error: "simulated agent failure" };
    default:
      return { id, result: true };
  }
}

describe("Spana lean Android agent", () => {
  let server: Server;
  let port: number;
  const receivedCalls: Array<{ method: string; params: object }> = [];

  beforeAll(async () => {
    server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf-8");
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const parsed: unknown = JSON.parse(line);
            if (
              !isRecord(parsed) ||
              typeof parsed["id"] !== "number" ||
              typeof parsed["method"] !== "string"
            ) {
              throw new Error(`Invalid request: ${line}`);
            }
            const req = {
              id: parsed["id"],
              method: parsed["method"],
              params: isRecord(parsed["params"]) ? parsed["params"] : {},
            };
            receivedCalls.push({ method: req.method, params: req.params });

            const resp = handleAgentMethod(req.id, req.method);
            socket.write(`${JSON.stringify(resp)}\n`);
          }
          nl = buf.indexOf("\n");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    port = addr.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("compiled spana-android-agent.jar DEX is present and compact", () => {
    const jar = findAndroidAgentJar();
    expect(jar).not.toBeNull();
    if (!jar) throw new Error("expected android agent jar");
    expect(existsSync(jar)).toBe(true);
    // Lean DEX jar should stay tiny (well under 100 KB)
    expect(statSync(jar).size).toBeGreaterThan(1024);
    expect(statSync(jar).size).toBeLessThan(100 * 1024);
  });

  test("config schema accepts apps.android.engine auto | agent | uiautomator2", () => {
    expect(validateConfig({ apps: { android: { engine: "auto" } } }).apps?.android?.engine).toBe(
      "auto",
    );
    expect(
      validateConfig({
        apps: {
          android: {
            engine: "agent",
            syncInput: true,
            screenshotFormat: "jpeg",
            screenshotQuality: 75,
          },
        },
      }).apps?.android,
    ).toEqual({
      engine: "agent",
      syncInput: true,
      screenshotFormat: "jpeg",
      screenshotQuality: 75,
    });
    expect(
      validateConfig({ apps: { android: { engine: "uiautomator2" } } }).apps?.android?.engine,
    ).toBe("uiautomator2");
  });

  test("AndroidAgentClient speaks persistent NDJSON over TCP and surfaces agent errors", async () => {
    receivedCalls.length = 0;
    const client = new AndroidAgentClient("127.0.0.1", port);
    try {
      expect(await client.ping()).toBe(true);
      expect(await client.getWindowSize()).toEqual({ width: 1080, height: 2400 });
      await client.tap(100, 200);
      await client.replaceFocusedText("hello@spana.dev");
      await client.pressKeyCode(66);
      const png = await client.getScreenshot();
      expect(Array.from(png)).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(await client.acceptSystemAlert()).toBe(true);
      expect(await client.dismissSystemAlert()).toBe(false);
      const errMsg = await rejectionOf(client.call("boom"));
      expect(errMsg).toMatch(/simulated agent failure/);

      expect(receivedCalls.map((c) => c.method)).toContain("replaceFocusedText");
      expect(receivedCalls.find((c) => c.method === "tap")?.params).toEqual({
        x: 100,
        y: 200,
        sync: false,
      });
      expect(receivedCalls.find((c) => c.method === "screenshot")?.params).toEqual({
        format: "png",
        quality: 80,
      });
    } finally {
      client.close();
    }
  });

  test("createAndroidAgentDriver supports 1-RTT findNativeElement, JSON hierarchy, and unified pressKey", async () => {
    receivedCalls.length = 0;
    const driver = await runEffectPromise(
      createAndroidAgentDriver("127.0.0.1", port, "emulator-5554", "com.acme.app", {
        enableWebViewCdp: false,
        screenshotFormat: "jpeg",
      }),
    );
    await runEffectPromise(driver.takeScreenshot);
    if (!driver.takeVisualScreenshot) throw new Error("Missing lossless capture");
    await runEffectPromise(driver.takeVisualScreenshot);
    expect(
      receivedCalls
        .filter((c) => c.method === "screenshot")
        .map((c) => (isRecord(c.params) ? c.params["format"] : undefined)),
    ).toEqual(["jpeg", "png"]);

    const info = await runEffectPromise(driver.getDeviceInfo);
    expect(info.driverType).toBe("android-agent");
    expect(info.screenWidth).toBe(1080);
    expect(info.screenHeight).toBe(2400);

    // 1-RTT on-device query with nth
    expect(buildAndroidAgentQuery(systemUI({ type: "textField", nth: 1 }))).toEqual({
      classNames: ["android.widget.EditText", "android.widget.AutoCompleteTextView"],
    });
    if (!driver.findNativeElement) throw new Error("expected driver.findNativeElement");
    const matched = await runEffectPromise(
      driver.findNativeElement(systemUI({ type: "textField", nth: 1 })),
    );
    expect(matched?.bounds.y).toBe(360);

    // Direct JSON hierarchy parsing (no XML)
    const raw = await runEffectPromise(driver.dumpHierarchy);
    const root = parseAndroidAgentHierarchy(raw);
    const firstChild: unknown = root.children?.[0];
    expect(isRecord(firstChild) ? firstChild["id"] : undefined).toBe("com.acme:id/email");

    // Unified pressKey + atomic replaceFocusedText
    if (!driver.replaceFocusedText) throw new Error("expected driver.replaceFocusedText");
    await runEffectPromise(driver.replaceFocusedText("test@example.com"));
    await runEffectPromise(driver.pressKey("Enter"));
    expect(receivedCalls.find((c) => c.method === "pressKeyCode")?.params).toEqual({ keyCode: 66 });

    await runEffectPromise(driver.killApp(""));
  });
});

describe("parseAndroidAgentHierarchy adversarial input", () => {
  test("parses pathologically deep hierarchies without recursive schema decoding", () => {
    const depth = 20_000;
    let node = '{"bounds":{"x":0,"y":0,"width":1,"height":1},"id":"leaf"}';
    for (let i = 0; i < depth; i++) {
      node = `{"bounds":{"x":0,"y":0,"width":1,"height":1},"children":[${node}]}`;
    }

    const root = parseAndroidAgentHierarchy(node);
    let element = root;
    let seen = 0;
    while (element.children?.[0]) {
      element = element.children[0];
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element.id).toBe("leaf");
  });

  test("preserves explicit empty children and rejects malformed nested nodes", () => {
    expect(
      parseAndroidAgentHierarchy('{"bounds":{"x":0,"y":0,"width":1,"height":1},"children":[]}')
        .children,
    ).toEqual([]);
    expect(() =>
      parseAndroidAgentHierarchy(
        '{"bounds":{"x":0,"y":0,"width":1,"height":1},"children":[{"bounds":{"x":"bad","y":0,"width":1,"height":1}}]}',
      ),
    ).toThrow("invalid JSON hierarchy");
  });
});
