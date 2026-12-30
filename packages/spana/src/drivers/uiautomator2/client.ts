import { Option, Schema } from "effect";
import { splitGraphemes } from "../../core/graphemes.js";
import { asOptString, isRecord } from "../../core/type-guards.js";
import { formatError } from "../../errors.js";

const UiAutomatorJsonSchema = Schema.fromJsonString(Schema.Json);

interface UiAutomatorSessionCapabilities {
  platformName: "Android";
  "appium:appPackage"?: string;
}

interface WindowSize {
  width: number;
  height: number;
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWindowSize(v: Schema.Json | undefined): WindowSize | null {
  return isJsonObject(v) && typeof v["width"] === "number" && typeof v["height"] === "number"
    ? { width: v["width"], height: v["height"] }
    : null;
}

interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UiElementDetails {
  rect: ElementRect;
  text?: string;
  clickable?: boolean;
}

const W3C_ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

function parseElementId(item: Schema.Json): string[] {
  if (!isJsonObject(item)) return [];
  const id = asOptString(item[W3C_ELEMENT_KEY]) ?? asOptString(item["ELEMENT"]);
  return id ? [id] : [];
}

function parseElementRect(v: Schema.Json): ElementRect | null {
  if (!isJsonObject(v)) return null;
  const { x, y, width, height } = v;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number"
  ) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function parseClickable(v: Schema.Json): { clickable?: boolean } {
  if (v === true || v === "true") return { clickable: true };
  return v === false || v === "false" ? { clickable: false } : {};
}

function parseUiAutomatorPayload(text: string, errorLabel: string): Schema.JsonObject {
  const decoded = Schema.decodeOption(UiAutomatorJsonSchema)(text);
  if (Option.isNone(decoded)) {
    throw new Error(`UiAutomator2: failed to parse ${errorLabel}: ${text}`);
  }
  return isJsonObject(decoded.value) ? decoded.value : {};
}

function extractUiAutomatorErrorMessage(value: Schema.Json | undefined, fallback: string): string {
  if (!isJsonObject(value)) return fallback;
  const rawMsg = value["message"] ?? value["error"];
  return typeof rawMsg === "string" ? rawMsg : fallback;
}

function collectSimpleTextBatches(text: string): string[] {
  const batches: string[] = [];
  let simpleBatch = "";
  for (const segment of splitGraphemes(text)) {
    if (/[\u{10000}-\u{10FFFF}]|\u200D/u.test(segment)) {
      if (simpleBatch) {
        batches.push(simpleBatch);
        simpleBatch = "";
      }
      // Skip complex emoji — UiAutomator2 cannot synthesize them
    } else {
      simpleBatch += segment;
    }
  }
  if (simpleBatch) batches.push(simpleBatch);
  return batches;
}

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("UiAutomator2 gesture coordinates and durations must be finite");
  }
  return value;
}

/**
 * HTTP client for the Appium UiAutomator2 server.
 *
 * The UiAutomator2 server runs on the Android device and is accessed via
 * adb port forwarding (e.g. `adb forward tcp:4723 tcp:4723`).
 *
 * Gesture endpoints use the Appium gesture extensions rather than the W3C
 * Actions API wherever possible, matching the maestro-runner implementation.
 * Coordinate-based swipe (from/to) uses W3C Actions since the Appium swipe
 * extension only accepts direction + percent.
 */

export class UiAutomator2Client {
  private baseUrl: string;
  private sessionId: string | null = null;

  constructor(host: string, port: number) {
    this.baseUrl = `http://${host}:${port}`;
  }

  // HTTP helpers

