import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { trackLiveProcess, untrackLiveProcess } from "../../core/live-processes.js";
import { allocateFreePort } from "../../core/port-allocator.js";
import { DriverError, formatError } from "../../errors.js";
import type { Element } from "../../schemas/element.js";
import type { Selector } from "../../schemas/selector.js";
import { defineDriverAdapter, type DriverAdapter } from "../adapter-registry.js";
import type { RawDriverService } from "../raw-driver.js";
import {
  generateONegativeToken,
  mapKeyToONegative,
  ONegativeClient,
  ONegativeProtocolError,
  type ONegativeEyeSeen,
} from "./client.js";
import { buildONegativeProfileReport } from "./profiler.js";
import { extractDoubledTestIds, parseONegativeTree } from "./tree.js";
import { acquireSharedXvfb, type SharedXvfbLease } from "./xvfb.js";

const execFileAsync = promisify(execFile);

export type ONegativePlatform = "linux" | "macos" | "ios" | "android";

export interface ONegativeDriverOptions {
  /** Target platform: `"linux"`, `"macos"`, `"ios"`, or `"android"`. */
  platform: ONegativePlatform;
  /** Compiled binary path (Linux executable, macOS `.app` bundle or binary). */
  appPath?: string;
  /** App bundle ID (macOS/iOS) or package name (Android). */
  appId?: string;
  /** Extra CLI args passed when launching the binary. */
  args?: string[];
  /** Working directory for launch. */
  cwd?: string;
  /** Extra environment variables for launch. */
  env?: Record<string, string>;
  /** Attach host (default `"127.0.0.1"`). */
  remoteHost?: string;
  /** Explicit test socket port (`ONEG_TEST`). When omitted, allocates a free port. */
  remotePort?: number;
  /** Explicit test socket token (min 16 chars). Auto-generated when omitted. */
  remoteToken?: string;
  /** Persistent or isolated `ONEG_DIR` data directory. Defaults to a disposable temp dir. */
  dataDir?: string;
  /** Default idle/reset timeout in ms (default 10000). */
  idleTimeoutMs?: number;
  /** Keep the running app alive across flows and call protocol `reset` in `beginFlow` (default true). */
  reuseRunningApp?: boolean;
  /** Run headless on Linux via shared `Xvfb` (default true). */
  headless?: boolean;
  /** Control shared `Xvfb`: `"auto"` (default), `true`, or `false`. */
  xvfb?: boolean | "auto";
  /** Window / Xvfb viewport dimensions (default 1280x820). */
  viewport?: { width: number; height: number };
  /** Explicit Android device serial (`adb -s`). */
  androidSerial?: string;
  /** Explicit iOS Simulator UDID. */
  iosUdid?: string;
  /** Launch & `hello` timeout in ms (default 20000). */
  launchTimeoutMs?: number;
  /** Start O-negative's `pictures` frame metering immediately after connect/reset. */
  enableProfiling?: boolean;
}

function parseOnegEnvSpec(raw: string | undefined): { port: number; token: string } | null {
  if (!raw) return null;
  const gap = raw.indexOf(" ");
  if (gap <= 0) return null;
  const port = Number.parseInt(raw.slice(0, gap), 10);
  const token = raw.slice(gap + 1).trim();
  if (!Number.isInteger(port) || port <= 0 || token.length < 16) return null;
  return { port, token };
}

function resolveMacOSExecutable(appPath: string): string {
  if (!appPath.endsWith(".app")) return appPath;
  const macOsDir = join(appPath, "Contents", "MacOS");
  if (!existsSync(macOsDir)) return appPath;
  const entries = readdirSync(macOsDir);
  const first = entries[0];
  return first ? join(macOsDir, first) : appPath;
}

function findMatchingElementInTree(root: Element, selector: Selector): Element | null {
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    const matches =
      typeof selector === "string"
        ? node.id === selector || node.text === selector
        : "testID" in selector
          ? node.id === selector.testID
          : "text" in selector && typeof selector.text === "string"
            ? node.text === selector.text || Boolean(node.text?.includes(selector.text))
            : "accessibilityLabel" in selector
              ? node.accessibilityLabel === selector.accessibilityLabel
              : false;
    if (matches && node.id !== "oneg-root") return node;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return null;
}

function extractSimpleName(selector: Selector): string | null {
  if (typeof selector === "string") return selector;
  if ("testID" in selector) return selector.testID;
  if ("text" in selector && typeof selector.text === "string") return selector.text;
  return null;
}

