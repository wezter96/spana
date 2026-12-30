import { createBrowserLogs } from "./browser-logs.js";
import {
  ifDefined,
  ifTruthy,
  ifTruthyItems,
  optionalItems,
  whenItems,
  whenObj,
} from "../core/compact.js";
import { Effect } from "effect";
import type { _electron, Browser, ElectronApplication, Page } from "playwright-core";
import { DriverError, formatError } from "../errors.js";
import { serializeEvaluateArg, type DomChannel } from "../channels/dom-channel.js";
import type {
  BrowserMockResponse,
  BrowserRouteMatcher,
  LaunchOptions,
  RawDriverService,
  RawHierarchy,
} from "./raw-driver.js";

export interface ElectronContextLike {
  pages?: () => ElectronPageLike[];
  newPage?: () => Promise<ElectronPageLike>;
  clearCookies: () => Promise<void>;
  route?: (
    url: BrowserRouteMatcher,
    handler: (route: {
      fulfill: (opts: {
        status?: number;
        headers?: Record<string, string>;
        contentType?: string;
        json?: unknown;
        body?: string | Buffer;
      }) => Promise<void>;
      abort: () => Promise<void>;
    }) => Promise<void>,
  ) => Promise<unknown>;
  unroute?: (url: BrowserRouteMatcher) => Promise<void>;
}

export interface ElectronPageLike {
  on: Page["on"];
  viewportSize: () => { width: number; height: number } | null;
  evaluate: Page["evaluate"];
  mouse: Pick<Page["mouse"], "click" | "dblclick" | "move" | "down" | "up" | "wheel">;
  keyboard: Pick<Page["keyboard"], "insertText" | "press">;
  screenshot: () => Promise<Buffer>;
  goto: (url: string) => Promise<unknown>;
  reload: () => Promise<unknown>;
  goBack: () => Promise<unknown>;
}

export interface ElectronAppLike {
  firstWindow: () => Promise<ElectronPageLike>;
  context: () => ElectronContextLike;
  close: () => Promise<void>;
}

export interface ElectronCdpBrowserLike {
  contexts: () => ElectronContextLike[];
  newContext?: () => Promise<ElectronContextLike>;
  close: () => Promise<void>;
}

export interface ElectronDriverOptions {
  /** Path to Electron main entry file or app directory (passed to `_electron.launch`) */
  entry?: string | undefined;
  /** Path to packaged Electron executable */
  executablePath?: string | undefined;
  /** Extra CLI args passed to Electron */
  args?: string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string>;
  /** Attach to an already running Electron app over CDP instead of launching */
  cdpUrl?: string | undefined;
  /** Remote debugging port (when attaching over CDP or launching with debugging enabled) */
  cdpPort?: number | undefined;
  /** Optional initial URL to load inside the first Electron window */
  url?: string | undefined;
  /** Optional spana-bridge DOM channel */
  domChannel?: DomChannel | undefined;
  /** Reuse a detached warm Electron process across CLI runs. */
  warmApp?: boolean;
  /** Optional isolation scope key for warm Electron daemons. */
  warmAppScope?: string;
  /** Injectable launchers for unit testing */
  launchElectron?: (
    options?: Parameters<typeof _electron.launch>[0],
  ) => Promise<ElectronAppLike | ElectronApplication>;
  connectOverCDP?: (endpointURL: string) => Promise<ElectronCdpBrowserLike | Browser>;
}

const DOM_HIERARCHY_WALK_SCRIPT = `
  (function() {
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
        role: el.getAttribute("role") || undefined,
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

const CLEAR_STORAGE_SCRIPT = `
  (() => {
    try { localStorage.clear(); } catch {}
    try { sessionStorage.clear(); } catch {}
  })();
