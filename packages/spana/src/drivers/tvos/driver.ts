import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { DomChannel } from "../../channels/dom-channel.js";
import { splitGraphemes } from "../../core/graphemes.js";
import { isRecord } from "../../core/type-guards.js";
import { DriverError, formatError } from "../../errors.js";
import { navigateFocusAndSelect, type DpadDirection } from "../common/dpad-focus.js";
import type { DesktopFetchFn } from "../common/w3c-desktop.js";
import type { HardwareKey } from "../device-controls.js";
import type { RawDriverService } from "../raw-driver.js";
import { parseIOSHierarchy } from "../wda/pagesource.js";

export type TvOSCommandRunner = (
  file: string,
  args: string[],
  timeoutMs?: number,
) => Promise<string>;

export type SiriRemoteButton =
  | "up"
  | "down"
  | "left"
  | "right"
  | "select"
  | "menu"
  | "home"
  | "playPause";

export interface TvOSDriverOptions {
  /** tvOS application bundle identifier. */
  bundleId: string;
  /** tvOS Simulator UDID (optional when auto-detected). */
  udid?: string | undefined;
  /** Path to `.app` bundle for install. */
  appPath?: string | undefined;
  /** WebDriverAgent base URL (e.g. `"http://127.0.0.1:8100"`). */
  wdaUrl?: string | undefined;
  /** Driver engine: `"wda"` (Siri Remote + hierarchy) or `"simctl"` (simctl lifecycle + screenshot only). */
  engine?: "wda" | "simctl" | undefined;
  /** Maximum D-pad steps during coordinate focus navigation (default: 12). */
  maxDpadSteps?: number;
  /** Optional DOM channel (e.g. `spana-bridge`). */
  domChannel?: DomChannel | undefined;
  /** Injectable command runner for unit tests. */
  runner?: TvOSCommandRunner;
  /** Injectable file reader for screenshot unit tests. */
  readFile?: (path: string) => Uint8Array;
  /** Injectable `fetch` for WDA unit tests. */
  fetchFn?: DesktopFetchFn;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_SCREEN = { width: 1920, height: 1080 };
const DEFAULT_FETCH: DesktopFetchFn = (url, init) => fetch(url, init);

const SIRI_KEY_MAP = new Map<string, SiriRemoteButton>([
  ["up", "up"],
  ["arrowup", "up"],
  ["dpadup", "up"],
  ["down", "down"],
  ["arrowdown", "down"],
  ["dpaddown", "down"],
  ["left", "left"],
  ["arrowleft", "left"],
  ["dpadleft", "left"],
  ["right", "right"],
  ["arrowright", "right"],
  ["dpadright", "right"],
  ["select", "select"],
  ["center", "select"],
  ["enter", "select"],
  ["return", "select"],
  ["dpadcenter", "select"],
  ["menu", "menu"],
  ["back", "menu"],
  ["escape", "menu"],
  ["esc", "menu"],
  ["home", "home"],
  ["playpause", "playPause"],
  ["play", "playPause"],
  ["pause", "playPause"],
]);

const HW_TO_SIRI = new Map<HardwareKey, SiriRemoteButton>([
  ["dpadUp", "up"],
  ["dpadDown", "down"],
  ["dpadLeft", "left"],
  ["dpadRight", "right"],
  ["dpadCenter", "select"],
  ["back", "menu"],
  ["menu", "menu"],
  ["home", "home"],
  ["playPause", "playPause"],
]);

function defaultExecRunner(
  file: string,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${file} ${args.join(" ")} failed: ${stderr.trim() || err.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function tvosEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `tvOS ${label} failed: ${formatError(e)}` }),
  });
}

class TvOSWdaClient {
  private readonly baseUrl: string;
  private readonly bundleId: string;
  private readonly fetchFn: DesktopFetchFn;
  private sessionId: string | undefined;