async function stopChildGracefully(child: ChildProcess): Promise<void> {
  untrackLiveProcess(child);
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      resolve();
    }, 1_500);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function toDriverError(label: string, error: unknown): DriverError {
  if (error instanceof ONegativeProtocolError) {
    const hint =
      error.names.length > 0 ? ` (available: ${error.names.slice(0, 12).join(", ")})` : "";
    return new DriverError({ message: `O-negative ${label} failed: ${error.message}${hint}` });
  }
  return new DriverError({ message: `O-negative ${label} failed: ${formatError(error)}` });
}

function onegEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) => toDriverError(label, error),
  });
}

function shouldAcquireXvfb(options: ONegativeDriverOptions): boolean {
  if (options.platform !== "linux") return false;
  if (options.xvfb === true) return true;
  if (options.xvfb === false) return false;
  if (options.headless === false) return false;
  return !process.env["DISPLAY"] && !process.env["WAYLAND_DISPLAY"];
}

async function captureX11FallbackPng(
  display: string | undefined,
  outPath: string,
): Promise<boolean> {
  if (!display) return false;
  try {
    await execFileAsync("import", ["-window", "root", outPath], {
      env: { ...process.env, DISPLAY: display },
      timeout: 5_000,
    });
    return existsSync(outPath);
  } catch {
    return false;
  }
}

/**
 * Create a native Spana `RawDriverService` speaking O-negative protocol v1
 * (`ONEG_TEST="<port> <token>"` over persistent loopback TCP JSON-lines).
 *
 * Works across Blood/O-negative apps on Linux, macOS, iOS Simulator, and Android,
 * reusing the live process across flows via protocol `reset` for sub-10ms state isolation.
 */