  private async requestRaw(
    method: string,
    path: string,
    serializedBody?: string,
  ): Promise<Schema.Json> {
    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = {
      method,
      headers: { "Content-Type": "application/json" },
    };
    if (serializedBody !== undefined) {
      init.body = serializedBody;
    }

    const res = await fetch(url, init);
    const text = await res.text();
    const parsed = parseUiAutomatorPayload(text, "response");
    const value: Schema.Json = parsed["value"] ?? null;

    if (!res.ok) {
      const msg = extractUiAutomatorErrorMessage(parsed["value"], text);
      throw new Error(`UiAutomator2 ${method} ${path} → ${res.status}: ${msg}`);
    }

    // Surface WDA-style error values embedded in a 200 response
    if (isJsonObject(value) && "error" in value) {
      throw new Error(`UiAutomator2 error: ${formatError(value["message"] ?? value["error"])}`);
    }

    return value;
  }

  private request(method: string, path: string, body?: Schema.Json): Promise<Schema.Json> {
    return this.requestRaw(method, path, body !== undefined ? JSON.stringify(body) : undefined);
  }

  private sessionPath(path: string): string {
    if (this.sessionId === null) {
      throw new Error("UiAutomator2: no active session");
    }
    return `/session/${this.sessionId}${path}`;
  }

  // Session management

