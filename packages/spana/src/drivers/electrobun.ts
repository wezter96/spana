import { ifDefined, optionalItems } from "../core/compact.js";
import { spawn, type ChildProcess } from "node:child_process";
import { Effect } from "effect";
import { DriverError, formatError } from "../errors.js";
import type { ElectrobunAppConfig, ElectrobunRenderer } from "../schemas/config.js";
import {
  resolveElectrobunEngine,
  type HostOS,
  type TargetChannel,
  type TargetEngine,
} from "../core/target-matrix.js";
import type { DomChannel } from "../channels/dom-channel.js";
import { type CdpDomChannel, createCdpDomChannel } from "../channels/cdp-client.js";
import { createWebKitInspectorChannel } from "../channels/webkit-inspector.js";
import { createCompositeDomChannel } from "../channels/bridge-server.js";
import type { LaunchOptions, RawDriverService, RawHierarchy } from "./raw-driver.js";

export interface ElectrobunLaunchPlan {
  renderer: ElectrobunRenderer;
  engine: TargetEngine;
  hostOs: HostOS;
  preferredChannels: TargetChannel[];
  env: Record<string, string>;
  args: string[];
  cdpUrl?: string;
  webkitInspectorUrl?: string;
  notes: string;
}

function defaultHostOs(): HostOS {
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  return "darwin";
}

interface EnginePlanDetails {
  cdpUrl?: string;
  webkitInspectorUrl?: string;
  notes: string;
}

function parseRemoteDebuggingPort(arg: string): number | undefined {
  const match = /^--remote-debugging-port=(\d+)$/.exec(arg);
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function splitWebView2BrowserArguments(args: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < args.length; i++) {
    const char = args.charAt(i);
    if (quote !== undefined && char === "\\" && args.charAt(i + 1) === quote) {
      current += quote;
      hasToken = true;
      i++;
      continue;
    }
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) tokens.push(current);
      current = "";
      hasToken = false;
      continue;
    }
    current += char;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function parseWebView2RemoteDebuggingPort(args: string): number | undefined {
  let port: number | undefined;
  for (const token of splitWebView2BrowserArguments(args)) {
    const parsed = parseRemoteDebuggingPort(token);
    if (parsed !== undefined) port = parsed;
  }
  return port;
}

function configureCefEngine(
  env: Record<string, string>,
  args: string[],
  cdpPort: number,
  existingCdpUrl: string | undefined,
): EnginePlanDetails {
  const existingPort = args.map(parseRemoteDebuggingPort).find((port) => port !== undefined);
  const effectivePort = existingPort ?? cdpPort;
  env["ELECTROBUN_CDP_PORT"] = String(effectivePort);
  if (existingPort === undefined) {
    args.push(`--remote-debugging-port=${cdpPort}`);
  }
  return {
    cdpUrl: existingCdpUrl ?? `http://127.0.0.1:${effectivePort}`,
    notes:
      "CEF renderer: connects via CDP. Ensure build.<os>.chromiumFlags['remote-debugging-port'] is set in electrobun.config.ts for packaged builds.",
  };
}

function configureWebView2Engine(
  env: Record<string, string>,
  cdpPort: number,
  existingCdpUrl: string | undefined,
): EnginePlanDetails {
  const existingWebView2Args = env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] ?? "";
  const existingPort = parseWebView2RemoteDebuggingPort(existingWebView2Args);
  const effectivePort = existingPort ?? cdpPort;
  const debugFlag = `--remote-debugging-port=${cdpPort}`;
  env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] =
    existingPort !== undefined
      ? existingWebView2Args
      : `${existingWebView2Args} ${debugFlag}`.trim();
  env["ELECTROBUN_CDP_PORT"] = String(effectivePort);
  return {
    cdpUrl: existingCdpUrl ?? `http://127.0.0.1:${effectivePort}`,
    notes:
      "Windows WebView2 native renderer: injects WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS for CDP.",
  };
}

interface EngineConfigInput {
  env: Record<string, string>;
  args: string[];
  cdpPort: number;
  inspectorPort: number;
  existingCdpUrl: string | undefined;
}

function configureWkWebViewFallback(input: EngineConfigInput): EnginePlanDetails {
  return {
    ...ifDefined(input.existingCdpUrl, (value) => ({ cdpUrl: value })),
    webkitInspectorUrl: `http://127.0.0.1:${input.inspectorPort}`,
    notes:
      "macOS WKWebView native renderer: prefers spana-bridge over WebSocket, with WebKit Inspector fallback.",
  };
}

