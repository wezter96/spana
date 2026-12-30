import { decodeScreenshot } from "../../core/screenshot-format.js";
import { Option, Schema } from "effect";
import { ifDefined, whenObj } from "../../core/compact.js";
import { splitGraphemes } from "../../core/graphemes.js";
import { asOptBoolean, asOptNumber, asOptString } from "../../core/type-guards.js";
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

const WdaJsonFromString = Schema.fromJsonString(Schema.Json);

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWdaJson(text: string, label: string): Schema.Json {
  const decoded = Schema.decodeOption(WdaJsonFromString)(text);
  if (Option.isNone(decoded)) {
    throw new Error(`WDA: failed to parse ${label}: ${text}`);
  }
  return decoded.value;
}

function extractWdaHttpErrorMessage(value: Schema.Json | undefined, fallbackText: string): string {
  if (!isJsonObject(value)) return fallbackText;
  const rawMsg = value["message"] ?? value["error"];
  return typeof rawMsg === "string" ? rawMsg : fallbackText;
}

function validateWdaResponse(
  res: Response,
  method: string,
  path: string,
  text: string,
  value: Schema.Json | undefined,
): void {
  if (!res.ok) {
    const msg = extractWdaHttpErrorMessage(value, text);
    throw new Error(`WDA ${method} ${path} → ${res.status}: ${msg}`);
  }

  // Surface WDA error values embedded in a 200 response ({"value":{"error":...}})
  if (isJsonObject(value) && "error" in value) {
    throw new Error(`WDA error: ${formatError(value["message"] ?? value["error"])}`);
  }
}

function toWdaInlineElement(value: Schema.Json): WdaInlineElement | undefined {
  if (!isJsonObject(value)) return undefined;
  const element = asOptString(value["ELEMENT"]);
  const w3cElement = asOptString(value["element-6066-11e4-a52e-4f735466cecf"]);
  const type = asOptString(value["type"]);
  const label = asOptString(value["label"]);
  const name = asOptString(value["name"]);
  const val = asOptString(value["value"]);
  const attrVal = asOptString(value["attribute/value"]);
  const enabled = asOptBoolean(value["enabled"]);
  const visible = asOptBoolean(value["visible"]);
  const rectRaw = isJsonObject(value["rect"]) ? value["rect"] : undefined;
  const rx = asOptNumber(rectRaw?.["x"]);
  const ry = asOptNumber(rectRaw?.["y"]);
  const rw = asOptNumber(rectRaw?.["width"]);
  const rh = asOptNumber(rectRaw?.["height"]);
  const rect =
    rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined
      ? { x: rx, y: ry, width: rw, height: rh }
      : undefined;
  return {
    ...ifDefined(element, (v) => ({ ELEMENT: v })),
    ...ifDefined(w3cElement, (v) => ({ "element-6066-11e4-a52e-4f735466cecf": v })),
    ...ifDefined(type, (v) => ({ type: v })),
    ...ifDefined(label, (v) => ({ label: v })),
    ...ifDefined(name, (v) => ({ name: v })),
    ...ifDefined(val, (v) => ({ value: v })),
    ...ifDefined(attrVal, (v) => ({ "attribute/value": v })),
    ...ifDefined(enabled, (v) => ({ enabled: v })),
    ...ifDefined(visible, (v) => ({ visible: v })),
    ...ifDefined(rect, (v) => ({ rect: v })),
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

type WdaSettingValue = string | number | boolean;

export interface WdaSettings {
  [key: string]: WdaSettingValue | undefined;
}

type WdaJsonValue = string | number | boolean | null | readonly WdaJsonValue[] | WdaStatus;

export interface WdaStatus {
  [key: string]: WdaJsonValue;
}

type WdaRequestValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly WdaRequestValue[]
  | { readonly [key: string]: WdaRequestValue };

type WdaRequestBody = { readonly [key: string]: WdaRequestValue | WdaSettings };

function toWdaJsonValue(value: Schema.Json): WdaJsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toWdaJsonValue(item));
  }
  if (isJsonObject(value)) {
    return toWdaStatus(value);
  }
  return null;
}

