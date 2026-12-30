import { ifDefined } from "../../core/compact.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { BatchRunResponse, BatchStepOp, BatchStepResult } from "../../channels/dom-channel.js";
import { DriverError, formatError } from "../../errors.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../../core/type-guards.js";
import type { Element } from "../../schemas/element.js";
import type { Selector } from "../../schemas/selector.js";
import { defineDriverAdapter, type DriverAdapter } from "../adapter-registry.js";
import type { RawDriverService } from "../raw-driver.js";
import { NativeBridgeClient } from "./client.js";
import { generateNativeBridgeToken, type NativeBridgeOptions } from "./protocol.js";

const execFileAsync = promisify(execFile);

export interface NativeBridgeDriverOptions extends NativeBridgeOptions {
  platform: "ios" | "android";
  appId?: string;
  androidSerial?: string | undefined;
}

function finiteNumber(raw: unknown): number | undefined {
  const value = asOptNumber(raw);
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

interface BridgeFrame {
  readonly element: Element;
  readonly rawChildren: readonly unknown[];
  readonly children: Element[];
  index: number;
}

function parseBridgeNodeShallow(raw: unknown): Element {
  if (!isRecord(raw)) {
    return {
      id: "bridge-root",
      bounds: { x: 0, y: 0, width: 390, height: 844 },
      visible: true,
      enabled: true,
      clickable: false,
      children: [],
    };
  }
  const b = isRecord(raw["bounds"]) ? raw["bounds"] : {};
  return {
    id: asOptString(raw["id"]) ?? asOptString(raw["testID"]),
    text: asOptString(raw["text"]),
    value: asOptString(raw["value"]),
    accessibilityLabel: asOptString(raw["accessibilityLabel"]) ?? asOptString(raw["label"]),
    elementType: asOptString(raw["elementType"]) ?? asOptString(raw["type"]),
    role: asOptString(raw["role"]),
    bounds: {
      x: finiteNumber(b["x"]) ?? 0,
      y: finiteNumber(b["y"]) ?? 0,
      width: Math.max(0, finiteNumber(b["width"]) ?? 0),
      height: Math.max(0, finiteNumber(b["height"]) ?? 0),
    },
    enabled: asOptBoolean(raw["enabled"]) ?? true,
    visible: asOptBoolean(raw["visible"]) ?? true,
    clickable: asOptBoolean(raw["clickable"]) ?? false,
  };
}

function bridgeFrame(raw: unknown): BridgeFrame {
  const rawChildrenValue = isRecord(raw) ? raw["children"] : undefined;
  return {
    element: parseBridgeNodeShallow(raw),
    rawChildren: Array.isArray(rawChildrenValue) ? rawChildrenValue : [],
    children: [],
    index: 0,
  };
}

function parseBridgeNode(raw: unknown): Element {
  const root = bridgeFrame(raw);
  const stack: BridgeFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index < frame.rawChildren.length) {
      const childNode = frame.rawChildren[frame.index];
      frame.index++;
      const child = bridgeFrame(childNode);
      if (child.rawChildren.length > 0) stack.push(child);
      else frame.children.push(child.element);
      continue;
    }
    const completed =
      frame.children.length > 0 ? { ...frame.element, children: frame.children } : frame.element;
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(completed);
    else return completed;
  }
  return root.element;
}

export function parseNativeBridgeTree(raw: string): Element {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && "root" in parsed) {
      return parseBridgeNode(parsed["root"]);
    }
    return parseBridgeNode(parsed);
  } catch {
    return parseBridgeNode(null);
  }
}

function extractTestId(selector: Selector): string | undefined {
  if (typeof selector === "string") return selector;
  if ("testID" in selector) return selector.testID;
  return undefined;
}

function bridgeEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `native-bridge ${label} failed: ${formatError(e)}` }),
  });
}