  async createSession(appPackage?: string): Promise<string> {
    const capabilities: UiAutomatorSessionCapabilities = {
      platformName: "Android",
    };
    if (appPackage) {
      capabilities["appium:appPackage"] = appPackage;
    }

    const body = { capabilities };

    // The session response may have sessionId at the top level or inside value
    const res = await fetch(`${this.baseUrl}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const text = await res.text();
    const parsed = parseUiAutomatorPayload(text, "session response");
    const valRecord = isRecord(parsed["value"]) ? parsed["value"] : undefined;

    if (!res.ok) {
      throw new Error(
        `UiAutomator2: failed to create session: ${typeof valRecord?.["message"] === "string" ? valRecord["message"] : text}`,
      );
    }

    const sessionId = asOptString(parsed["sessionId"]) ?? asOptString(valRecord?.["sessionId"]);

    if (!sessionId) {
      throw new Error("UiAutomator2: no sessionId in session response");
    }

    this.sessionId = sessionId;
    // Zero out UiAutomator2's internal idle/acknowledgment waits (defaults: 10s waitForIdleTimeout,
    // 3s actionAcknowledgmentTimeout) which stall on live Compose animations and shaders. Spana's
    // coordinator handles smart polling and waiting directly.
    await this.updateSettings({
      waitForIdleTimeout: 0,
      waitForSelectorTimeout: 0,
      actionAcknowledgmentTimeout: 0,
      scrollAcknowledgmentTimeout: 0,
    }).catch(() => {});
    return sessionId;
  }

  /** Update Appium UiAutomator2 server settings for the active session. */
  async updateSettings(settings: Record<string, number | boolean | string>): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/settings"), { settings });
  }

  async deleteSession(): Promise<void> {
    if (this.sessionId === null) return;
    const path = `/session/${this.sessionId}`;
    this.sessionId = null;
    await fetch(`${this.baseUrl}${path}`, { method: "DELETE" });
  }

  // Screen queries

  async getSource(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/source"));
    return typeof value === "string" ? value : "";
  }

  /**
   * On-device lookup (`POST /elements`) that skips a 500+ ms `/source` dump. The raw
   * `io.appium.uiautomator2.server` expects `{ strategy, selector }`.
   */
  async findElements(strategy: string, selector: string): Promise<string[]> {
    const raw = await this.request("POST", this.sessionPath("/elements"), { strategy, selector });
    return Array.isArray(raw) ? raw.flatMap(parseElementId) : [];
  }

  /** Rect, text and clickable for one element (3 parallel calls), or `null` without a rect. */
  async getElementDetails(elementId: string): Promise<UiElementDetails | null> {
    const base = `/element/${encodeURIComponent(elementId)}`;
    const get = (path: string) =>
      this.request("GET", this.sessionPath(`${base}${path}`)).catch(() => null);
    const [rectRaw, textRaw, clickableRaw] = await Promise.all([
      get("/rect"),
      get("/text"),
      get("/attribute/clickable"),
    ]);
    const rect = parseElementRect(rectRaw);
    if (!rect) return null;
    return {
      rect,
      ...(typeof textRaw === "string" && textRaw.length > 0 ? { text: textRaw } : {}),
      ...parseClickable(clickableRaw),
    };
  }

  async getScreenshot(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/screenshot"));
    return typeof value === "string" ? value : "";
  }

  async getWindowSize(): Promise<WindowSize> {
    try {
      const parsed = parseWindowSize(
        await this.request("GET", this.sessionPath("/window/current/size")),
      );
      if (parsed) return parsed;
    } catch {
      // Fall through to legacy endpoint
    }
    try {
      const parsed = parseWindowSize(await this.request("GET", this.sessionPath("/window/size")));
      if (parsed) return parsed;
    } catch {
      // Default screen size if neither endpoint is available
    }
    return { width: 1080, height: 1920 };
  }

  async setOrientation(orientation: "PORTRAIT" | "LANDSCAPE"): Promise<void> {
    await this.request("POST", this.sessionPath("/orientation"), { orientation });
  }

  // Gestures — Appium gesture extensions
  // These match the endpoints used by maestro-runner's uiautomator2 client.

  async performTap(x: number, y: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/click"), {
      offset: { x: finiteGestureValue(x), y: finiteGestureValue(y) },
    });
  }

  async performDoubleTap(x: number, y: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/double_click"), {
      offset: { x: finiteGestureValue(x), y: finiteGestureValue(y) },
    });
  }

  async performLongPress(x: number, y: number, duration: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/long_click"), {
      offset: { x: finiteGestureValue(x), y: finiteGestureValue(y) },
      duration: finiteGestureValue(duration), // milliseconds
    });
  }

  /**
   * Coordinate-based swipe from (startX, startY) to (endX, endY).
   *
   * The Appium swipe extension only accepts direction + percent; for arbitrary
   * from/to coordinates we use the W3C Actions API instead.
   *
   * @param duration - gesture duration in milliseconds
   */
  async performSwipe(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration: number,
  ): Promise<void> {
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: finiteGestureValue(startX),
              y: finiteGestureValue(startY),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: finiteGestureValue(duration),
              x: finiteGestureValue(endX),
              y: finiteGestureValue(endY),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  /**
   * Pinch gesture (zoom out) — two fingers move toward center.
   *
   * @param cx - center X coordinate
   * @param cy - center Y coordinate
   * @param scale - 0..1 representing how far fingers start from center (as fraction of 200px)
   * @param duration - gesture duration in milliseconds
   */
  async performPinch(cx: number, cy: number, scale: number, duration: number): Promise<void> {
    const dist = 200 * finiteGestureValue(scale);
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: Math.round(finiteGestureValue(cx - dist)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: finiteGestureValue(duration),
              x: Math.round(finiteGestureValue(cx - 10)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
        {
          type: "pointer",
          id: "finger2",
          parameters: { pointerType: "touch" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: Math.round(finiteGestureValue(cx + dist)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: finiteGestureValue(duration),
              x: Math.round(finiteGestureValue(cx + 10)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  /**
   * Zoom gesture (zoom in) — two fingers move away from center.
   *
   * @param cx - center X coordinate
   * @param cy - center Y coordinate
   * @param scale - 0..1 representing how far fingers end from center (as fraction of 200px)
   * @param duration - gesture duration in milliseconds
   */
  async performZoom(cx: number, cy: number, scale: number, duration: number): Promise<void> {
    const dist = 200 * finiteGestureValue(scale);
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: Math.round(finiteGestureValue(cx - 10)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: finiteGestureValue(duration),
              x: Math.round(finiteGestureValue(cx - dist)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
        {
          type: "pointer",
          id: "finger2",
          parameters: { pointerType: "touch" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: Math.round(finiteGestureValue(cx + 10)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: finiteGestureValue(duration),
              x: Math.round(finiteGestureValue(cx + dist)),
              y: Math.round(finiteGestureValue(cy)),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  /**
   * Arbitrary multi-touch gesture using W3C Actions.
   * Each sequence represents one finger with a series of actions.
   */
  async performMultiTouch(
    sequences: Array<{
      id: number;
      actions: Array<
        | { type: "move"; x: number; y: number; duration?: number }
        | { type: "down" }
        | { type: "up" }
        | { type: "pause"; duration: number }
      >;
    }>,
  ): Promise<void> {
    const actions = sequences.map((seq) => ({
      type: "pointer" as const,
      id: `finger${seq.id}`,
      parameters: { pointerType: "touch" as const },
      actions: seq.actions.map((a): Schema.JsonObject => {
        switch (a.type) {
          case "move":
            return {
              type: "pointerMove" as const,
              duration: finiteGestureValue(a.duration ?? 0),
              x: Math.round(finiteGestureValue(a.x)),
              y: Math.round(finiteGestureValue(a.y)),
            };
          case "down":
            return { type: "pointerDown" as const, button: 0 };
          case "up":
            return { type: "pointerUp" as const, button: 0 };
          case "pause":
          default:
            return {
              type: "pause" as const,
              duration: finiteGestureValue("duration" in a ? a.duration : 0),
            };
        }
      }),
    }));
    await this.request("POST", this.sessionPath("/actions"), { actions });
  }

  // Text / keyboard

  /**
   * Replace the focused element's text in a single UiAutomator2 call
   * (`POST /keys` with `replace: true`, triggering `ACTION_SET_TEXT`).
   * Much faster than typing one W3C key action per character.
   */
  async setFocusedText(text: string): Promise<void> {
    await this.request("POST", this.sessionPath("/keys"), {
      text,
      value: [text],
      replace: true,
    });
  }

  async sendKeys(text: string): Promise<void> {
    // Check if text contains characters that UiAutomator2 can't synthesize via W3C Actions
    // (e.g., ZWJ emoji sequences, non-BMP characters)
    const hasComplexChars = /[\u{10000}-\u{10FFFF}]|\u200D/u.test(text);

    if (hasComplexChars) {
      // W3C Actions can't synthesize emoji/ZWJ sequences on Android.
      // Use sendKeysViaActions for the simple chars and skip unsupported chars,
      // accepting that complex emoji may not be typed on Android emulators.
      // This is a known UiAutomator2 limitation.
      let chain = Promise.resolve();
      for (const batch of collectSimpleTextBatches(text)) {
        chain = chain.then(() => this.sendKeysViaActions(batch));
      }
      await chain;
      return;
    }

    await this.sendKeysViaActions(text);
  }

  private async sendKeysViaActions(text: string): Promise<void> {
    // W3C Actions key sequence — triggers TextWatcher events on Android
    const keyActions: Array<{ type: "keyDown" | "keyUp"; value: string }> = [];
    for (const segment of splitGraphemes(text)) {
      keyActions.push({ type: "keyDown", value: segment });
      keyActions.push({ type: "keyUp", value: segment });
    }
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "key",
          id: "keyboard",
          actions: keyActions,
        },
      ],
    });
  }

  async pressKeyCode(keyCode: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/device/press_keycode"), {
      keycode: keyCode,
    });
  }

  async hideKeyboard(): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/device/hide_keyboard"), undefined);
  }

  // App lifecycle

  async activateApp(appPackage: string): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/device/activate_app"), {
      appId: appPackage,
    });
  }

  async terminateApp(appPackage: string): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/device/terminate_app"), {
      appId: appPackage,
    });
  }

  // WebView / hybrid context switching

  async getContexts(): Promise<string[]> {
    const value = await this.request("GET", this.sessionPath("/contexts"));
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  }

  async getCurrentContext(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/context"));
    return typeof value === "string" ? value : "";
  }

  async setContext(contextId: string): Promise<void> {
    await this.request("POST", this.sessionPath("/context"), { name: contextId });
  }

  async executeScript(script: string, args: unknown[] = []): Promise<Schema.Json> {
    return this.requestRaw(
      "POST",
      this.sessionPath("/execute/sync"),
      JSON.stringify({ script, args }),
    );
  }
}