function toWdaStatus(value: Schema.Json | undefined): WdaStatus {
  const out: WdaStatus = {};
  if (!isJsonObject(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    out[k] = toWdaJsonValue(v);
  }
  return out;
}

interface WdaAlwaysMatchCapabilities {
  shouldWaitForQuiescence: boolean;
  waitForIdleTimeout: number;
  shouldUseTestManagerForVisibilityDetection: boolean;
  bundleId?: string;
  defaultAlertAction?: string;
}

export interface WDAClientOptions {
  /** Deadline for a single HTTP exchange, including the response body. */
  requestTimeoutMs?: number;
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

function isUnsupportedActionsError(errorMessage: string): boolean {
  const msg = errorMessage.toLowerCase();
  return (
    msg.includes("unknown command") ||
    msg.includes("unimplemented") ||
    msg.includes("not implemented") ||
    /→\s*(404|405|501)\b/.test(msg)
  );
}

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("WDA gesture coordinates and durations must be finite");
  }
  return value;
}

export class WDAClient {
  private baseUrl: string;
  private readonly requestTimeoutMs: number;
  private sessionId: string | null = null;
  private inlineAttrsSessionId: string | null = null;
  private appliedScreenshotFormat: "jpeg" | "png" | null = null;
  private screenshotQueue: Promise<void> = Promise.resolve();
  private cachedWindowSize: { sessionId: string; size: { width: number; height: number } } | null =
    null;
  private tapStrategy: "actions" | "wda";
  private screenshotFormat: "png" | "jpeg";
  private actionsTapUnsupported = false;

  constructor(host: string, port: number, options?: WDAClientOptions) {
    this.baseUrl = `http://${host}:${port}`;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 60_000;
    this.tapStrategy = options?.tapStrategy ?? "actions";
    this.screenshotFormat = options?.screenshotFormat ?? "png";
  }

  // HTTP helpers

  private async request(
    method: string,
    path: string,
    body?: WdaRequestBody,
  ): Promise<Schema.Json | undefined> {
    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = {
      method,
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const res = await fetch(url, init);
    const text = await res.text();
    const rawParsed = parseWdaJson(text, "response");
    const value = isJsonObject(rawParsed) ? rawParsed["value"] : undefined;

    validateWdaResponse(res, method, path, text, value);
    return value;
  }

  private sessionPath(path: string): string {
    if (this.sessionId === null) {
      throw new Error("WDA: no active session");
    }
    return `/session/${this.sessionId}${path}`;
  }

  // Session management

  /**
   * Creates a new WDA session.
   *
   * @param bundleId - the app bundle ID to attach to (e.g. "com.example.app")
   * @param alertAction - optional auto-alert handling: "accept" | "dismiss"
   */
  async createSession(bundleId?: string, alertAction?: string): Promise<string> {
    const alwaysMatch: WdaAlwaysMatchCapabilities = {
      shouldWaitForQuiescence: false,
      waitForIdleTimeout: 0,
      shouldUseTestManagerForVisibilityDetection: false,
    };
    if (bundleId) {
      alwaysMatch.bundleId = bundleId;
    }
    if (alertAction) {
      alwaysMatch.defaultAlertAction = alertAction;
    }

    const res = await fetch(`${this.baseUrl}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
      body: JSON.stringify({
        capabilities: { alwaysMatch },
      }),
    });

    const text = await res.text();
    const rawParsed = parseWdaJson(text, "session response");
    const parsed = isJsonObject(rawParsed) ? rawParsed : {};
    const val = isJsonObject(parsed["value"]) ? parsed["value"] : undefined;

    if (!res.ok || val?.["error"]) {
      const errMsg = asOptString(val?.["message"]);
      throw new Error(`WDA: failed to create session: ${errMsg ?? text}`);
    }

    // Session ID may be at root or nested under value
    const sessionId = asOptString(parsed["sessionId"]) ?? asOptString(val?.["sessionId"]);

    if (!sessionId) {
      throw new Error("WDA: no sessionId in session response");
    }

    this.sessionId = sessionId;
    this.inlineAttrsSessionId = null;
    this.appliedScreenshotFormat = null;
    this.cachedWindowSize = null;
    return sessionId;
  }

  async deleteSession(): Promise<void> {
    if (this.sessionId === null) return;
    const path = `/session/${this.sessionId}`;
    try {
      await fetch(`${this.baseUrl}${path}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(Math.min(this.requestTimeoutMs, 5000)),
      });
    } finally {
      this.sessionId = null;
      this.inlineAttrsSessionId = null;
      this.appliedScreenshotFormat = null;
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
    this.appliedScreenshotFormat = null;
    this.cachedWindowSize = null;
  }

  /** Probe whether the currently attached session still responds cleanly. */
  async isSessionAlive(): Promise<boolean> {
    if (!this.sessionId) return false;
    try {
      await this.getWindowSize(true);
      return true;
    } catch {
      // Clean up only the session we attached, even if the probe timed out.
      await this.deleteSession().catch(() => {});
      return false;
    }
  }