/**
 * Create a high-speed in-app native bridge driver (`engine: "native-bridge"`) for iOS
 * (SwiftUI/UIKit `SpanaNativeBridge.swift`) and Android (Compose/View `SpanaNativeBridge.kt`).
 *
 * Runs hierarchy walks, input, and compiled `batch` directly inside the app process over
 * loopback TCP (sub-millisecond per op vs 200–566 ms OS accessibility XML dumps).
 */
export function createNativeBridgeDriver(
  options: NativeBridgeDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? 48200;
    const token = options.token ?? generateNativeBridgeToken();
    const timeoutMs = options.timeoutMs ?? 10_000;
    const reuseRunningApp = options.reuseRunningApp !== false;
    let client: NativeBridgeClient | null = null;
    let forwardedPort: number | null = null;
    let hasRunFlow = false;
    let width = 390;
    let height = 844;

    const ensureClient = async (): Promise<NativeBridgeClient> => {
      if (client) return client;
      if (options.platform === "android" && forwardedPort === null) {
        const adbArgs = options.androidSerial ? ["-s", options.androidSerial] : [];
        await execFileAsync("adb", [...adbArgs, "forward", `tcp:${port}`, `tcp:${port}`], {
          timeout: 5_000,
        }).catch(() => {});
        forwardedPort = port;
      }
      const next = new NativeBridgeClient({
        host,
        port,
        token,
        connectTimeoutMs: timeoutMs,
        requestTimeoutMs: timeoutMs,
      });
      await next.connect();
      client = next;
      return next;
    };

    const cleanup = async () => {
      const c = client;
      client = null;
      c?.close();
      if (forwardedPort !== null) {
        const adbArgs = options.androidSerial ? ["-s", options.androidSerial] : [];
        await execFileAsync("adb", [...adbArgs, "forward", "--remove", `tcp:${forwardedPort}`], {
          timeout: 5_000,
        }).catch(() => {});
        forwardedPort = null;
      }
      hasRunFlow = false;
    };

    const service: RawDriverService = {
      beginFlow: () =>
        bridgeEffect("beginFlow", async () => {
          if (client && reuseRunningApp && hasRunFlow) {
            await client.request({ op: "reset" });
          }
          hasRunFlow = true;
        }),
      launchApp: () =>
        bridgeEffect("launchApp", async () => {
          await ensureClient();
        }),
      stopApp: () =>
        bridgeEffect("stopApp", async () => {
          if (!reuseRunningApp) await cleanup();
        }),
      killApp: () => bridgeEffect("killApp", cleanup),
      clearAppState: () =>
        bridgeEffect("clearAppState", async () => {
          const c = await ensureClient();
          await c.request({ op: "reset" });
        }),
      dumpHierarchy: bridgeEffect("tree", async () => {
        const c = await ensureClient();
        const res = await c.request<{ root?: unknown; screen?: { w?: number; h?: number } }>({
          op: "tree",
        });
        if (res.screen?.w) width = res.screen.w;
        if (res.screen?.h) height = res.screen.h;
        return JSON.stringify(res);
      }),
      findNativeElement: (selector) =>
        bridgeEffect("find", async () => {
          const c = await ensureClient();
          const testID = extractTestId(selector);
          const res = await c.request<{ element?: unknown }>({
            op: "find",
            ...(testID ? { testID } : { selector }),
          });
          return res.element ? parseBridgeNode(res.element) : null;
        }),
      tapAtCoordinate: (x, y) =>
        bridgeEffect("tap", async () => {
          const c = await ensureClient();
          await c.request({ op: "tap", x, y });
        }),
      doubleTapAtCoordinate: (x, y) =>
        bridgeEffect("doubleTap", async () => {
          const c = await ensureClient();
          await c.request({ op: "doubleTap", x, y });
        }),
      longPressAtCoordinate: (x, y, duration) =>
        bridgeEffect("longPress", async () => {
          const c = await ensureClient();
          await c.request({ op: "longPress", x, y, durationMs: duration });
        }),
      swipe: (startX, startY, endX, endY, duration) =>
        bridgeEffect("swipe", async () => {
          const c = await ensureClient();
          await c.request({ op: "swipe", startX, startY, endX, endY, durationMs: duration });
        }),
      inputText: (text) =>
        bridgeEffect("type", async () => {
          const c = await ensureClient();
          await c.request({ op: "type", text });
        }),
      pressKey: (key) =>
        bridgeEffect("key", async () => {
          const c = await ensureClient();
          await c.request({ op: "key", key });
        }),
      scrollToElement: (selector) =>
        bridgeEffect("scroll", async () => {
          const c = await ensureClient();
          const res = await c.request<{ found?: boolean }>({
            op: "scroll",
            testID: extractTestId(selector),
            selector,
          });
          return Boolean(res.found);
        }),
      hideKeyboard: Effect.void,
      back: bridgeEffect("back", async () => {
        const c = await ensureClient();
        await c.request({ op: "key", key: "back" });
      }),
      openLink: (url) =>
        bridgeEffect("openLink", async () => {
          const c = await ensureClient();
          await c.request({ op: "openLink", url });
        }),
      evaluate: () =>
        Effect.fail(
          new DriverError({
            message: "native-bridge drives native UI directly and does not expose JS evaluate().",
          }),
        ),
      takeScreenshot: bridgeEffect("shot", async () => {
        const c = await ensureClient();
        const res = await c.request<{ pngBase64?: string }>({ op: "shot" });
        return new Uint8Array(Buffer.from(res.pngBase64 ?? "", "base64"));
      }),
      runBatch: (ops: readonly BatchStepOp[], defaultTimeoutMs = 5_000) =>
        bridgeEffect("batch", async (): Promise<BatchRunResponse> => {
          const c = await ensureClient();
          const serialized = ops.map((op) => ({
            ...op,
            ...("selector" in op && op.selector ? { testID: extractTestId(op.selector) } : {}),
          }));
          const res = await c.request<{
            ok: boolean;
            failedIndex?: number;
            error?: string;
            steps?: BatchStepResult[];
          }>(
            { op: "batch", ops: serialized, defaultTimeoutMs },
            Math.max(timeoutMs, defaultTimeoutMs + 5_000),
          );
          return {
            ok: res.ok,
            ...ifDefined(res.failedIndex, (defined) => ({ failedIndex: defined })),
            ...ifDefined(res.error, (defined) => ({ error: defined })),
            steps: Array.isArray(res.steps) ? res.steps : [],
          };
        }),
      getDeviceInfo: Effect.sync(() => ({
        platform: options.platform,
        deviceId: `${options.platform}-native-bridge:${port}`,
        name: `Spana Native Bridge (${options.platform})`,
        isEmulator: true,
        screenWidth: width,
        screenHeight: height,
        driverType: "native-bridge" as const,
      })),
    };
    return service;
  }).pipe(Effect.withSpan("Spana.createNativeBridgeDriver"));
}

export function createNativeBridgeDriverAdapter(
  defaults: Partial<NativeBridgeDriverOptions> = {},
): DriverAdapter<Partial<NativeBridgeDriverOptions>> {
  return defineDriverAdapter<Partial<NativeBridgeDriverOptions>>({
    name: "native-bridge",
    platforms: ["ios", "android"],
    engines: ["native-bridge"],
    description:
      "In-app debug native bridge for iOS (SwiftUI/UIKit) and Android (Jetpack Compose/View)",
    async create(ctx) {
      const targetPlatform: "ios" | "android" = ctx.platform === "ios" ? "ios" : "android";
      const driver = await Effect.runPromise(
        createNativeBridgeDriver({
          platform: targetPlatform,
          ...defaults,
          ...ctx.options,
          appId: ctx.options?.appId ?? defaults.appId ?? ctx.appId,
        }),
      );
      return {
        driver,
        parseHierarchy: parseNativeBridgeTree,
        cleanup: async () => {
          await Effect.runPromise(driver.killApp(ctx.appId)).catch(() => {});
        },
        metadata: { engine: "native-bridge", platform: targetPlatform },
      };
    },
  });
}
