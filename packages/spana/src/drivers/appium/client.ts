/**
 * Generic W3C WebDriver / Appium HTTP client.
 *
 * Creates and manages sessions against any Appium-compatible server
 * (local Appium, BrowserStack, Sauce Labs, etc.) using the W3C
 * WebDriver protocol with Appium extensions.
 */

import { asOptString, isRecord } from "../../core/type-guards.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

function extractW3CErrorMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return asOptString(value["message"]) ?? asOptString(value["error"]);
}

export class AppiumClient {
  private baseUrl: string;
  private authHeader: string | null = null;
  private sessionId: string | null = null;
  private sessionCaps: Record<string, unknown> = {};

  constructor(serverUrl: string) {
    const parsed = new URL(serverUrl);
    if (parsed.username || parsed.password) {
      const username = decodeURIComponent(parsed.username);
      const password = decodeURIComponent(parsed.password);
      this.authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      parsed.username = "";
      parsed.password = "";
    }

    // Strip trailing slash for consistent URL building
    this.baseUrl = parsed.toString().replace(/\/+$/, "");
  }

  private createHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.authHeader ? { Authorization: this.authHeader } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------------

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = {
      method,
      headers: this.createHeaders(),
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
      throw new Error(`Appium: failed to parse response: ${text}`);
    }
    const parsedValue = isRecord(rawParsed) ? rawParsed["value"] : undefined;

    if (!res.ok) {
      const msg = extractW3CErrorMessage(parsedValue) ?? text;
      throw new Error(`Appium ${method} ${path} -> ${res.status}: ${msg}`);
    }

    // Surface W3C error values embedded in a 200 response
    if (isRecord(parsedValue) && "error" in parsedValue) {
      throw new Error(
        `Appium error: ${extractW3CErrorMessage(parsedValue) ?? String(parsedValue["error"])}`,
      );
    }

    return uncheckedCast<T>(parsedValue);
  }

  sessionPath(suffix: string): string {
    if (this.sessionId === null) {
      throw new Error("Appium: no active session");
    }
    return `/session/${this.sessionId}${suffix}`;
  }

  // ---------------------------------------------------------------------------
  // Session management
  // ---------------------------------------------------------------------------

  async createSession(capabilities: Record<string, unknown>): Promise<string> {
    const body = {
      capabilities: {
        alwaysMatch: capabilities,
      },
    };

    const res = await fetch(`${this.baseUrl}/session`, {
      method: "POST",
      headers: this.createHeaders(),
      body: JSON.stringify(body),
    });

    const text = await res.text();
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(text);
    } catch {
      throw new Error(`Appium: failed to parse session response: ${text}`);
    }
    const parsed = isRecord(rawParsed) ? rawParsed : {};

    if (!res.ok) {
      const val = parsed["value"];
      const msg = isRecord(val) ? asOptString(val["message"]) : undefined;
      throw new Error(`Appium: failed to create session: ${msg ?? text}`);
    }

    // W3C spec: { value: { sessionId, capabilities } }
    const rawValue = parsed["value"];
    const value = isRecord(rawValue) ? rawValue : undefined;
    const sessionId = asOptString(value?.["sessionId"]) ?? asOptString(parsed["sessionId"]);

    if (!sessionId) {
      throw new Error(`Appium: no sessionId in session response: ${text}`);
    }

    this.sessionId = sessionId;
    const rawCaps = value?.["capabilities"];
    this.sessionCaps = isRecord(rawCaps) ? rawCaps : {};
    return sessionId;
  }

  async deleteSession(): Promise<void> {
    if (this.sessionId === null) return;
    const path = `/session/${this.sessionId}`;
    this.sessionId = null;
    this.sessionCaps = {};
    await fetch(`${this.baseUrl}${path}`, { method: "DELETE", headers: this.createHeaders() });
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getSessionCaps(): Record<string, unknown> {
    return this.sessionCaps;
  }

  // ---------------------------------------------------------------------------
  // WebView / hybrid context switching
  // ---------------------------------------------------------------------------

  async getContexts(): Promise<string[]> {
    return this.request<string[]>("GET", this.sessionPath("/contexts"));
  }

  async getCurrentContext(): Promise<string> {
    return this.request<string>("GET", this.sessionPath("/context"));
  }

  async setContext(contextId: string): Promise<void> {
    await this.request("POST", this.sessionPath("/context"), { name: contextId });
  }

  // ---------------------------------------------------------------------------
  // Scripting (execute in current context — works in WebView contexts)
  // ---------------------------------------------------------------------------

  async executeScript(script: string, args: unknown[] = []): Promise<unknown> {
    return this.request("POST", this.sessionPath("/execute/sync"), { script, args });
  }
}