const ENGINE_CONFIGURERS: Record<TargetEngine, (input: EngineConfigInput) => EnginePlanDetails> = {
  cef: (input) => configureCefEngine(input.env, input.args, input.cdpPort, input.existingCdpUrl),
  webview2: (input) => configureWebView2Engine(input.env, input.cdpPort, input.existingCdpUrl),
  webkitgtk: (input) => {
    input.env["WEBKIT_INSPECTOR_SERVER"] = `127.0.0.1:${input.inspectorPort}`;
    return {
      ...ifDefined(input.existingCdpUrl, (defined) => ({ cdpUrl: defined })),
      webkitInspectorUrl: `http://127.0.0.1:${input.inspectorPort}`,
      notes: "Linux WebKitGTK native renderer: enables WEBKIT_INSPECTOR_SERVER (or spana-bridge).",
    };
  },
  wkwebview: configureWkWebViewFallback,
  chromium: configureWkWebViewFallback,
  firefox: configureWkWebViewFallback,
  webkit: configureWkWebViewFallback,
  "android-webview": configureWkWebViewFallback,
  "macos-ax": configureWkWebViewFallback,
  "windows-uia": configureWkWebViewFallback,
  "o-negative": configureWkWebViewFallback,
  wasm: configureWkWebViewFallback,
  "android-tv": configureWkWebViewFallback,
  tvos: configureWkWebViewFallback,
};

function configureEngineDetails(
  engine: TargetEngine,
  env: Record<string, string>,
  args: string[],
  cdpPort: number,
  inspectorPort: number,
  existingCdpUrl: string | undefined,
): EnginePlanDetails {
  return ENGINE_CONFIGURERS[engine]({ env, args, cdpPort, inspectorPort, existingCdpUrl });
}

/**
 * Resolve the exact Electrobun engine flags & environment variables for each
 * OS and renderer combination:
 *
 * - Bundled CEF (`renderer: "cef"`):
 *     Passes `--remote-debugging-port=<port>` + `ELECTROBUN_CDP_PORT=<port>`.
 *     In packaged builds, also configure `build.<os>.chromiumFlags["remote-debugging-port"]`
 *     in `electrobun.config.ts`.
 * - Windows native (`WebView2`):
 *     Sets `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=<port>"`
 *     and `ELECTROBUN_CDP_PORT=<port>`, then attaches via CDP.
 * - macOS native (`WKWebView`):
 *     Uses `spana-bridge` (preferred) or WebKit Remote Inspector (`webkitInspectorPort`).
 * - Linux native (`WebKitGTK`):
 *     Sets `WEBKIT_INSPECTOR_SERVER=127.0.0.1:<port>` and attaches via `spana-bridge`
 *     or WebKit Inspector / WebKitWebDriver.
 */
export function resolveElectrobunLaunchPlan(
  config: ElectrobunAppConfig,
  hostOs: HostOS = defaultHostOs(),
): ElectrobunLaunchPlan {
  const renderer: ElectrobunRenderer = config.renderer ?? "native";
  const { engine, channels } = resolveElectrobunEngine(renderer, hostOs);
  const env = { ...config.env };
  const args = [...optionalItems(config.args)];
  const cdpPort = config.cdpPort ?? 9222;
  const inspectorPort = config.webkitInspectorPort ?? 9221;
  const details = configureEngineDetails(engine, env, args, cdpPort, inspectorPort, config.cdpUrl);

  return {
    renderer,
    engine,
    hostOs,
    preferredChannels: channels,
    env,
    args,
    ...ifDefined(details.cdpUrl, (value) => ({ cdpUrl: value })),
    ...ifDefined(details.webkitInspectorUrl, (value) => ({ webkitInspectorUrl: value })),
    notes: details.notes,
  };
}

export interface ElectrobunDriverOptions extends ElectrobunAppConfig {
  /** Optional spana-bridge DOM channel (recommended for cross-OS consistency on Electrobun) */
  domChannel?: DomChannel | undefined;
  hostOs?: HostOS;
  /** Optional custom spawner for testing */
  spawnProcess?: typeof spawn;
  /** Skip spawning executable (e.g. attach-only mode) */
  attachOnly?: boolean;
}