  constructor(baseUrl: string, bundleId: string, fetchFn?: DesktopFetchFn) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.bundleId = bundleId;
    this.fetchFn = fetchFn ?? DEFAULT_FETCH;
  }

  private async request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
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
      throw new Error(`tvOS WDA ${method} ${path} failed (${res.status}): ${text}`);
    }
    return parsed;
  }

  async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const payload = await this.request("POST", "/session", {
      capabilities: { alwaysMatch: { platformName: "tvOS", bundleId: this.bundleId } },
    });
    if (isRecord(payload)) {
      const direct = payload["sessionId"];
      if (typeof direct === "string" && direct.length > 0) {
        this.sessionId = direct;
        return direct;
      }
      const value = payload["value"];
      if (
        isRecord(value) &&
        typeof value["sessionId"] === "string" &&
        value["sessionId"].length > 0
      ) {
        this.sessionId = value["sessionId"];
        return value["sessionId"];
      }
    }
    throw new Error("tvOS WDA session creation returned no sessionId");
  }

  async pressButton(name: SiriRemoteButton): Promise<void> {
    const sid = await this.ensureSession();
    await this.request("POST", `/session/${encodeURIComponent(sid)}/wda/pressButton`, { name });
  }

  async getSource(): Promise<string> {
    const sid = await this.ensureSession();
    const payload = await this.request("GET", `/session/${encodeURIComponent(sid)}/source`);
    if (isRecord(payload) && typeof payload["value"] === "string") {
      return payload["value"];
    }
    return typeof payload === "string" ? payload : JSON.stringify(payload);
  }

  async sendKeys(text: string): Promise<void> {
    const sid = await this.ensureSession();
    await this.request("POST", `/session/${encodeURIComponent(sid)}/wda/keys`, {
      value: splitGraphemes(text),
    });
  }

  async deleteSession(): Promise<void> {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = undefined;
    await this.request("DELETE", `/session/${encodeURIComponent(sid)}`).catch(() => undefined);
  }
}

/**
 * Create a dedicated Apple tvOS Simulator driver combining `xcrun simctl` lifecycle
 * and screenshot management with WDA Siri Remote endpoints (`/wda/pressButton` + `/source`).
 */
