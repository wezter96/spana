import { splitGraphemes } from "../../core/graphemes.js";
import { asOptString, isRecord } from "../../core/type-guards.js";
import { formatError } from "../../errors.js";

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

  // ---------------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------------

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = {
      method,
      headers: { "Content-Type": "application/json" },
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const res = await fetch(url, init);
    const text = await res.text();

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(text);
    } catch {
      throw new Error(`UiAutomator2: failed to parse response: ${text}`);
    }
    const parsed = isRecord(parsedRaw) ? parsedRaw : {};
    const value = parsed["value"];

    if (!res.ok) {
      const val = isRecord(value) ? value : undefined;
      const rawMsg = val?.["message"] ?? val?.["error"];
      const msg = typeof rawMsg === "string" ? rawMsg : text;
      throw new Error(`UiAutomator2 ${method} ${path} → ${res.status}: ${msg}`);
    }

    // Surface WDA-style error values embedded in a 200 response
    if (isRecord(value) && "error" in value) {
      throw new Error(`UiAutomator2 error: ${formatError(value["message"] ?? value["error"])}`);
    }

    return value;
  }

  private sessionPath(path: string): string {
    if (this.sessionId === null) {
      throw new Error("UiAutomator2: no active session");
    }
    return `/session/${this.sessionId}${path}`;
  }

  // ---------------------------------------------------------------------------
  // Session management
  // ---------------------------------------------------------------------------

  async createSession(appPackage?: string): Promise<string> {
    const capabilities: Record<string, unknown> = {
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
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(text);
    } catch {
      throw new Error(`UiAutomator2: failed to parse session response: ${text}`);
    }
    const parsed = isRecord(parsedRaw) ? parsedRaw : {};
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
    return sessionId;
  }

  async deleteSession(): Promise<void> {
    if (this.sessionId === null) return;
    const path = `/session/${this.sessionId}`;
    this.sessionId = null;
    await fetch(`${this.baseUrl}${path}`, { method: "DELETE" });
  }

  // ---------------------------------------------------------------------------
  // Screen queries
  // ---------------------------------------------------------------------------

  async getSource(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/source"));
    return typeof value === "string" ? value : "";
  }

  async getScreenshot(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/screenshot"));
    return typeof value === "string" ? value : "";
  }

  async getWindowSize(): Promise<{ width: number; height: number }> {
    const parseSize = (v: unknown): { width: number; height: number } | null =>
      isRecord(v) && typeof v["width"] === "number" && typeof v["height"] === "number"
        ? { width: v["width"], height: v["height"] }
        : null;
    try {
      const parsed = parseSize(await this.request("GET", this.sessionPath("/window/current/size")));
      if (parsed) return parsed;
    } catch {
      // Fall through to legacy endpoint
    }
    try {
      const parsed = parseSize(await this.request("GET", this.sessionPath("/window/size")));
      if (parsed) return parsed;
    } catch {
      // Default screen size if neither endpoint is available
    }
    return { width: 1080, height: 1920 };
  }

  async setOrientation(orientation: "PORTRAIT" | "LANDSCAPE"): Promise<void> {
    await this.request("POST", this.sessionPath("/orientation"), { orientation });
  }

  // ---------------------------------------------------------------------------
  // Gestures — Appium gesture extensions
  // These match the endpoints used by maestro-runner's uiautomator2 client.
  // ---------------------------------------------------------------------------

  async performTap(x: number, y: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/click"), {
      offset: { x, y },
    });
  }

  async performDoubleTap(x: number, y: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/double_click"), {
      offset: { x, y },
    });
  }

  async performLongPress(x: number, y: number, duration: number): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/gestures/long_click"), {
      offset: { x, y },
      duration, // milliseconds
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
            { type: "pointerMove", duration: 0, x: startX, y: startY },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: endX, y: endY },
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
    const dist = 200 * scale;
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx - dist), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: Math.round(cx - 10), y: Math.round(cy) },
            { type: "pointerUp", button: 0 },
          ],
        },
        {
          type: "pointer",
          id: "finger2",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx + dist), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: Math.round(cx + 10), y: Math.round(cy) },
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
    const dist = 200 * scale;
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx - 10), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: Math.round(cx - dist), y: Math.round(cy) },
            { type: "pointerUp", button: 0 },
          ],
        },
        {
          type: "pointer",
          id: "finger2",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx + 10), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            { type: "pointerMove", duration, x: Math.round(cx + dist), y: Math.round(cy) },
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
      actions: seq.actions.map((a) => {
        switch (a.type) {
          case "move":
            return {
              type: "pointerMove" as const,
              duration: a.duration ?? 0,
              x: Math.round(a.x),
              y: Math.round(a.y),
            };
          case "down":
            return { type: "pointerDown" as const, button: 0 };
          case "up":
            return { type: "pointerUp" as const, button: 0 };
          case "pause":
          default:
            return { type: "pause" as const, duration: "duration" in a ? a.duration : 0 };
        }
      }),
    }));
    await this.request("POST", this.sessionPath("/actions"), { actions });
  }

  // ---------------------------------------------------------------------------
  // Text / keyboard
  // ---------------------------------------------------------------------------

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
      const segments = splitGraphemes(text);
      let simpleBatch = "";

      for (const segment of segments) {
        if (/[\u{10000}-\u{10FFFF}]|\u200D/u.test(segment)) {
          if (simpleBatch) {
            await this.sendKeysViaActions(simpleBatch);
            simpleBatch = "";
          }
          // Skip complex emoji — UiAutomator2 cannot synthesize them
        } else {
          simpleBatch += segment;
        }
      }

      if (simpleBatch) {
        await this.sendKeysViaActions(simpleBatch);
      }
      return;
    }

    await this.sendKeysViaActions(text);
  }

  private async sendKeysViaActions(text: string): Promise<void> {
    // W3C Actions key sequence — triggers TextWatcher events on Android
    const keyActions: Array<{ type: string; value?: string }> = [];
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

  // ---------------------------------------------------------------------------
  // App lifecycle
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // WebView / hybrid context switching
  // ---------------------------------------------------------------------------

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

  async executeScript(script: string, args: unknown[] = []): Promise<unknown> {
    return this.request("POST", this.sessionPath("/execute/sync"), { script, args });
  }
}