const DOM_HIERARCHY_WALK_SCRIPT = `
  (function() {
    // Webviews surface implicit ARIA roles (li -> listitem, button -> button)
    // to native accessibility trees; a DOM walk has to do it explicitly or
    // role selectors miss plain semantic HTML.
    function roleOf(el) {
      var explicit = (el.getAttribute("role") || "").trim().toLowerCase();
      if (explicit) return explicit.split(/\\s+/)[0];
      var tag = el.tagName.toUpperCase();
      if (tag === "BUTTON") return "button";
      if (tag === "A") return el.hasAttribute("href") ? "link" : undefined;
      if (tag === "TEXTAREA") return "textbox";
      if (tag === "SELECT") return "combobox";
      if (tag === "OPTION") return "option";
      if (tag === "UL" || tag === "OL") return "list";
      if (tag === "LI") return "listitem";
      if (tag === "TABLE") return "table";
      if (tag === "TR") return "row";
      if (tag === "TD") return "cell";
      if (tag === "TH") return "columnheader";
      if (tag === "IMG") return "img";
      if (tag === "NAV") return "navigation";
      if (tag === "MAIN") return "main";
      if (tag === "ASIDE") return "complementary";
      if (tag === "FORM") return "form";
      if (tag === "P") return "paragraph";
      if (tag === "STRONG") return "strong";
      if (tag === "HR") return "separator";
      if (/^H[1-6]$/.test(tag)) return "heading";
      if (tag === "INPUT") {
        var type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        if (type === "search") return "searchbox";
        if (type === "number") return "spinbutton";
        if (type === "range") return "slider";
        if (type === "hidden") return undefined;
        return "textbox";
      }
      return undefined;
    }
    function walk(el) {
      if (!el) return null;
      var rect = el.getBoundingClientRect();
      var style = window.getComputedStyle(el);
      var viewportWidth = window.innerWidth || document.documentElement.clientWidth;
      var viewportHeight = window.innerHeight || document.documentElement.clientHeight;
      var isVisible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      var intersectsViewport = rect.bottom > 0 && rect.right > 0 && rect.top < viewportHeight && rect.left < viewportWidth;
      return {
        tag: el.tagName.toLowerCase(),
        id: el.getAttribute("data-testid") || el.getAttribute("testID") || undefined,
        text: el.childNodes.length === 1 && el.childNodes[0] && el.childNodes[0].nodeType === 3
          ? (el.childNodes[0].textContent || "").trim() || undefined
          : undefined,
        value: (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
          ? (el.value !== undefined ? String(el.value) : undefined)
          : undefined,
        accessibilityLabel: el.getAttribute("aria-label") || undefined,
        role: roleOf(el),
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        enabled: !el.hasAttribute("disabled"),
        visible: isVisible && rect.width > 0 && rect.height > 0 && intersectsViewport,
        clickable: el.tagName === "BUTTON" || el.tagName === "A" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.getAttribute("role") === "button" || el.onclick !== null,
        attributes: (function() { var a = {}; for (var i = 0; i < el.attributes.length; i++) { var attr = el.attributes[i]; a[attr.name] = attr.value; } return Object.keys(a).length > 0 ? a : undefined; })(),
        children: Array.from(el.children).map(walk).filter(Boolean)
      };
    }
    return walk(document.body);
  })()
`;

const FULL_STORAGE_CLEAR = {
  localStorage: true,
  sessionStorage: true,
  cookies: true,
  indexedDB: true,
} as const;

function maybeSpawnElectrobunProcess(
  options: ElectrobunDriverOptions,
  plan: ElectrobunLaunchPlan,
): ChildProcess | null {
  if (!options.executablePath || options.attachOnly || options.cdpUrl) {
    return null;
  }
  const spawner = options.spawnProcess ?? spawn;
  const child = spawner(options.executablePath, plan.args, {
    cwd: options.cwd ?? options.appDir,
    env: { ...process.env, ...plan.env },
    stdio: "ignore",
    detached: true,
  });
  child.unref();
  return child;
}

interface ElectrobunChannelSet {
  channels: DomChannel[];
  cdpChannel?: CdpDomChannel;
}

function buildElectrobunChannels(
  options: ElectrobunDriverOptions,
  plan: ElectrobunLaunchPlan,
): ElectrobunChannelSet {
  const channels: DomChannel[] = [];
  if (options.domChannel) {
    channels.push(options.domChannel);
  }
  let cdpChannel: CdpDomChannel | undefined;
  if (plan.cdpUrl) {
    cdpChannel = createCdpDomChannel({ endpointUrl: plan.cdpUrl });
    channels.push(cdpChannel);
  } else if (plan.webkitInspectorUrl) {
    channels.push(createWebKitInspectorChannel({ endpointUrl: plan.webkitInspectorUrl }));
  }
  return { channels, ...ifDefined(cdpChannel, (value) => ({ cdpChannel: value })) };
}