  // Settings

  async updateSettings(settings: WdaSettings): Promise<void> {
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
    const settings: WdaSettings = {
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
      this.appliedScreenshotFormat = "jpeg";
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

  // Screen queries

  /** Returns the UI hierarchy as XML. */
  async getSource(): Promise<string> {
    const value = await this.request("GET", this.sessionPath("/source"));
    return typeof value === "string" ? value : "";
  }

  async ensureScreenshotSettings(lossless = false): Promise<void> {
    const format = lossless ? "png" : this.screenshotFormat;
    if (!this.sessionId || this.appliedScreenshotFormat === format) return;
    if (!lossless && format === "png" && this.appliedScreenshotFormat === null) return;
    const session = this.sessionId;
    await this.updateSettings({ screenshotQuality: format === "jpeg" ? 2 : 0 });
    if (this.sessionId === session) this.appliedScreenshotFormat = format;
  }

  getScreenshot(lossless = false): Promise<Uint8Array> {
    // Quality is session-wide. Keep the settings change and GET together even
    // when an assertion and a diagnostic capture start at the same time.
    const capture = this.screenshotQueue.then(async () => {
      await this.ensureScreenshotSettings(lossless);
      const value = await this.request("GET", this.sessionPath("/screenshot"));
      return decodeScreenshot(typeof value === "string" ? value : "");
    });
    this.screenshotQueue = capture.then(
      () => undefined,
      () => undefined,
    );
    return capture;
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
      width: isJsonObject(raw) ? (asOptNumber(raw["width"]) ?? 0) : 0,
      height: isJsonObject(raw) ? (asOptNumber(raw["height"]) ?? 0) : 0,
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

  // Touch actions — W3C Actions & WDA endpoints

  async tap(x: number, y: number): Promise<void> {
    finiteGestureValue(x);
    finiteGestureValue(y);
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
        if (!isUnsupportedActionsError(formatError(err))) {
          throw err;
        }
        this.actionsTapUnsupported = true;
      }
    }
    await this.request("POST", this.sessionPath("/wda/tap"), { x, y });
  }

  async doubleTap(x: number, y: number): Promise<void> {
    const rx = Math.round(finiteGestureValue(x));
    const ry = Math.round(finiteGestureValue(y));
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
      x: finiteGestureValue(x),
      y: finiteGestureValue(y),
      duration: finiteGestureValue(durationSec),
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
      fromX: finiteGestureValue(fromX),
      fromY: finiteGestureValue(fromY),
      toX: finiteGestureValue(toX),
      toY: finiteGestureValue(toY),
      duration: finiteGestureValue(durationSec),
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
    const dist = 200 * finiteGestureValue(scale);
    const durationMs = finiteGestureValue(durationSec * 1000);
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
              duration: durationMs,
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
              duration: durationMs,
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
   * @param durationSec - gesture duration in seconds (WDA convention)
   */
  async zoom(cx: number, cy: number, scale: number, durationSec: number): Promise<void> {
    const dist = 200 * finiteGestureValue(scale);
    const durationMs = finiteGestureValue(durationSec * 1000);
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
              duration: durationMs,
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
              duration: durationMs,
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
   * Return the WDA element ID of the currently focused element (`GET /element/active`),
   * or `null` if no element is focused or WDA reports no such element.
   */
  async getActiveElement(): Promise<string | null> {
    let value: Schema.Json | undefined;
    try {
      value = await this.request("GET", this.sessionPath("/element/active"));
    } catch {
      value = undefined;
    }
    if (!isJsonObject(value)) return null;
    const id =
      asOptString(value["element-6066-11e4-a52e-4f735466cecf"]) ?? asOptString(value["ELEMENT"]);
    return id || null;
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
    const body = {
      value: splitGraphemes(text),
      ...whenObj(frequency > 0, { frequency }),
    };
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

  // App lifecycle

  async launchApp(bundleId: string, args?: string[]): Promise<void> {
    const body = {
      bundleId,
      ...whenObj(Boolean(args && args.length > 0), { arguments: args }),
    };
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

  // Deep link / URL

  /** Opens a URL or deep link. Works for both simulator and real device. */
  async openUrl(url: string): Promise<void> {
    await this.request("POST", this.sessionPath("/url"), { url });
  }

  // Alerts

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

  // Device status

  async getStatus(): Promise<WdaStatus> {
    const value = await this.request("GET", "/status");
    return toWdaStatus(value);
  }
}