export function createONegativeDriver(
  options: ONegativeDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const host = options.remoteHost ?? "127.0.0.1";
    const idleTimeoutMs = options.idleTimeoutMs ?? 10_000;
    const reuseRunningApp = options.reuseRunningApp !== false;
    const launchTimeoutMs = options.launchTimeoutMs ?? 20_000;
    const viewport = options.viewport ?? { width: 1280, height: 820 };

    let client: ONegativeClient | null = null;
    let child: ChildProcess | null = null;
    let xvfbLease: SharedXvfbLease | null = null;
    let activeDisplay: string | undefined = process.env["DISPLAY"];
    let ownedDataDir: string | null = null;
    let activePort = options.remotePort ?? 0;
    let activeToken = options.remoteToken ?? "";
    let hasRunFlow = false;
    let startedAtMs = Date.now();
    let lastWidth = viewport.width;
    let lastHeight = viewport.height;
    let lastSeenSince = 0;
    let doubledWarnings: string[] = [];
    const stderrTail: string[] = [];
    let androidForwardedPort: number | null = null;

    const adbBaseArgs = () => (options.androidSerial ? ["-s", options.androidSerial] : []);

    const cleanupResources = async () => {
      const c = client;
      client = null;
      if (c) {
        await c.unwatch().catch(() => {});
        c.close();
      }
      if (androidForwardedPort !== null) {
        await execFileAsync(
          "adb",
          [...adbBaseArgs(), "forward", "--remove", `tcp:${androidForwardedPort}`],
          { timeout: 5_000 },
        ).catch(() => {});
        androidForwardedPort = null;
      }
      if (child) {
        const proc = child;
        child = null;
        await stopChildGracefully(proc);
      }
      if (xvfbLease) {
        const lease = xvfbLease;
        xvfbLease = null;
        await lease.release();
      }
      if (ownedDataDir) {
        const dir = ownedDataDir;
        ownedDataDir = null;
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
      hasRunFlow = false;
    };

    const ensureDataDir = (): string => {
      if (options.dataDir) {
        mkdirSync(options.dataDir, { recursive: true });
        return options.dataDir;
      }
      if (!ownedDataDir) {
        ownedDataDir = mkdtempSync(join(tmpdir(), "spana-oneg-"));
      }
      return ownedDataDir;
    };

    const ensurePortAndToken = async (attachOnly: boolean) => {
      const envSpec = parseOnegEnvSpec(process.env["ONEG_TEST"]);
      if (options.remotePort && options.remoteToken) {
        activePort = options.remotePort;
        activeToken = options.remoteToken;
        return;
      }
      if (attachOnly && envSpec) {
        activePort = envSpec.port;
        activeToken = envSpec.token;
        return;
      }
      activePort = options.remotePort ?? (await allocateFreePort(47800, 128, host));
      activeToken = options.remoteToken ?? generateONegativeToken();
    };

    const launchDesktopBinary = async (binaryPath: string) => {
      const dataDir = ensureDataDir();
      if (shouldAcquireXvfb(options)) {
        xvfbLease = await acquireSharedXvfb(viewport);
        activeDisplay = xvfbLease.display;
      }
      stderrTail.length = 0;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...options.env,
        ONEG_TEST: `${activePort} ${activeToken}`,
        ONEG_DIR: dataDir,
        ...(activeDisplay ? { DISPLAY: activeDisplay } : {}),
      };
      const spawned = spawn(binaryPath, options.args ?? [], {
        cwd: options.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = spawned;
      trackLiveProcess(spawned);
      spawned.stderr?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          stderrTail.push(trimmed);
          if (stderrTail.length > 40) stderrTail.shift();
          if (trimmed.includes("ONEG: TWO ELEMENTS HAVE ONE NAME")) {
            doubledWarnings.push(trimmed);
          }
        }
      });
      spawned.once("exit", () => {
        untrackLiveProcess(spawned);
      });
    };

    const launchIosSimulator = async (bundleId: string) => {
      const udid = options.iosUdid ?? "booted";
      const { stdout } = await execFileAsync(
        "xcrun",
        ["simctl", "get_app_container", udid, bundleId, "data"],
        { timeout: 10_000 },
      );
      const dataContainer = stdout.trim();
      const supportDir = join(dataContainer, "Library", "Application Support");
      mkdirSync(supportDir, { recursive: true });
      const startFile = join(supportDir, "oneg_test_start");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(startFile, `${activePort} ${activeToken}\n`, "utf8");
      await execFileAsync("xcrun", ["simctl", "launch", udid, bundleId], { timeout: 15_000 });
    };

    const launchAndroidApp = async (packageName: string) => {
      const spec = `${activePort} ${activeToken}`;
      await execFileAsync(
        "adb",
        [
          ...adbBaseArgs(),
          "shell",
          `run-as ${packageName} sh -c 'mkdir -p files && printf "%s\\n" "${spec}" > files/oneg_test_start'`,
        ],
        { timeout: 10_000 },
      );
      await execFileAsync(
        "adb",
        [...adbBaseArgs(), "forward", `tcp:${activePort}`, `tcp:${activePort}`],
        { timeout: 10_000 },
      );
      androidForwardedPort = activePort;
      await execFileAsync(
        "adb",
        [
          ...adbBaseArgs(),
          "shell",
          "monkey",
          "-p",
          packageName,
          "-c",
          "android.intent.category.LAUNCHER",
          "1",
        ],
        { timeout: 15_000 },
      );
    };

    const connectClient = async (target?: string) => {
      if (client) return client;
      const attachOnly =
        !options.appPath &&
        !(options.appId && (options.platform === "ios" || options.platform === "android"));
      await ensurePortAndToken(attachOnly);

      if (!attachOnly) {
        if (options.platform === "linux" && options.appPath) {
          await launchDesktopBinary(options.appPath);
        } else if (options.platform === "macos" && options.appPath) {
          await launchDesktopBinary(resolveMacOSExecutable(options.appPath));
        } else if (options.platform === "ios") {
          const bundleId = options.appId ?? target;
          if (!bundleId) throw new Error("iOS O-negative driver requires `bundleId`");
          await launchIosSimulator(bundleId);
        } else if (options.platform === "android") {
          const pkg = options.appId ?? target;
          if (!pkg) throw new Error("Android O-negative driver requires `packageName`");
          await launchAndroidApp(pkg);
        }
      }

      const nextClient = new ONegativeClient({
        host,
        port: activePort,
        token: activeToken,
        connectTimeoutMs: launchTimeoutMs,
        requestTimeoutMs: Math.max(15_000, idleTimeoutMs + 5_000),
      });
      try {
        await nextClient.waitUntilReady(launchTimeoutMs);
      } catch (err) {
        nextClient.close();
        const detail =
          stderrTail.length > 0 ? `\nstderr: ${stderrTail.slice(-10).join(" | ")}` : "";
        throw new Error(`${formatError(err)}${detail}`, { cause: err });
      }
      client = nextClient;
      startedAtMs = Date.now();
      return nextClient;
    };

    const requireClient = async (): Promise<ONegativeClient> => {
      if (!client) return connectClient(options.appId ?? options.appPath);
      return client;
    };

    const capturePng = async (): Promise<Uint8Array> => {
      const c = await requireClient();
      const tmpPath = join(
        tmpdir(),
        `spana-oneg-shot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
      );
      try {
        try {
          await c.shot(tmpPath);
        } catch (err) {
          // Real window hosts without offscreen readback return NO_SHOT; fall back to X11 root capture on Linux Xvfb.
          if (
            options.platform === "linux" &&
            (await captureX11FallbackPng(activeDisplay, tmpPath))
          ) {
            return new Uint8Array(readFileSync(tmpPath));
          }
          throw err;
        }
        return new Uint8Array(readFileSync(tmpPath));
      } finally {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // ignore temp cleanup failure
        }
      }
    };

    const service: RawDriverService = {
      beginFlow: () =>
        onegEffect("beginFlow", async () => {
          doubledWarnings = [];
          if (client && reuseRunningApp && hasRunFlow) {
            await client.reset(idleTimeoutMs);
          }
          if (client && options.enableProfiling) {
            const warmup = await client.pictures(0);
            lastSeenSince = warmup.shots.at(-1)?.n ?? lastSeenSince;
          }
          hasRunFlow = true;
        }),

      getDriverLogs: () => Effect.sync(() => [...doubledWarnings, ...stderrTail]),

      launchApp: (target, launchOpts) =>
        onegEffect("launchApp", async () => {
          if (client && reuseRunningApp && !launchOpts?.clearState) {
            if (launchOpts?.deepLink) {
              await client.link(launchOpts.deepLink);
            }
            return;
          }
          if (client && launchOpts?.clearState) {
            await client.reset(idleTimeoutMs);
            if (launchOpts.deepLink) await client.link(launchOpts.deepLink);
            return;
          }
          const c = await connectClient(target);
          if (launchOpts?.deepLink) {
            await c.link(launchOpts.deepLink);
          }
        }),

      stopApp: () =>
        onegEffect("stopApp", async () => {
          if (!reuseRunningApp) {
            await cleanupResources();
          }
        }),

      killApp: () => onegEffect("killApp", cleanupResources),

      clearAppState: () =>
        onegEffect("clearAppState", async () => {
          const c = await requireClient();
          await c.reset(idleTimeoutMs);
        }),

      dumpHierarchy: onegEffect("dumpHierarchy", async () => {
        const c = await requireClient();
        const raw = await c.treeRaw();
        const doubled = extractDoubledTestIds(raw);
        if (doubled.length > 0) {
          doubledWarnings.push(`ONEG: TWO ELEMENTS HAVE ONE NAME: ${doubled.join(", ")}`);
        }
        return raw;
      }),

      findNativeElement: (selector) =>
        onegEffect("findNativeElement", async () => {
          const c = await requireClient();
          const raw = await c.treeRaw();
          const parsed = parseONegativeTree(raw);
          lastWidth = parsed.bounds.width || lastWidth;
          lastHeight = parsed.bounds.height || lastHeight;
          return findMatchingElementInTree(parsed, selector);
        }),

      tapAtCoordinate: (x, y) =>
        onegEffect("tap", async () => {
          const c = await requireClient();
          await c.tap({ x, y, times: 1 });
        }),

      doubleTapAtCoordinate: (x, y) =>
        onegEffect("doubleTap", async () => {
          const c = await requireClient();
          await c.tap({ x, y, times: 2 });
        }),

      longPressAtCoordinate: (x, y, duration) =>
        onegEffect("hold", async () => {
          const c = await requireClient();
          await c.hold({ x, y, ms: Math.max(100, duration) });
        }),

      swipe: (startX, startY, endX, endY, duration) =>
        onegEffect("swipe", async () => {
          const c = await requireClient();
          await c.swipe({
            x: startX,
            y: startY,
            to_x: endX,
            to_y: endY,
            ms: Math.max(1, duration || 200),
          });
        }),

      scrollToElement: (selector, timeoutMs) =>
        onegEffect("reach", async () => {
          const name = extractSimpleName(selector);
          if (!name) return false;
          const c = await requireClient();
          try {
            await c.reach(name, timeoutMs ?? idleTimeoutMs);
            return true;
          } catch (err) {
            if (err instanceof ONegativeProtocolError) return false;
            throw err;
          }
        }),

      waitForNativeIdle: (timeoutMs) =>
        onegEffect("idle", async () => {
          const c = await requireClient();
          await c.idle(timeoutMs ?? idleTimeoutMs);
        }),

      inputText: (text) =>
        onegEffect("type", async () => {
          const c = await requireClient();
          await c.type(text);
        }),

      replaceFocusedText: (text) =>
        onegEffect("replaceFocusedText", async () => {
          const c = await requireClient();
          await c.clear();
          if (text.length > 0) await c.type(text);
        }),

      pressKey: (key) =>
        onegEffect("key", async () => {
          const c = await requireClient();
          const mapped = mapKeyToONegative(key, options.platform);
          await c.key(mapped.text, mapped.mods);
        }),

      hideKeyboard: Effect.void,

      evaluate: () =>
        Effect.fail(
          new DriverError({
            message: "O-negative native apps do not expose JavaScript evaluate().",
          }),
        ),

      back: onegEffect("back", async () => {
        const c = await requireClient();
        await c.back();
      }),

      openLink: (url) =>
        onegEffect("link", async () => {
          const c = await requireClient();
          await c.link(url);
        }),

      setEmulation: (emulation) =>
        onegEffect("dark", async () => {
          if (emulation.colorScheme === "dark" || emulation.colorScheme === "light") {
            const c = await requireClient();
            await c.dark(emulation.colorScheme === "dark");
          }
        }),

      setAccessibilitySight: (sight) =>
        onegEffect("sight", async () => {
          const c = await requireClient();
          await c.sight(sight);
        }),

      takeScreenshot: onegEffect("shot", capturePng),

      takeFastFrame: () => onegEffect("fastFrame", capturePng),

      startNativeFrameProfile: () =>
        onegEffect("pictures-start", async () => {
          const c = await requireClient();
          const warmup = await c.pictures(0);
          lastSeenSince = warmup.shots.at(-1)?.n ?? 0;
        }),

      getNativeFrameProfile: () =>
        onegEffect("pictures", async () => {
          const c = await requireClient();
          const seen: ONegativeEyeSeen = await c.pictures(lastSeenSince);
          if (seen.shots.length > 0) {
            const last = seen.shots.at(-1);
            if (last) lastSeenSince = Math.max(lastSeenSince, last.n);
          }
          return buildONegativeProfileReport(
            seen,
            options.platform,
            startedAtMs,
            Math.max(1, Date.now() - startedAtMs),
          );
        }),

      getDeviceInfo: Effect.sync(() => ({
        platform: options.platform,
        deviceId: options.appPath ?? options.appId ?? `${options.platform}:${activePort}`,
        name: `O-negative (${options.platform})`,
        isEmulator: options.platform === "linux",
        screenWidth: lastWidth,
        screenHeight: lastHeight,
        driverType: "o-negative" as const,
      })),
    };

    return service;
  }).pipe(Effect.withSpan("Spana.createONegativeDriver"));
}

/**
 * Pluggable `DriverAdapter` for Blood / O-negative apps across Linux, macOS, iOS, and Android.
 */
export function createONegativeDriverAdapter(
  defaults: Partial<ONegativeDriverOptions> = {},
): DriverAdapter<Partial<ONegativeDriverOptions>> {
  return defineDriverAdapter<Partial<ONegativeDriverOptions>>({
    name: "o-negative",
    platforms: ["linux", "macos", "ios", "android"],
    engines: ["o-negative"],
    description: "Native Blood / O-negative protocol v1 driver over persistent TCP JSON-lines",
    async create(ctx) {
      const targetPlatform: ONegativePlatform =
        ctx.platform === "macos" || ctx.platform === "ios" || ctx.platform === "android"
          ? ctx.platform
          : "linux";
      const driver = await Effect.runPromise(
        createONegativeDriver({
          platform: targetPlatform,
          ...defaults,
          ...ctx.options,
          appPath: ctx.options?.appPath ?? defaults.appPath ?? ctx.resolvePath(ctx.appId),
        }),
      );
      return {
        driver,
        parseHierarchy: parseONegativeTree,
        cleanup: async () => {
          await Effect.runPromise(driver.killApp(ctx.appId)).catch(() => {});
        },
        metadata: { engine: "o-negative", platform: targetPlatform },
      };
    },
  });
}