export function createTvOSDriver(
  options: TvOSDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const run = options.runner ?? defaultExecRunner;
    const readBytes = options.readFile ?? ((p: string) => readFileSync(p));
    const useWda = options.engine !== "simctl" && Boolean(options.wdaUrl);
    const wda =
      useWda && options.wdaUrl
        ? new TvOSWdaClient(options.wdaUrl, options.bundleId, options.fetchFn)
        : undefined;
    const udid = options.udid ?? "booted";
    let screenSize = { ...DEFAULT_SCREEN };

    const simctl = (...args: string[]) => run("xcrun", ["simctl", ...args]);

    const requireWda = (op: string): TvOSWdaClient => {
      if (!wda) {
        throw new Error(
          `tvOS ${op} requires WebDriverAgent (set apps.tvos.wdaUrl and engine: "wda")`,
        );
      }
      return wda;
    };

    const dumpRaw = async (): Promise<string> => requireWda("dumpHierarchy").getSource();

    const pressRemote = async (button: SiriRemoteButton): Promise<void> => {
      await requireWda(`pressButton(${button})`).pressButton(button);
    };

    const clearInstalledAppState = async (target: string): Promise<void> => {
      if (!options.udid) {
        throw new Error(
          "tvOS clearState requires apps.tvos.udid to avoid resetting the wrong simulator",
        );
      }
      if (!options.appPath) {
        throw new Error("tvOS clearState requires apps.tvos.appPath so the app can be reinstalled");
      }
      await simctl("terminate", udid, target).catch(() => undefined);
      await simctl("install", udid, options.appPath);
      await simctl("uninstall", udid, target);
      await simctl("install", udid, options.appPath);
    };

    const service: RawDriverService = {
      ...(options.domChannel ? { domChannel: options.domChannel } : {}),

      getDeviceInfo: Effect.sync(() => ({
        platform: "tvos" as const,
        deviceId: udid,
        name: `Apple TV Simulator (${udid})`,
        isEmulator: true,
        screenWidth: screenSize.width,
        screenHeight: screenSize.height,
        driverType: wda ? ("tvos-wda" as const) : ("tvos-simctl" as const),
      })),

      dumpHierarchy: tvosEffect("dumpHierarchy", async () => {
        const xml = await dumpRaw();
        try {
          const parsed = parseIOSHierarchy(xml);
          if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
            screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
          }
        } catch {
          // keep previous screen size if root bounds are absent
        }
        return xml;
      }),

      takeScreenshot: tvosEffect("takeScreenshot", async () => {
        const dir = mkdtempSync(join(tmpdir(), "spana-tvos-"));
        const shotPath = join(dir, "screen.png");
        try {
          await simctl("io", udid, "screenshot", shotPath);
          return readBytes(shotPath);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),

      tapAtCoordinate: (x, y) =>
        tvosEffect("tap", async () => {
          const client = requireWda("tap");
          await navigateFocusAndSelect(
            {
              dumpTree: async () => parseIOSHierarchy(await client.getSource()),
              move: (dir: DpadDirection) => client.pressButton(dir),
              select: () => client.pressButton("select"),
              maxSteps: options.maxDpadSteps,
            },
            x,
            y,
          );
        }),

      doubleTapAtCoordinate: (x, y) =>
        tvosEffect("doubleTap", async () => {
          const client = requireWda("doubleTap");
          await navigateFocusAndSelect(
            {
              dumpTree: async () => parseIOSHierarchy(await client.getSource()),
              move: (dir: DpadDirection) => client.pressButton(dir),
              select: () => client.pressButton("select"),
              maxSteps: options.maxDpadSteps,
            },
            x,
            y,
          );
          await client.pressButton("select");
        }),

      longPressAtCoordinate: () => tvosEffect("longPress", () => pressRemote("select")),

      swipe: (sx, sy, ex, ey) =>
        tvosEffect("swipe", async () => {
          const dx = ex - sx;
          const dy = ey - sy;
          if (Math.abs(dx) >= Math.abs(dy)) {
            await pressRemote(dx > 0 ? "left" : "right");
          } else {
            await pressRemote(dy > 0 ? "up" : "down");
          }
        }),

      inputText: (text) => tvosEffect("inputText", () => requireWda("inputText").sendKeys(text)),

      pressKey: (key) =>
        tvosEffect("pressKey", async () => {
          const remoteBtn = SIRI_KEY_MAP.get(key.toLowerCase());
          if (!remoteBtn) {
            throw new Error(`Unsupported tvOS remote key "${key}"`);
          }
          await pressRemote(remoteBtn);
        }),

      pressHardwareKey: (key) =>
        tvosEffect("pressHardwareKey", async () => {
          const remoteBtn = HW_TO_SIRI.get(key);
          if (!remoteBtn) {
            throw new Error(`Unsupported tvOS hardware key "${key}"`);
          }
          await pressRemote(remoteBtn);
        }),

      hideKeyboard: tvosEffect("hideKeyboard", () => pressRemote("menu")),

      launchApp: (bundleId, launchOpts) =>
        tvosEffect("launchApp", async () => {
          const target = bundleId || options.bundleId;
          if (options.udid) {
            await simctl("boot", options.udid).catch(() => undefined);
          }
          if (launchOpts?.clearState) {
            await clearInstalledAppState(target);
          } else if (options.appPath) {
            await simctl("install", udid, options.appPath);
          }
          if (launchOpts?.deepLink) {
            await simctl("openurl", udid, launchOpts.deepLink);
            return;
          }
          await simctl("launch", udid, target);
        }),

      stopApp: (bundleId) =>
        tvosEffect("stopApp", async () => {
          await simctl("terminate", udid, bundleId || options.bundleId).catch(() => undefined);
        }),

      killApp: (bundleId) =>
        tvosEffect("killApp", async () => {
          if (!bundleId) {
            await wda?.deleteSession();
            await options.domChannel?.disconnect().catch(() => undefined);
            return;
          }
          await simctl("terminate", udid, bundleId).catch(() => undefined);
        }),

      clearAppState: (bundleId) =>
        tvosEffect("clearAppState", async () => {
          await clearInstalledAppState(bundleId || options.bundleId);
        }),

      openLink: (url) =>
        tvosEffect("openLink", async () => {
          await simctl("openurl", udid, url);
        }),

      back: tvosEffect("back", () => pressRemote("menu")),

      evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
        tvosEffect("evaluate", async () => {
          if (options.domChannel?.isConnected()) {
            return options.domChannel.evaluate<T>(script, ...args);
          }
          throw new Error(
            `tvOS (${options.bundleId}) evaluate() requires an attached spana-bridge DOM channel`,
          );
        }),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.createTvOSDriver"));
}