async function clickElectrobunPoint(
  domChannel: DomChannel,
  cdpChannel: CdpDomChannel | undefined,
  x: number,
  y: number,
  doubleClick: boolean,
): Promise<void> {
  if (cdpChannel?.isConnected()) {
    const clickCount = doubleClick ? 2 : 1;
    await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount,
    });
    await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount,
    });
    return;
  }
  await domChannel.evaluate(`((px, py, isDouble) => {
      var el = document.elementFromPoint(px, py);
      if (!el) return;
      var init = { bubbles: true, cancelable: true, clientX: px, clientY: py };
      el.dispatchEvent(new MouseEvent("mousedown", init));
      if (typeof el.focus === "function") el.focus();
      el.dispatchEvent(new MouseEvent("mouseup", init));
      if (typeof el.click === "function") el.click();
      if (isDouble) el.dispatchEvent(new MouseEvent("dblclick", init));
    })(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(doubleClick)})`);
}

function resolveElectrobunTargetUrl(
  appRef: string,
  options: ElectrobunDriverOptions,
  opts?: LaunchOptions,
): string | undefined {
  if (opts?.deepLink) return opts.deepLink;
  if (options.url) return options.url;
  if (appRef.startsWith("http://") || appRef.startsWith("https://")) return appRef;
  return undefined;
}

function tryOp<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `Electrobun ${label} failed: ${formatError(e)}` }),
  });
}

