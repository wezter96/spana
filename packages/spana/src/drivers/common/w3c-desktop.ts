import { splitGraphemes } from "../../core/graphemes.js";
import { isRecord } from "../../core/type-guards.js";
import { decodeScreenshot } from "../../core/screenshot-format.js";

export type DesktopFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface W3CDesktopClientOptions {
  baseUrl: string;
  capabilities: Record<string, unknown>;
  fetchFn?: DesktopFetchFn | undefined;
}

const DEFAULT_FETCH: DesktopFetchFn = (url, init) => fetch(url, init);

function roundedFinite(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("W3C action coordinates and durations must be finite");
  }
  return Math.round(value);
}

export function extractSessionId(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const direct = payload["sessionId"];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const value = payload["value"];
  if (isRecord(value) && typeof value["sessionId"] === "string" && value["sessionId"].length > 0) {
    return value["sessionId"];
  }
  return undefined;
}

export function extractValue(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  return "value" in payload ? payload["value"] : payload;
}

export function extractErrorMessage(payload: unknown, fallback: string): string {
  const value = extractValue(payload);
  if (isRecord(value) && typeof value["message"] === "string") {
    return value["message"];
  }
  if (isRecord(value) && typeof value["error"] === "string") {
    return value["error"];
  }
  return fallback;
}

/**
 * Minimal W3C WebDriver HTTP client shared by desktop fallback engines
 * (Appium Mac2 and WinAppDriver).
 */
export class W3CDesktopClient {
  private readonly baseUrl: string;
  private readonly capabilities: Record<string, unknown>;
  private readonly fetchFn: DesktopFetchFn;
  private sessionId: string | undefined;
  private sessionPromise: Promise<string> | undefined;
  private sessionEpoch: object = {};

  constructor(options: W3CDesktopClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.capabilities = options.capabilities;
    this.fetchFn = options.fetchFn ?? DEFAULT_FETCH;
  }

  private async request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchFn(url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      parsed = { value: text };
    }
    if (!res.ok) {
      throw new Error(
        `W3C ${method} ${path} failed (${res.status}): ${extractErrorMessage(parsed, text)}`,
      );
    }
    const value = extractValue(parsed);
    if (isRecord(value) && typeof value["error"] === "string") {
      throw new Error(`W3C error: ${extractErrorMessage(parsed, value["error"])}`);
    }
    return parsed;
  }

  private async createSession(): Promise<string> {
    const payload = await this.request("POST", "/session", {
      capabilities: { alwaysMatch: this.capabilities },
    });
    const sid = extractSessionId(payload);
    if (!sid) {
      throw new Error("W3C session creation returned no sessionId");
    }
    return sid;
  }

  async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const epoch = this.sessionEpoch;
    this.sessionPromise ??= this.createSession();
    const pending = this.sessionPromise;
    let sid: string;
    try {
      sid = await pending;
    } catch (error) {
      if (this.sessionPromise === pending) this.sessionPromise = undefined;
      throw error;
    }
    if (epoch !== this.sessionEpoch) {
      await this.request("DELETE", `/session/${encodeURIComponent(sid)}`).catch(() => undefined);
      throw new Error("W3C session creation was invalidated");
    }
    this.sessionId = sid;
    this.sessionPromise = undefined;
    return sid;
  }

  private async sessionRequest(
    method: string,
    subpath: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const sid = await this.ensureSession();
    return this.request(method, `/session/${encodeURIComponent(sid)}${subpath}`, body);
  }

  async getSource(): Promise<string> {
    const payload = await this.sessionRequest("GET", "/source");
    const value = extractValue(payload);
    return typeof value === "string" ? value : JSON.stringify(value);
  }

  async takeScreenshot(): Promise<Uint8Array> {
    const payload = await this.sessionRequest("GET", "/screenshot");
    const value = extractValue(payload);
    if (typeof value !== "string" || value.length === 0) {
      throw new Error("W3C screenshot returned empty payload");
    }
    return decodeScreenshot(value);
  }

  async tap(x: number, y: number): Promise<void> {
    await this.sessionRequest("POST", "/actions", {
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", duration: 0, x: roundedFinite(x), y: roundedFinite(y) },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 10 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async doubleTap(x: number, y: number): Promise<void> {
    await this.tap(x, y);
    await this.tap(x, y);
  }

  async longPress(x: number, y: number, durationMs: number): Promise<void> {
    await this.sessionRequest("POST", "/actions", {
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", duration: 0, x: roundedFinite(x), y: roundedFinite(y) },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: Math.max(0, roundedFinite(durationMs)) },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async swipe(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    durationMs: number,
  ): Promise<void> {
    await this.sessionRequest("POST", "/actions", {
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            {
              type: "pointerMove",
              duration: 0,
              x: roundedFinite(startX),
              y: roundedFinite(startY),
            },
            { type: "pointerDown", button: 0 },
            {
              type: "pointerMove",
              duration: Math.max(0, roundedFinite(durationMs)),
              x: roundedFinite(endX),
              y: roundedFinite(endY),
            },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async sendKeys(text: string): Promise<void> {
    await this.sessionRequest("POST", "/actions", {
      actions: [
        {
          type: "key",
          id: "keyboard",
          actions: splitGraphemes(text).flatMap((ch) => [
            { type: "keyDown", value: ch },
            { type: "keyUp", value: ch },
          ]),
        },
      ],
    });
  }

  async pressKey(w3cKey: string): Promise<void> {
    await this.sendKeys(w3cKey);
  }

  async executeScript(script: string, args: unknown[] = []): Promise<unknown> {
    const payload = await this.sessionRequest("POST", "/execute/sync", { script, args });
    return extractValue(payload);
  }

  async deleteSession(): Promise<void> {
    this.sessionEpoch = {};
    this.sessionPromise = undefined;
    const sid = this.sessionId;
    this.sessionId = undefined;
    if (!sid) return;
    await this.request("DELETE", `/session/${encodeURIComponent(sid)}`).catch(() => undefined);
  }
}