`;

/**
 * Create a Spana driver for Electron apps.
 *
 * Uses Playwright's `_electron.launch()` by default (zero extra setup), or
 * connects via CDP (`chromium.connectOverCDP`) when `cdpUrl` / `cdpPort` is
 * specified. Reuses the running Electron process across flows and resets
 * storage cleanly between runs.
 */
async function loadPlaywrightCoreForElectron() {
  try {
    return await import("playwright-core");
  } catch (cause) {
    throw new Error(
      'The Electron driver requires the optional "playwright-core" add-on. Install it with: npm install playwright-core',
      { cause },
    );
  }
}

export const makeElectronDriver = Effect.fn("Spana.makeElectronDriver")(function* (
  options: ElectronDriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  let electronApp: ElectronAppLike | undefined;
  let cdpBrowser: ElectronCdpBrowserLike | undefined;
  let context: ElectronContextLike | undefined;
  let page!: ElectronPageLike;

  const browserLogs = createBrowserLogs();
  const appliedRoutes: Array<{ matcher: BrowserRouteMatcher }> = [];

  const attachDiagnostics = (targetPage: ElectronPageLike) => {
    targetPage.on("console", (msg) => {
      const loc = msg.location();
      browserLogs.log({
        type: msg.type(),
        text: msg.text(),
        ...ifDefined(
          typeof msg.args === "function" ? msg.args().length : undefined,
          (argumentCount) => ({ argumentCount }),
        ),
        ...whenObj(loc.url, { location: loc }),
      });
    });
    targetPage.on("pageerror", (err) => {
      browserLogs.error({
        name: err.name,
        message: err.message,
        ...ifDefined(err.stack, (value) => ({ stack: value })),
      });
    });
  };

  const resolvedCdpUrl =
    options.cdpUrl ??
    (options.cdpPort && !options.entry && !options.executablePath
      ? `http://127.0.0.1:${options.cdpPort}`
      : undefined);

  if (resolvedCdpUrl) {
    cdpBrowser = yield* Effect.tryPromise({
      try: async () => {
        const pw = options.connectOverCDP ? undefined : await loadPlaywrightCoreForElectron();
        const connect =
          options.connectOverCDP ?? (pw ? pw.chromium.connectOverCDP.bind(pw.chromium) : undefined);
        if (!connect) throw new Error("Playwright core unavailable for Electron CDP attach");
        return connect(resolvedCdpUrl);
      },
      catch: (e) =>
        new DriverError({
          message: `Failed to connect to Electron over CDP (${resolvedCdpUrl}): ${formatError(e)}`,
        }),
    });

    page = yield* Effect.tryPromise({
      try: async () => {
        const browser = cdpBrowser;
        if (!browser) throw new Error("Electron CDP browser was not initialized");
        const contexts = browser.contexts();
        context = contexts[0];
        const pages = context?.pages?.() ?? [];
        const existing = pages[0];
        if (existing) return existing;
        if (context?.newPage) return await context.newPage();
        if (!browser.newContext) {
          throw new Error("Electron CDP browser has no pages and does not support newContext()");
        }
        context = await browser.newContext();
        if (!context.newPage) {
          throw new Error("Electron CDP context does not support newPage()");
        }
        return await context.newPage();
      },
      catch: (e) =>
        new DriverError({
          message: `Failed to acquire Electron window over CDP: ${formatError(e)}`,
        }),
    });
  } else {
    const launchArgs = [
      ...ifTruthyItems(options.entry, (entry) => [entry]),
      ...whenItems(options.cdpPort, [`--remote-debugging-port=${options.cdpPort}`]),
      ...optionalItems(options.args),
    ];
    if (!options.executablePath && launchArgs.length === 0) {
      return yield* new DriverError({
        message:
          "Electron target requires `apps.electron.entry`, `apps.electron.executablePath`, or `apps.electron.cdpUrl`/`cdpPort`.",
      });
    }

    electronApp = yield* Effect.tryPromise({
      try: async () => {
        const pw = options.launchElectron ? undefined : await loadPlaywrightCoreForElectron();
        const launcher =
          options.launchElectron ?? (pw ? pw._electron.launch.bind(pw._electron) : undefined);
        if (!launcher) throw new Error("Playwright core unavailable for Electron launch");
        return launcher({
          ...ifTruthy(options.executablePath, (v) => ({ executablePath: v })),
          ...whenObj(launchArgs.length > 0, { args: launchArgs }),
          ...ifTruthy(options.cwd, (v) => ({ cwd: v })),
          ...ifTruthy(options.env, (v) => ({
            env: Object.fromEntries(
              Object.entries({ ...process.env, ...v }).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            ),
          })),
        });
      },
      catch: (e) =>
        new DriverError({ message: `Failed to launch Electron app: ${formatError(e)}` }),
    });

    page = yield* Effect.tryPromise({
      try: async () => {
        const app = electronApp;
        if (!app) throw new Error("Electron app was not launched");
        const win = await app.firstWindow();
        context = app.context();
        return win;
      },
      catch: (e) =>
        new DriverError({
          message: `Failed to acquire Electron firstWindow(): ${formatError(e)}`,
        }),
    });
  }

  attachDiagnostics(page);

  const domChannel = options.domChannel;

  const clearStorageAndCookies = async () => {
    if (domChannel?.isConnected() && domChannel.clearStorage) {
      await domChannel.clearStorage({
        localStorage: true,
        sessionStorage: true,
        cookies: true,
        indexedDB: true,
      });
      return;
    }
    if (context) {
      await context.clearCookies().catch(() => {});
    }
    await page.evaluate(CLEAR_STORAGE_SCRIPT).catch(() => {});
  };

  const service: RawDriverService = {
    domChannel,

    beginFlow: () =>
      Effect.sync(() => {
        browserLogs.clear();
      }),

    dumpHierarchy: Effect.tryPromise({
      try: async (): Promise<RawHierarchy> => {
        const tree = await page.evaluate(DOM_HIERARCHY_WALK_SCRIPT);
        return JSON.stringify(tree);
      },
      catch: (e) =>
        new DriverError({ message: `Electron dumpHierarchy failed: ${formatError(e)}` }),
    }),

    tapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () => page.mouse.click(x, y),
        catch: (e) =>
          new DriverError({ message: `Electron tap failed at (${x}, ${y}): ${formatError(e)}` }),
      }),

    doubleTapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () => page.mouse.dblclick(x, y),
        catch: (e) =>
          new DriverError({
            message: `Electron doubleTap failed at (${x}, ${y}): ${formatError(e)}`,
          }),
      }),

    longPressAtCoordinate: (x, y, duration) =>
      Effect.tryPromise({
        try: async () => {
          await page.mouse.move(x, y);
          await page.mouse.down();
          await new Promise((r) => setTimeout(r, duration));
          await page.mouse.up();
        },
        catch: (e) => new DriverError({ message: `Electron longPress failed: ${formatError(e)}` }),
      }),

    swipe: (startX, startY, endX, endY, duration) =>
      Effect.tryPromise({
        try: async () => {
          await page.mouse.move(startX, startY);
          await page.mouse.wheel(startX - endX, startY - endY);
          await new Promise((r) => setTimeout(r, duration));
        },
        catch: (e) => new DriverError({ message: `Electron swipe failed: ${formatError(e)}` }),
      }),

    inputText: (text) =>
      Effect.tryPromise({
        try: () => page.keyboard.insertText(text),
        catch: (e) => new DriverError({ message: `Electron inputText failed: ${formatError(e)}` }),
      }),

    pressKey: (key) =>
      Effect.tryPromise({
        try: () => page.keyboard.press(key),
        catch: (e) => new DriverError({ message: `Electron pressKey failed: ${formatError(e)}` }),
      }),

    hideKeyboard: Effect.void,

    takeScreenshot: Effect.tryPromise({
      try: async () => new Uint8Array(await page.screenshot()),
      catch: (e) => new DriverError({ message: `Electron screenshot failed: ${formatError(e)}` }),
    }),

    getDeviceInfo: Effect.tryPromise({
      try: async () => {
        const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
        return {
          platform: "electron" as const,
          deviceId: resolvedCdpUrl ?? options.entry ?? options.executablePath ?? "electron",
          name: "Electron",
          isEmulator: false,
          screenWidth: viewport.width,
          screenHeight: viewport.height,
          driverType: "electron" as const,
        };
      },
      catch: (e) =>
        new DriverError({ message: `Electron getDeviceInfo failed: ${formatError(e)}` }),
    }),

    launchApp: (appRef, opts?: LaunchOptions) =>
      Effect.tryPromise({
        try: async () => {
          if (opts?.clearState) {
            await clearStorageAndCookies();
          }
          const targetUrl =
            opts?.deepLink ??
            options.url ??
            (appRef && (appRef.startsWith("http://") || appRef.startsWith("https://"))
              ? appRef
              : undefined);
          if (targetUrl) {
            await page.goto(targetUrl);
          }
        },
        catch: (e) => new DriverError({ message: `Electron launchApp failed: ${formatError(e)}` }),
      }),

    stopApp: () => Effect.void,

    killApp: () =>
      Effect.tryPromise({
        try: async () => {
          await domChannel?.disconnect().catch(() => {});
          if (electronApp) {
            await electronApp.close();
          } else if (cdpBrowser) {
            await cdpBrowser.close();
          }
        },
        catch: (e) => new DriverError({ message: `Electron killApp failed: ${formatError(e)}` }),
      }),

    clearAppState: () =>
      Effect.tryPromise({
        try: async () => {
          await clearStorageAndCookies();
        },
        catch: (e) =>
          new DriverError({ message: `Electron clearAppState failed: ${formatError(e)}` }),
      }),

    resetFast: () =>
      Effect.tryPromise({
        try: async () => {
          await clearStorageAndCookies();
          await page.reload();
        },
        catch: (e) => new DriverError({ message: `Electron resetFast failed: ${formatError(e)}` }),
      }),

    openLink: (url) =>
      Effect.tryPromise({
        try: async () => {
          await page.goto(url);
        },
        catch: (e) => new DriverError({ message: `Electron openLink failed: ${formatError(e)}` }),
      }),

    back: Effect.tryPromise({
      try: async () => {
        await page.goBack();
      },
      catch: (e) => new DriverError({ message: `Electron back failed: ${formatError(e)}` }),
    }),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      Effect.tryPromise({
        try: async () => {
          if (domChannel?.isConnected()) {
            return await domChannel.evaluate<T>(script, ...args);
          }
          if (typeof script === "function") {
            if (args.length === 0) {
              const zeroArgFn: () => T = script;
              return await page.evaluate<T>(zeroArgFn);
            }
            if (args.length === 1) {
              const oneArgFn: (arg: unknown) => T = script;
              return await page.evaluate<T, unknown>(oneArgFn, args[0]);
            }
            const serializedArgs = args.map((arg) => serializeEvaluateArg(arg)).join(", ");
            return await page.evaluate<T>(`(${script.toString()})(${serializedArgs})`);
          }
          return await page.evaluate<T>(script);
        },
        catch: (e) => new DriverError({ message: `Electron evaluate failed: ${formatError(e)}` }),
      }),

    mockNetwork: (matcher, response: BrowserMockResponse) =>
      Effect.tryPromise({
        try: async () => {
          if (!context?.route) throw new Error("No Electron BrowserContext available");
          await context.route(matcher, async (route) => {
            await route.fulfill({
              status: response.status ?? 200,
              ...ifDefined(response.headers, (defined) => ({ headers: defined })),
              ...ifDefined(response.contentType, (defined) => ({ contentType: defined })),
              ...(response.json !== undefined
                ? { json: response.json }
                : response.bodyBase64 !== undefined
                  ? { body: Buffer.from(response.bodyBase64, "base64") }
                  : { body: response.body ?? "" }),
            });
          });
          appliedRoutes.push({ matcher });
        },
        catch: (e) =>
          new DriverError({ message: `Electron mockNetwork failed: ${formatError(e)}` }),
      }),

    blockNetwork: (matcher) =>
      Effect.tryPromise({
        try: async () => {
          if (!context?.route) throw new Error("No Electron BrowserContext available");
          await context.route(matcher, async (route) => {
            await route.abort();
          });
          appliedRoutes.push({ matcher });
        },
        catch: (e) =>
          new DriverError({ message: `Electron blockNetwork failed: ${formatError(e)}` }),
      }),

    clearNetworkMocks: () =>
      Effect.tryPromise({
        try: async () => {
          const ctx = context;
          if (!ctx?.unroute) return;
          await Promise.all(
            appliedRoutes.map((entry) =>
              ctx.unroute ? ctx.unroute(entry.matcher).catch(() => {}) : Promise.resolve(),
            ),
          );
          appliedRoutes.length = 0;
        },
        catch: (e) =>
          new DriverError({ message: `Electron clearNetworkMocks failed: ${formatError(e)}` }),
      }),

    ...browserLogs.driver,
  };

  return service;
});
