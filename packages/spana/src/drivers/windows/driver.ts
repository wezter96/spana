import { ifDefined } from "../../core/compact.js";
import { execFile } from "node:child_process";
import { Effect } from "effect";
import type {
  BatchRunResponse,
  BatchStepOp,
  BatchStepResult,
  DomChannel,
} from "../../channels/dom-channel.js";
import { DriverError, formatError } from "../../errors.js";
import { spawnWindowsUiaDaemon, type WindowsUiaDaemonClient } from "./uia-daemon.js";
import { W3CDesktopClient, type DesktopFetchFn } from "../common/w3c-desktop.js";
import type { RawDriverService } from "../raw-driver.js";
import { buildWindowsUIADumpScript, parseWindowsUIATree } from "./uia-tree.js";

export type WindowsCommandRunner = (
  file: string,
  args: string[],
  timeoutMs?: number,
) => Promise<string>;

export interface WindowsDriverOptions {
  /** Path to a Windows executable (`.exe`). */
  appPath?: string;
  /** UWP / MSIX Application User Model ID or AppId. */
  appId?: string;
  /** Target window title filter for UI Automation attachment. */
  windowTitle?: string;
  /**
   * Driver engine: `"auto"` (uses persistent PowerShell UIA daemon when available),
   * `"daemon"` (requires persistent UIA daemon), `"uia"` (per-call PowerShell), or `"winappdriver"`.
   */
  engine?: "auto" | "daemon" | "uia" | "winappdriver";
  /** Injectable persistent UIA daemon client for tests. */
  uiaDaemon?: WindowsUiaDaemonClient;
  /** WinAppDriver server URL when `engine: "winappdriver"`. */
  appiumUrl?: string;
  /** PowerShell binary name (defaults to `"powershell.exe"` on win32, `"pwsh"` otherwise). */
  shellBinary?: string;
  /** Optional DOM channel (e.g. `spana-bridge`). */
  domChannel?: DomChannel;
  /** Injectable command runner for unit tests. */
  runner?: WindowsCommandRunner;
  /** Injectable `fetch` for `winappdriver` unit tests. */
  fetchFn?: DesktopFetchFn;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_SCREEN = { width: 1920, height: 1080 };

const SENDKEYS_MAP = new Map<string, string>([
  ["enter", "{ENTER}"],
  ["return", "{ENTER}"],
  ["tab", "{TAB}"],
  ["space", " "],
  ["backspace", "{BACKSPACE}"],
  ["delete", "{DELETE}"],
  ["escape", "{ESC}"],
  ["esc", "{ESC}"],
  ["left", "{LEFT}"],
  ["arrowleft", "{LEFT}"],
  ["right", "{RIGHT}"],
  ["arrowright", "{RIGHT}"],
  ["up", "{UP}"],
  ["arrowup", "{UP}"],
  ["down", "{DOWN}"],
  ["arrowdown", "{DOWN}"],
]);

const W3C_KEYS = new Map<string, string>([
  ["enter", "\uE007"],
  ["return", "\uE006"],
  ["tab", "\uE004"],
  ["backspace", "\uE003"],
  ["delete", "\uE017"],
  ["escape", "\uE00C"],
  ["esc", "\uE00C"],
  ["left", "\uE012"],
  ["arrowleft", "\uE012"],
  ["up", "\uE013"],
  ["arrowup", "\uE013"],
  ["right", "\uE014"],
  ["arrowright", "\uE014"],
  ["down", "\uE015"],
  ["arrowdown", "\uE015"],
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

function finiteGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("Windows gesture coordinates and durations must be finite");
  }
  return value;
}

function winEffect<A>(label: string, fn: () => Promise<A>): Effect.Effect<A, DriverError> {
  return Effect.tryPromise({
    try: fn,
    catch: (e) => new DriverError({ message: `Windows ${label} failed: ${formatError(e)}` }),
  });
}

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function escapeSendKeys(text: string): string {
  return text.replaceAll(/([+^%~(){}[\]])/g, "{$1}");
}

function buildMouseClickScript(x: number, y: number, clicks = 1): string {
  const rx = Math.round(x);
  const ry = Math.round(y);
  return [
    `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class SpanaMouse { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, System.UIntPtr e); }'`,
    `[SpanaMouse]::SetCursorPos(${rx}, ${ry}) | Out-Null`,
    `for ($i = 0; $i -lt ${clicks}; $i++) {`,
    `  [SpanaMouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)`,
    `  [SpanaMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)`,
    `}`,
  ].join("\n");
}

function buildInvokeOrClickScript(x: number, y: number): string {
  const rx = Math.round(x);
  const ry = Math.round(y);
  return [
    `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes`,
    `$pt = New-Object System.Windows.Point(${rx}, ${ry})`,
    `$el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)`,
    `$invoked = $false`,
    `if ($el) { try { $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); if ($p) { $p.Invoke(); $invoked = $true } } catch {} }`,
    `if (-not $invoked) {`,
    buildMouseClickScript(rx, ry, 1),
    `}`,
  ].join("\n");
}

function buildSetValueOrSendKeysScript(text: string): string {
  const escaped = psSingleQuote(text);
  const sendKeysEscaped = psSingleQuote(escapeSendKeys(text));
  return [
    `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms`,
    `$el = [System.Windows.Automation.AutomationElement]::FocusedElement`,
    `$set = $false`,
    `if ($el) { try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); if ($vp) { $vp.SetValue(${escaped}); $set = $true } } catch {} }`,
    `if (-not $set) { [System.Windows.Forms.SendKeys]::SendWait(${sendKeysEscaped}) }`,
  ].join("\n");
}

function buildScreenshotScript(): string {
  return [
    `Add-Type -AssemblyName System.Drawing,System.Windows.Forms`,
    `$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds`,
    `$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height`,
    `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
    `$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)`,
    `$ms = New-Object System.IO.MemoryStream`,
    `$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)`,
    `$g.Dispose(); $bmp.Dispose()`,
    `[Convert]::ToBase64String($ms.ToArray())`,
  ].join("\n");
}

function buildWindowsDriverService(
  options: WindowsDriverOptions,
  w3c: W3CDesktopClient | undefined,
  uiaDaemon: WindowsUiaDaemonClient | undefined,
): RawDriverService {
  const run = options.runner ?? defaultExecRunner;
  const shellBinary =
    options.shellBinary ?? (process.platform === "win32" ? "powershell.exe" : "pwsh");
  const { domChannel } = options;
  let currentTarget = options.appPath ?? options.appId ?? options.windowTitle ?? "windows-desktop";
  let screenSize = { ...DEFAULT_SCREEN };

  const runPs = (script: string) =>
    run(shellBinary, ["-NoProfile", "-NonInteractive", "-Command", script]);

  return {
    ...(domChannel ? { domChannel } : {}),

    getDeviceInfo: Effect.sync(() => ({
      platform: "windows" as const,
      deviceId: options.appId ?? options.windowTitle ?? "windows-local",
      name: options.windowTitle ?? options.appId ?? "Windows Desktop",
      isEmulator: false,
      screenWidth: screenSize.width,
      screenHeight: screenSize.height,
      driverType: w3c ? ("winappdriver" as const) : ("windows-uia" as const),
    })),

    dumpHierarchy: winEffect("dumpHierarchy", async () => {
      if (w3c) return w3c.getSource();
      const raw = await runPs(
        buildWindowsUIADumpScript({
          ...ifDefined(options.windowTitle, (value) => ({ windowTitle: value })),
        }),
      );
      const parsed = parseWindowsUIATree(raw);
      if (parsed.bounds.width > 0 && parsed.bounds.height > 0) {
        screenSize = { width: parsed.bounds.width, height: parsed.bounds.height };
      }
      return raw;
    }),

    takeScreenshot: winEffect("takeScreenshot", async () => {
      if (w3c) return w3c.takeScreenshot();
      if (uiaDaemon) {
        const res = await uiaDaemon.request<{ pngBase64: string }>({ op: "screenshot" });
        return Buffer.from(res.pngBase64, "base64");
      }
      const b64 = (await runPs(buildScreenshotScript())).trim();
      return Buffer.from(b64, "base64");
    }),

    tapAtCoordinate: (x, y) =>
      winEffect("tap", () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        return w3c
          ? w3c.tap(x, y)
          : uiaDaemon
            ? uiaDaemon.request({ op: "tap", x, y, clicks: 1 }).then(() => undefined)
            : runPs(buildInvokeOrClickScript(x, y)).then(() => undefined);
      }),

    doubleTapAtCoordinate: (x, y) =>
      winEffect("doubleTap", () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        return w3c
          ? w3c.doubleTap(x, y)
          : uiaDaemon
            ? uiaDaemon.request({ op: "tap", x, y, clicks: 2 }).then(() => undefined)
            : runPs(buildMouseClickScript(x, y, 2)).then(() => undefined);
      }),

    runBatch: uiaDaemon
      ? (ops: readonly BatchStepOp[]) =>
          winEffect("runBatch", async (): Promise<BatchRunResponse> => {
            const mapped = ops.map((op) => {
              if (op.op === "pressKey") {
                return {
                  op: "key",
                  key: SENDKEYS_MAP.get(op.key.toLowerCase()) ?? escapeSendKeys(op.key),
                };
              }
              return { op: op.op, ...(op.op === "fill" ? { text: op.text } : {}) };
            });
            const res = await uiaDaemon.request<{
              ok: boolean;
              failedIndex?: number;
              error?: string;
              steps?: BatchStepResult[];
            }>({ op: "batch", ops: mapped });
            return {
              ok: res.ok,
              ...ifDefined(res.failedIndex, (defined) => ({ failedIndex: defined })),
              ...ifDefined(res.error, (defined) => ({ error: defined })),
              steps: Array.isArray(res.steps) ? res.steps : [],
            };
          })
      : undefined,

    longPressAtCoordinate: (x, y, durationMs) =>
      winEffect("longPress", async () => {
        finiteGestureValue(x);
        finiteGestureValue(y);
        finiteGestureValue(durationMs);
        if (w3c) {
          await w3c.longPress(x, y, durationMs);
          return;
        }
        const rx = Math.round(x);
        const ry = Math.round(y);
        const ms = Math.max(50, Math.round(durationMs));
        await runPs(
          [
            `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class SpanaMouse { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, System.UIntPtr e); }'`,
            `[SpanaMouse]::SetCursorPos(${rx}, ${ry}) | Out-Null`,
            `[SpanaMouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)`,
            `Start-Sleep -Milliseconds ${ms}`,
            `[SpanaMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)`,
          ].join("\n"),
        );
      }),

    swipe: (sx, sy, ex, ey, durationMs) =>
      winEffect("swipe", async () => {
        finiteGestureValue(sx);
        finiteGestureValue(sy);
        finiteGestureValue(ex);
        finiteGestureValue(ey);
        finiteGestureValue(durationMs);
        if (w3c) {
          await w3c.swipe(sx, sy, ex, ey, durationMs);
          return;
        }
        const steps = Math.max(2, Math.min(20, Math.round(durationMs / 25)));
        const sleepMs = Math.max(5, Math.round(durationMs / steps));
        await runPs(
          [
            `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class SpanaMouse { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, System.UIntPtr e); }'`,
            `[SpanaMouse]::SetCursorPos(${Math.round(sx)}, ${Math.round(sy)}) | Out-Null`,
            `[SpanaMouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)`,
            `for ($i = 1; $i -le ${steps}; $i++) {`,
            `  $t = $i / ${steps};`,
            `  $cx = [int](${Math.round(sx)} + (${Math.round(ex - sx)}) * $t);`,
            `  $cy = [int](${Math.round(sy)} + (${Math.round(ey - sy)}) * $t);`,
            `  [SpanaMouse]::SetCursorPos($cx, $cy) | Out-Null; Start-Sleep -Milliseconds ${sleepMs}`,
            `}`,
            `[SpanaMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)`,
          ].join("\n"),
        );
      }),

    inputText: (text) =>
      winEffect("inputText", async () => {
        if (w3c) {
          await w3c.sendKeys(text);
          return;
        }
        await runPs(buildSetValueOrSendKeysScript(text));
      }),

    pressKey: (key) =>
      winEffect("pressKey", async () => {
        const lower = key.toLowerCase();
        if (w3c) {
          await w3c.pressKey(W3C_KEYS.get(lower) ?? key);
          return;
        }
        const mapped = SENDKEYS_MAP.get(lower) ?? escapeSendKeys(key);
        await runPs(
          `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${psSingleQuote(mapped)})`,
        );
      }),

    hideKeyboard: Effect.void,

    launchApp: (appId) =>
      winEffect("launchApp", async () => {
        if (appId) currentTarget = appId;
        if (w3c) {
          await w3c.ensureSession();
          return;
        }
        const launchTarget = options.appPath ?? appId ?? options.appId ?? currentTarget;
        await runPs(`Start-Process -FilePath ${psSingleQuote(launchTarget)}`);
      }),

    stopApp: (appId) =>
      winEffect("stopApp", async () => {
        const target = appId || options.windowTitle || currentTarget;
        if (w3c) {
          await w3c.deleteSession();
          return;
        }
        const processName =
          target
            .replace(/\.exe$/i, "")
            .split(/[/\\]/)
            .pop() ?? target;
        await runPs(
          `Stop-Process -Name ${psSingleQuote(processName)} -ErrorAction SilentlyContinue`,
        );
      }),

    killApp: (appId) =>
      winEffect("killApp", async () => {
        if (!appId) {
          await w3c?.deleteSession();
          await uiaDaemon?.close();
          await domChannel?.disconnect().catch(() => undefined);
          return;
        }
        if (w3c) {
          await w3c.deleteSession();
          return;
        }
        const processName =
          appId
            .replace(/\.exe$/i, "")
            .split(/[/\\]/)
            .pop() ?? appId;
        await runPs(
          `Stop-Process -Name ${psSingleQuote(processName)} -Force -ErrorAction SilentlyContinue`,
        );
      }),

    clearAppState: () => Effect.void,

    openLink: (url) =>
      winEffect("openLink", async () => {
        await runPs(`Start-Process ${psSingleQuote(url)}`);
      }),

    back: winEffect("back", async () => {
      if (w3c) {
        await w3c.pressKey("\uE00C");
        return;
      }
      await runPs(
        `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('%{LEFT}')`,
      );
    }),

    evaluate: <T = unknown>(script: string | ((...args: unknown[]) => T), ...args: unknown[]) =>
      winEffect("evaluate", async () => {
        if (!domChannel?.isConnected()) {
          throw new Error("Windows evaluate() requires an attached spana-bridge DOM channel");
        }
        return domChannel.evaluate<T>(script, ...args);
      }),
  };
}

/**
 * Create a native Windows UI Automation driver backed by PowerShell `System.Windows.Automation`
 * with optional W3C WinAppDriver fallback (`engine: "winappdriver"` + `appiumUrl`).
 */
export function createWindowsDriver(
  options: WindowsDriverOptions = {},
): Effect.Effect<RawDriverService, DriverError> {
  return Effect.sync(() => {
    const useW3c = options.engine === "winappdriver" && Boolean(options.appiumUrl);
    const w3c =
      useW3c && options.appiumUrl
        ? new W3CDesktopClient({
            baseUrl: options.appiumUrl,
            capabilities: {
              platformName: "Windows",
              app: options.appPath ?? options.appId ?? "Root",
            },
            fetchFn: options.fetchFn,
          })
        : undefined;
    let daemon = options.uiaDaemon;
    if (
      !daemon &&
      !w3c &&
      !options.runner &&
      (options.engine === "daemon" || (options.engine === "auto" && process.platform === "win32"))
    ) {
      daemon = spawnWindowsUiaDaemon(options.shellBinary);
    }
    return buildWindowsDriverService(options, w3c, daemon);
  }).pipe(Effect.withSpan("Spana.createWindowsDriver"));
}