function buildElectrobunService(
  options: ElectrobunDriverOptions,
  plan: ElectrobunLaunchPlan,
  domChannel: DomChannel,
  cdpChannel: CdpDomChannel | undefined,
  procRef: { current: ChildProcess | null },
): RawDriverService {
  return {
    domChannel,

    dumpHierarchy: tryOp("dumpHierarchy", async (): Promise<RawHierarchy> => {
      const tree = await domChannel.evaluate(DOM_HIERARCHY_WALK_SCRIPT);
      return JSON.stringify(tree);
    }),

    tapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () => clickElectrobunPoint(domChannel, cdpChannel, x, y, false),
        catch: (e) =>
          new DriverError({
            message: `Electrobun tap failed at (${x}, ${y}): ${formatError(e)}`,
          }),
      }),

    doubleTapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () => clickElectrobunPoint(domChannel, cdpChannel, x, y, true),
        catch: (e) =>
          new DriverError({
            message: `Electrobun doubleTap failed at (${x}, ${y}): ${formatError(e)}`,
          }),
      }),

    longPressAtCoordinate: (x, y, duration) =>
      tryOp("longPress", async () => {
        await domChannel.evaluate(`((px, py) => {
            var el = document.elementFromPoint(px, py);
            if (el) el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: px, clientY: py }));
          })(${JSON.stringify(x)}, ${JSON.stringify(y)})`);
        await new Promise((r) => setTimeout(r, duration));
        await domChannel.evaluate(`((px, py) => {
            var el = document.elementFromPoint(px, py);
            if (el) el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: px, clientY: py }));
          })(${JSON.stringify(x)}, ${JSON.stringify(y)})`);
      }),

    swipe: (startX, startY, endX, endY, duration) =>
      tryOp("swipe", async () => {
        await domChannel.evaluate(
          `window.scrollBy(${JSON.stringify(startX - endX)}, ${JSON.stringify(startY - endY)})`,
        );
        await new Promise((r) => setTimeout(r, duration));
      }),

    inputText: (text) =>
      tryOp("inputText", async () => {
        if (cdpChannel?.isConnected()) {
          await cdpChannel.sendCommand("Input.insertText", { text });
          return;
        }
        await domChannel.evaluate(`((value) => {
            var active = document.activeElement;
            if (active && "value" in active) {
              active.value = String(active.value || "") + value;
              active.dispatchEvent(new Event("input", { bubbles: true }));
              active.dispatchEvent(new Event("change", { bubbles: true }));
            }
          })(${JSON.stringify(text)})`);
      }),

    pressKey: (key) =>
      tryOp("pressKey", async () => {
        if (cdpChannel?.isConnected()) {
          await cdpChannel.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key });
          await cdpChannel.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key });
          return;
        }
        await domChannel.evaluate(`((k) => {
            var target = document.activeElement || document.body;
            target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
            target.dispatchEvent(new KeyboardEvent("keyup", { key: k, bubbles: true }));
          })(${JSON.stringify(key)})`);
      }),

    hideKeyboard: Effect.void,

    takeScreenshot: tryOp("takeScreenshot", async () => {
      if (cdpChannel?.isConnected()) {
        const res = await cdpChannel.sendCommand<{ data?: string }>("Page.captureScreenshot", {
          format: "png",
        });
        if (res.data) {
          return Uint8Array.from(Buffer.from(res.data, "base64"));
        }
      }
      throw new Error("Screenshots on Electrobun require a CDP-capable engine (CEF or WebView2).");
    }),

    getDeviceInfo: tryOp("getDeviceInfo", async () => {
      let dims = { width: 1280, height: 800 };
      try {
        const measured = await domChannel.evaluate<{ width: number; height: number } | null>(
          "({ width: window.innerWidth || 1280, height: window.innerHeight || 800 })",
        );
        if (measured && measured.width && measured.height) dims = measured;
      } catch {
        // fallback to defaults before DOM attaches
      }
      return {
        platform: "electrobun" as const,
        deviceId: plan.cdpUrl ?? plan.webkitInspectorUrl ?? `electrobun-${plan.engine}`,
        name: `Electrobun (${plan.engine})`,
        isEmulator: false,
        screenWidth: dims.width,
        screenHeight: dims.height,
        driverType: "electrobun" as const,
      };
    }),

    launchApp: (appRef, opts?: LaunchOptions) =>
      tryOp("launchApp", async () => {
        await domChannel.connect();
        if (opts?.clearState && domChannel.clearStorage) {
          await domChannel.clearStorage(FULL_STORAGE_CLEAR);
        }
        const targetUrl = resolveElectrobunTargetUrl(appRef, options, opts);
        if (targetUrl) {
          await domChannel.evaluate(`window.location.href = ${JSON.stringify(targetUrl)}`);
        }
      }),

    stopApp: () => Effect.void,

    killApp: () =>
      tryOp("killApp", async () => {
        await domChannel.disconnect().catch(() => {});
        if (procRef.current) {
          try {
            procRef.current.kill();
          } catch {
            // already exited
          }
          procRef.current = null;
        }
      }),

    clearAppState: () =>
      tryOp("clearAppState", async () => {
        if (domChannel.clearStorage) {
          await domChannel.clearStorage(FULL_STORAGE_CLEAR);
        } else {
          await domChannel.evaluate(`(() => {
              try { localStorage.clear(); } catch {}
              try { sessionStorage.clear(); } catch {}
            })()`);
        }
      }),

    resetFast: () =>
      tryOp("resetFast", async () => {
        if (domChannel.clearStorage) {
          await domChannel.clearStorage(FULL_STORAGE_CLEAR);
        }
        if (domChannel.reload) {
          await domChannel.reload();
        } else {
          await domChannel.evaluate("window.location.reload()");
        }
      }),

    openLink: (url) =>
      tryOp("openLink", async () => {
        await domChannel.evaluate(`window.location.href = ${JSON.stringify(url)}`);
      }),

    back: tryOp("back", async () => {
      await domChannel.evaluate("window.history.back()");
    }),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      tryOp("evaluate", () => domChannel.evaluate<T>(script, ...args)),

    mockNetwork: (matcher, response) =>
      tryOp("mockNetwork", async () => {
        if (!domChannel.mockNetwork) {
          throw new Error("mockNetwork() on Electrobun requires spana-bridge");
        }
        await domChannel.mockNetwork(matcher, response);
      }),

    blockNetwork: (matcher) =>
      tryOp("blockNetwork", async () => {
        if (!domChannel.blockNetwork) {
          throw new Error("blockNetwork() on Electrobun requires spana-bridge");
        }
        await domChannel.blockNetwork(matcher);
      }),

    clearNetworkMocks: () =>
      tryOp("clearNetworkMocks", async () => {
        if (domChannel.clearNetworkMocks) await domChannel.clearNetworkMocks();
      }),

    getConsoleLogs: () =>
      tryOp("getConsoleLogs", async () =>
        domChannel.getConsoleLogs ? domChannel.getConsoleLogs() : [],
      ),

    getJSErrors: () =>
      tryOp("getJSErrors", async () => (domChannel.getJSErrors ? domChannel.getJSErrors() : [])),
  };
}

export const makeElectrobunDriver = Effect.fn("Spana.makeElectrobunDriver")(function* (
  options: ElectrobunDriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const plan = resolveElectrobunLaunchPlan(options, options.hostOs);
  const procRef = { current: maybeSpawnElectrobunProcess(options, plan) };
  const { channels, cdpChannel } = buildElectrobunChannels(options, plan);

  if (channels.length === 0) {
    return yield* new DriverError({
      message:
        "Electrobun target requires spana-bridge, a CDP port/URL (CEF/WebView2), or WebKit Inspector configuration.",
    });
  }

  const singleChannel = channels.length === 1 ? channels[0] : undefined;
  const domChannel: DomChannel = singleChannel ?? createCompositeDomChannel(channels);
  return buildElectrobunService(options, plan, domChannel, cdpChannel, procRef);
});

export function createElectrobunDriver(
  options: ElectrobunDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return makeElectrobunDriver(options);
}
