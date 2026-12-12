import { splitGraphemes } from "../../core/graphemes.js";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../../core/type-guards.js";
import { formatError } from "../../errors.js";

/**
 * HTTP client for WebDriverAgent (WDA) on iOS.
 *
 * WDA runs on the iOS device / simulator and is accessed via USB tunnel or
 * simulator localhost. All touch endpoints use WDA-specific routes under
 * `/wda/` rather than the generic W3C Actions API, matching the
 * maestro-runner WDA client implementation.
 *
 * Reference: /Users/anton/.superset/projects/maestro-runner/pkg/driver/wda/client.go
 */

function toWdaInlineElement(value: unknown): WdaInlineElement | undefined {
  if (!isRecord(value)) return undefined;
  const element = asOptString(value["ELEMENT"]);
  const w3cElement = asOptString(value["element-6066-11e4-a52e-4f735466cecf"]);
  const type = asOptString(value["type"]);
  const label = asOptString(value["label"]);
  const name = asOptString(value["name"]);
  const val = asOptString(value["value"]);
  const attrVal = asOptString(value["attribute/value"]);
  const enabled = asOptBoolean(value["enabled"]);
  const visible = asOptBoolean(value["visible"]);
  const rectRaw = isRecord(value["rect"]) ? value["rect"] : undefined;
  const rx = asOptNumber(rectRaw?.["x"]);
  const ry = asOptNumber(rectRaw?.["y"]);
  const rw = asOptNumber(rectRaw?.["width"]);
  const rh = asOptNumber(rectRaw?.["height"]);
  const rect =
    rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined
      ? { x: rx, y: ry, width: rw, height: rh }
      : undefined;
  return {
    ...(element !== undefined ? { ELEMENT: element } : {}),
    ...(w3cElement !== undefined ? { "element-6066-11e4-a52e-4f735466cecf": w3cElement } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(val !== undefined ? { value: val } : {}),
    ...(attrVal !== undefined ? { "attribute/value": attrVal } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(visible !== undefined ? { visible } : {}),
    ...(rect !== undefined ? { rect } : {}),
  };
}

export interface WdaInlineElement {
  ELEMENT?: string;
  "element-6066-11e4-a52e-4f735466cecf"?: string;
  type?: string;
  label?: string;
  name?: string;
  value?: string;
  "attribute/value"?: string;
  enabled?: boolean;
  visible?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
}

export interface WDAClientOptions {
  /**
   * Tap endpoint strategy:
   * - `"actions"` (default): W3C `POST /actions` (`XCSynthesizedEventRecord`), avoids `/wda/tap` overhead
   *   and automatically falls back to `/wda/tap` if an older WDA build does not support `/actions`.
   * - `"wda"`: legacy `POST /wda/tap`.
   */
  tapStrategy?: "actions" | "wda";
  /** Screenshot encoding: `"png"` (default, lossless) or `"jpeg"` (faster via WDA `screenshotQuality: 2`). */
  screenshotFormat?: "png" | "jpeg";
}

function isUnsupportedActionsError(error: unknown): boolean {
  const msg = String(error).toLowerCase();
  return (
    msg.includes("unknown command") ||
    msg.includes("unimplemented") ||
    msg.includes("not implemented") ||
    /→\s*(404|405|501)\b/.test(msg)
  );
}

export class WDAClient {
  private baseUrl: string;
  private sessionId: string | null = null;
  private inlineAttrsSessionId: string | null = null;
  private screenshotSettingsSessionId: string | null = null;
  private cachedWindowSize: { sessionId: string; size: { width: number; height: number } } | null =
    null;
  private tapStrategy: "actions" | "wda";
  private screenshotFormat: "png" | "jpeg";
  private actionsTapUnsupported = false;

  constructor(host: string, port: number, options?: WDAClientOptions) {
    this.baseUrl = `http://${host}:${port}`;
    this.tapStrategy = options?.tapStrategy ?? "actions";
    this.screenshotFormat = options?.screenshotFormat ?? "png";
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

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(text);
    } catch {
      throw new Error(`WDA: failed to parse response: ${text}`);
    }

    const value = isRecord(rawParsed) ? rawParsed["value"] : undefined;

    if (!res.ok) {
      const val = isRecord(value) ? value : undefined;
      const rawMsg = val?.["message"] ?? val?.["error"];
      const msg = typeof rawMsg === "string" ? rawMsg : text;
      throw new Error(`WDA ${method} ${path} → ${res.status}: ${msg}`);
    }

    // Surface WDA error values embedded in a 200 response ({"value":{"error":...}})
    if (isRecord(value) && "error" in value) {
      throw new Error(`WDA error: ${formatError(value["message"] ?? value["error"])}`);
    }

    return value;
  }

  private sessionPath(path: string): string {
    if (this.sessionId === null) {
      throw new Error("WDA: no active session");
    }
    return `/session/${this.sessionId}${path}`;
  }

  // ---------------------------------------------------------------------------
  // Session management
  // ---------------------------------------------------------------------------

  /**
   * Creates a new WDA session.
   *
   * @param bundleId - the app bundle ID to attach to (e.g. "com.example.app")
   * @param alertAction - optional auto-alert handling: "accept" | "dismiss"
   */
  async createSession(bundleId?: string, alertAction?: string): Promise<string> {
    const alwaysMatch: Record<string, unknown> = {
      shouldWaitForQuiescence: false,
      waitForIdleTimeout: 0,
      shouldUseTestManagerForVisibilityDetection: false,
    };
    if (bundleId) {
      alwaysMatch["bundleId"] = bundleId;
    }
    if (alertAction) {
      alwaysMatch["defaultAlertAction"] = alertAction;
    }

    const res = await fetch(`${this.baseUrl}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        capabilities: { alwaysMatch },
      }),
    });

    const text = await res.text();
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(text);
    } catch {
      throw new Error(`WDA: failed to parse session response: ${text}`);
    }
    const parsed = isRecord(rawParsed) ? rawParsed : {};
    const val = isRecord(parsed["value"]) ? parsed["value"] : undefined;

    if (!res.ok) {
      const errMsg = asOptString(val?.["message"]);
      throw new Error(`WDA: failed to create session: ${errMsg ?? text}`);
    }

    // Session ID may be at root or nested under value
    let sessionId = asOptString(parsed["sessionId"]) ?? asOptString(val?.["sessionId"]);

    if (!sessionId) {
      throw new Error("WDA: no sessionId in session response");
    }

    this.sessionId = sessionId;
    this.inlineAttrsSessionId = null;
    this.screenshotSettingsSessionId = null;
    this.cachedWindowSize = null;
    return sessionId;
  }

  async deleteSession(): Promise<void> {
    if (this.sessionId === null) return;
    const path = `/session/${this.sessionId}`;
    try {
      await fetch(`${this.baseUrl}${path}`, { method: "DELETE" });
    } finally {
      this.sessionId = null;
      this.inlineAttrsSessionId = null;
      this.screenshotSettingsSessionId = null;
      this.cachedWindowSize = null;
    }
  }

  hasSession(): boolean {
    return this.sessionId !== null;
  }

  sessionID(): string | null {
    return this.sessionId;
  }

  /** Reattach to an existing warm WDA session ID without paying `POST /session` latency. */
  attachSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.inlineAttrsSessionId = null;
    this.screenshotSettingsSessionId = null;
    this.cachedWindowSize = null;
  }

  /** Probe whether the currently attached session still responds cleanly. */
  async isSessionAlive(): Promise<boolean> {
    if (!this.sessionId) return false;
    try {
      await this.getWindowSize(true);
      return true;
    } catch {
      this.sessionId = null;
      this.cachedWindowSize = null;
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  async updateSettings(settings: Record<string, unknown>): Promise<void> {
    await this.request("POST", this.sessionPath("/appium/settings"), {
      settings,
    });
  }

  async disableQuiescence(): Promise<void> {
    await this.updateSettings({
      shouldWaitForQuiescence: false,
      waitForIdleTimeout: 0,
    });
  }

  /**
   * Configure all performance-relevant WDA session settings in a single HTTP round trip
   * (disabling quiescence & animation cool-off waits, capping snapshot timeout, setting
   * `snapshotMaxDepth`, enabling inline `/elements` attributes, and optional JPEG screenshots).
   */
  async configureSessionSettings(options?: {
    snapshotMaxDepth?: number;
    screenshotFormat?: "png" | "jpeg";
  }): Promise<void> {
    if (!this.sessionId) return;
    const settings: Record<string, unknown> = {
      shouldWaitForQuiescence: false,
      waitForIdleTimeout: 0,
      animationCoolOffTimeout: 0,
      boundElementsByIndex: true,
      customSnapshotTimeout: 5,
      shouldUseCompactResponses: false,
      elementResponseAttributes: "type,label,rect,enabled,attribute/value",
    };
    if (options?.snapshotMaxDepth !== undefined) {
      settings["snapshotMaxDepth"] = options.snapshotMaxDepth;
    }
    const fmt = options?.screenshotFormat ?? this.screenshotFormat;
    if (fmt === "jpeg") {
      settings["screenshotQuality"] = 2;
    }
    await this.updateSettings(settings);
    this.inlineAttrsSessionId = this.sessionId;
    if (fmt === "jpeg") {
      this.screenshotSettingsSessionId = this.sessionId;
    }
  }

  /**
   * Sets the maximum depth for UI hierarchy snapshots.
   * Higher values (e.g. 100) are required for deeply nested React Native apps.
   */
  async setSnapshotMaxDepth(depth: number): Promise<void> {
    await this.updateSettings({ snapshotMaxDepth: depth });
  }

  /**
   * Configure WDA once per session to return element attributes inline inside
   * `/elements` responses (`shouldUseCompactResponses: false`), avoiding 5
   * follow-up attribute round trips per match.
   */
  async ensureInlineElementAttributes(): Promise<void> {
    if (!this.sessionId || this.inlineAttrsSessionId === this.sessionId) return;
    await this.updateSettings({
      shouldUseCompactResponses: false,
      elementResponseAttributes: "type,label,rect,enabled,attribute/value",
    });
    this.inlineAttrsSessionId = this.sessionId;
  }

  /**
   * Find elements matching an NSPredicate string in a single WDA round trip
   * with inline attributes (`type`, `label`, `rect`, `enabled`, `attribute/value`).
   */
  async findElementsByPredicate(predicate: string): Promise<WdaInlineElement[]> {
    await this.ensureInlineElementAttributes();
    const result = await this.request("POST", this.sessionPath("/elements"), {
      using: "predicate string",
      value: predicate,
    });
    if (!Array.isArray(result)) return [];
    const out: WdaInlineElement[] = [];
    for (const item of result) {
      const el = toWdaInlineElement(item);
      if (el) out.push(el);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Screen queries
  // ---------------------------------------------------------------------------

  /** Returns the UI hierarchy as XML. */
  async getSource(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/source"));
    return typeof value === "string" ? value : "";
  }

  /**
   * Configure WDA screenshot encoding once per session when JPEG mode is requested.
   * WDA `screenshotQuality`: 0 = lossless PNG (default), 2 = fast medium-quality JPEG.
   */
  async ensureScreenshotSettings(): Promise<void> {
    if (this.screenshotFormat !== "jpeg") return;
    if (!this.sessionId || this.screenshotSettingsSessionId === this.sessionId) return;
    await this.updateSettings({ screenshotQuality: 2 });
    this.screenshotSettingsSessionId = this.sessionId;
  }

  /**
   * Captures the screen and returns PNG (default) or JPEG bytes.
   *
   * The Go client calls GET /session/{id}/screenshot (session-prefixed) and
   * decodes the base64 value. We follow the same pattern.
   */
  async getScreenshot(): Promise<Uint8Array> {
    await this.ensureScreenshotSettings();
    const value = await this.request("GET", this.sessionPath("/screenshot"));
    const base64 = typeof value === "string" ? value : "";
    return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  }

  /** Returns the screen dimensions in logical points (cached per session until orientation/session changes). */
  async getWindowSize(forceRefresh = false): Promise<{ width: number; height: number }> {
    if (
      !forceRefresh &&
      this.sessionId !== null &&
      this.cachedWindowSize !== null &&
      this.cachedWindowSize.sessionId === this.sessionId
    ) {
      return this.cachedWindowSize.size;
    }
    const raw = await this.request("GET", this.sessionPath("/window/size"));
    const size = {
      width: isRecord(raw) ? (asOptNumber(raw["width"]) ?? 0) : 0,
      height: isRecord(raw) ? (asOptNumber(raw["height"]) ?? 0) : 0,
    };
    if (this.sessionId !== null) {
      this.cachedWindowSize = { sessionId: this.sessionId, size };
    }
    return size;
  }

  async setOrientation(orientation: "PORTRAIT" | "LANDSCAPE"): Promise<void> {
    this.cachedWindowSize = null;
    await this.request("POST", this.sessionPath("/orientation"), { orientation });
  }

  // ---------------------------------------------------------------------------
  // Touch actions — W3C Actions & WDA endpoints
  // ---------------------------------------------------------------------------

  async tap(x: number, y: number): Promise<void> {
    if (this.tapStrategy === "actions" && !this.actionsTapUnsupported) {
      const rx = Math.round(x);
      const ry = Math.round(y);
      try {
        await this.request("POST", this.sessionPath("/actions"), {
          actions: [
            {
              type: "pointer",
              id: "finger1",
              parameters: { pointerType: "touch" },
              actions: [
                { type: "pointerMove", duration: 0, x: rx, y: ry },
                { type: "pointerDown", button: 0 },
                { type: "pointerUp", button: 0 },
              ],
            },
          ],
        });
        return;
      } catch (err) {
        if (!isUnsupportedActionsError(err)) {
          throw err;
        }
        this.actionsTapUnsupported = true;
      }
    }
    await this.request("POST", this.sessionPath("/wda/tap"), { x, y });
  }

  async doubleTap(x: number, y: number): Promise<void> {
    // Two SEPARATE W3C Action requests. Each uses XCSynthesizedEventRecord
    // (lower-level than /wda/tap's [XCUICoordinate tap]) and includes a
    // quiescence wait after completion. Splitting into two requests ensures
    // iOS treats them as independent gestures — a single request with both
    // taps gets interpreted as a scroll/pan by the ScrollView.
    const rx = Math.round(x);
    const ry = Math.round(y);
    const singleTap = [
      {
        type: "pointer" as const,
        id: "finger1",
        parameters: { pointerType: "touch" },
        actions: [
          { type: "pointerMove", duration: 0, x: rx, y: ry },
          { type: "pointerDown", button: 0 },
          { type: "pointerUp", button: 0 },
        ],
      },
    ];
    // Two taps within iOS's ~300 ms double-tap window (50 ms avoids the old 200 ms fixed stall).
    await this.request("POST", this.sessionPath("/actions"), { actions: singleTap });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await this.request("POST", this.sessionPath("/actions"), { actions: singleTap });
  }

  /**
   * Long-presses at coordinates.
   *
   * @param durationSec - hold duration in **seconds** (WDA convention)
   */
  async longPress(x: number, y: number, durationSec: number): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/touchAndHold"), {
      x,
      y,
      duration: durationSec,
    });
  }

  /**
   * Swipes from one point to another.
   *
   * @param durationSec - gesture duration in **seconds** (WDA convention)
   */
  async swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationSec: number,
  ): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/dragfromtoforduration"), {
      fromX,
      fromY,
      toX,
      toY,
      duration: durationSec,
    });
  }

  /**
   * Pinch gesture (zoom out) — two fingers move toward center.
   *
   * @param cx - center X coordinate
   * @param cy - center Y coordinate
   * @param scale - 0..1 representing how far fingers start from center (as fraction of 200px)
   * @param durationSec - gesture duration in seconds (WDA convention)
   */
  async pinch(cx: number, cy: number, scale: number, durationSec: number): Promise<void> {
    const dist = 200 * scale;
    const durationMs = durationSec * 1000;
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx - dist), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: durationMs,
              x: Math.round(cx - 10),
              y: Math.round(cy),
            },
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
            {
              type: "pointerMove",
              duration: durationMs,
              x: Math.round(cx + 10),
              y: Math.round(cy),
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
   * @param durationSec - gesture duration in seconds (WDA convention)
   */
  async zoom(cx: number, cy: number, scale: number, durationSec: number): Promise<void> {
    const dist = 200 * scale;
    const durationMs = durationSec * 1000;
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", duration: 0, x: Math.round(cx - 10), y: Math.round(cy) },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: durationMs,
              x: Math.round(cx - dist),
              y: Math.round(cy),
            },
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
            {
              type: "pointerMove",
              duration: durationMs,
              x: Math.round(cx + dist),
              y: Math.round(cy),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  /**
   * Arbitrary multi-touch gesture using W3C Actions.
   */
  async multiTouch(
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
   * Return the WDA element ID of the currently focused element (`GET /element/active`),
   * or `null` if no element is focused or WDA reports no such element.
   */
  async getActiveElement(): Promise<string | null> {
    try {
      const value = await this.request("GET", this.sessionPath("/element/active"));
      if (!isRecord(value)) return null;
      const id =
        asOptString(value["element-6066-11e4-a52e-4f735466cecf"]) ?? asOptString(value["ELEMENT"]);
      return id || null;
    } catch {
      return null;
    }
  }

  /** Clear the contents of a WDA element (`POST /element/{id}/clear`). */
  async clearElement(elementId: string): Promise<void> {
    await this.request("POST", this.sessionPath(`/element/${elementId}/clear`), {});
  }

  /**
   * Types text. WDA expects the value as an array of individual characters.
   *
   * @param frequency - typing speed in keys/sec (0 = WDA default ~60/s)
   */
  async sendKeys(text: string, frequency = 25): Promise<void> {
    const body: Record<string, unknown> = {
      value: splitGraphemes(text),
    };
    if (frequency > 0) {
      body["frequency"] = frequency;
    }
    await this.request("POST", this.sessionPath("/wda/keys"), body);
  }

  /**
   * Presses a hardware button by name.
   *
   * @param button - "home" | "volumeUp" | "volumeDown"
   */
  async pressButton(button: string): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/pressButton"), {
      name: button,
    });
  }

  async pressHome(): Promise<void> {
    await this.pressButton("home");
  }

  // ---------------------------------------------------------------------------
  // App lifecycle
  // ---------------------------------------------------------------------------

  async launchApp(bundleId: string, args?: string[]): Promise<void> {
    const body: Record<string, unknown> = { bundleId };
    if (args && args.length > 0) {
      body["arguments"] = args;
    }
    await this.request("POST", this.sessionPath("/wda/apps/launch"), body);
  }

  async terminateApp(bundleId: string): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/apps/terminate"), {
      bundleId,
    });
  }

  async activateApp(bundleId: string): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/apps/activate"), {
      bundleId,
    });
  }

  async deactivateApp(durationSec = -1): Promise<void> {
    await this.request("POST", this.sessionPath("/wda/deactivateApp"), {
      duration: durationSec,
    });
  }

  /**
   * Query WDA app state (`0` unknown, `1` not running, `2` background suspended,
   * `3` background, `4` foreground).
   */
  async queryAppState(bundleId: string): Promise<number> {
    const value = await this.request("POST", this.sessionPath("/wda/apps/state"), {
      bundleId,
    });
    return typeof value === "number" ? value : 0;
  }

  // ---------------------------------------------------------------------------
  // Deep link / URL
  // ---------------------------------------------------------------------------

  /** Opens a URL or deep link. Works for both simulator and real device. */
  async openUrl(url: string): Promise<void> {
    await this.request("POST", this.sessionPath("/url"), { url });
  }

  // ---------------------------------------------------------------------------
  // Alerts
  // ---------------------------------------------------------------------------

  async getAlertText(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/alert/text"));
    return typeof value === "string" ? value : "";
  }

  async acceptAlert(): Promise<void> {
    await this.request("POST", this.sessionPath("/alert/accept"), undefined);
  }

  async dismissAlert(): Promise<void> {
    await this.request("POST", this.sessionPath("/alert/dismiss"), undefined);
  }

  // ---------------------------------------------------------------------------
  // Device status
  // ---------------------------------------------------------------------------

  async getStatus(): Promise<Record<string, unknown>> {
    const value = await this.request("GET", "/status");
    return isRecord(value) ? value : {};
  }
}
