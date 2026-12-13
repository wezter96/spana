import { ifTruthy } from "../core/compact.js";
import type { FailureCategory, FlowError } from "./types.js";
import { extractCodeFrame } from "./code-frame.js";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";

const TAG_KEY = "_tag";
const FIBER_FAILURE_CAUSE_SYMBOL = Symbol.for("effect/Runtime/FiberFailure/Cause");

function toTaggedLike(obj: object): TaggedLike {
  const get = (key: string): unknown => Reflect.get(obj, key);
  return {
    [TAG_KEY]: asOptString(get(TAG_KEY)),
    message: asOptString(get("message")),
    selector: get("selector"),
    timeoutMs: asOptNumber(get("timeoutMs")),
    expected: asOptString(get("expected")),
    actual: asOptString(get("actual")),
    deviceId: asOptString(get("deviceId")),
    appId: asOptString(get("appId")),
    command: asOptString(get("command")),
    platform: asOptString(get("platform")),
  };
}

function unwrapTaggedError(error: unknown): TaggedLike {
  if (!error || typeof error !== "object") return {};
  if (typeof Reflect.get(error, TAG_KEY) === "string") {
    return toTaggedLike(error);
  }
  const cause: unknown = Reflect.get(error, FIBER_FAILURE_CAUSE_SYMBOL);
  if (cause && typeof cause === "object") {
    const inner: unknown = Reflect.get(cause, "error") ?? Reflect.get(cause, "defect");
    if (inner && typeof inner === "object" && typeof Reflect.get(inner, TAG_KEY) === "string") {
      return toTaggedLike(inner);
    }
  }
  return toTaggedLike(error);
}

interface TaggedLike {
  [TAG_KEY]?: string;
  message?: string;
  selector?: unknown;
  timeoutMs?: number;
  expected?: string;
  actual?: string;
  deviceId?: string;
  appId?: string;
  command?: string;
  platform?: string;
}

function selectorHint(selector: unknown): string {
  if (isRecord(selector)) {
    const testID = asOptString(selector["testID"]);
    if (testID !== undefined) return `testID="${testID}"`;
    const text = asOptString(selector["text"]);
    if (text !== undefined) return `text="${text}"`;
    const accessibilityLabel = asOptString(selector["accessibilityLabel"]);
    if (accessibilityLabel !== undefined) return `accessibilityLabel="${accessibilityLabel}"`;
  }
  return JSON.stringify(selector);
}

function categorizeElementFailure(message: string): FailureCategory {
  const lower = message.toLowerCase();
  if (lower.includes("not visible") || lower.includes("visible=false")) {
    return "element-not-visible";
  }
  if (lower.includes("off-screen") || lower.includes("zero size")) {
    return "element-off-screen";
  }
  if (lower.includes("disabled") || lower.includes("not interactive")) {
    return "element-not-interactive";
  }
  return "element-not-found";
}

function elementSuggestion(
  category: FailureCategory,
  selector: string,
  timeoutMs: unknown,
): string {
  switch (category) {
    case "element-not-visible":
      return [
        `Selector ${selector} matched an element, but it is currently hidden.`,
        "Check whether an animation, modal, or loading state is covering it before retrying.",
        "Consider increasing waitTimeout if the element becomes visible after a delay.",
      ].join("\n");
    case "element-off-screen":
      return [
        `Selector ${selector} matched an element that is off-screen.`,
        "Use scrollUntilVisible() or scroll to the element before interacting with it.",
        "If the target is above the current viewport, reverse the search direction.",
      ].join("\n");
    case "element-not-interactive":
      return [
        `Selector ${selector} matched an element that is disabled or not interactive.`,
        "Wait for the app to enable it, or verify the prerequisite app state first.",
        "Consider increasing waitTimeout if the control becomes enabled after async work completes.",
      ].join("\n");
    default:
      return [
        `Selector ${selector} was not found within ${typeof timeoutMs === "number" || typeof timeoutMs === "string" ? timeoutMs : "?"}ms.`,
        "Run `spana selectors` to inspect the current screen and confirm the best selector.",
        "Consider increasing waitTimeout if the element appears after a delay.",
      ].join("\n");
  }
}

interface PatternRule {
  tag?: string | readonly string[];
  pattern?: string | RegExp;
  category: FailureCategory | ((msg: string) => FailureCategory);
  suggestion: string | ((error: TaggedLike, msg: string) => string);
}

/**
 * Dynamic rules that depend on runtime error properties (selector, deviceId, etc.)
 * and must be checked before the static lookup table.
 */
function categorizeDynamic(
  error: TaggedLike,
  tag: string | undefined,
  msg: string,
): { category: FailureCategory; suggestion?: string } | undefined {
  if (tag === "ElementNotFoundError" || tag === "WaitTimeoutError") {
    const sel = selectorHint(error.selector);
    if (msg.includes("scroll(s) toward")) {
      return {
        category: "element-not-found",
        suggestion: [
          `Selector ${sel} stayed off-screen while scrolling.`,
          "Try increasing `maxScrolls` or `timeout`, or reverse the search direction",
          'if the target is actually above the current viewport (for example `{ direction: "up" }`).',
        ].join("\n"),
      };
    }

    if (msg.includes("back action(s)")) {
      return {
        category: "element-not-found",
        suggestion: [
          `Selector ${sel} was not reached while navigating back.`,
          "Try increasing `maxBacks` or `timeout`, or prefer an explicit in-app",
          "back / close control on iOS-style screens instead of relying on system back.",
        ].join("\n"),
      };
    }

    const category = categorizeElementFailure(msg);
    return {
      category,
      suggestion: elementSuggestion(category, sel, error.timeoutMs),
    };
  }

  if (tag === "TextMismatchError") {
    const e = error;
    return {
      category: "text-mismatch",
      suggestion: [
        `Expected text "${e.expected}" but found "${e.actual ?? "(empty)"}".`,
        "The element exists but its content differs. Check for whitespace, truncation,",
        "or platform-specific text rendering differences.",
      ].join("\n"),
    };
  }

  if (tag === "DeviceDisconnectedError") {
    const id = error.deviceId ? ` (${error.deviceId})` : "";
    return {
      category: "device-disconnected",
      suggestion: [
        `The device${id} disconnected during the test.`,
        "Check the physical connection or emulator/simulator stability.",
        "Run `spana devices` to verify available devices.",
      ].join("\n"),
    };
  }

  if (tag === "AppCrashedError") {
    const app = error.appId ? ` (${error.appId})` : "";
    return {
      category: "app-crashed",
      suggestion: [
        `The app${app} crashed during the test.`,
        "Check the device logs for a crash stack trace:",
        "  Android: `adb logcat -d | grep FATAL`",
        "  iOS: Check Console.app or `log show --predicate 'process == \"your-app\"'`",
      ].join("\n"),
    };
  }

  if (tag === "AppNotInstalledError") {
    return {
      category: "app-not-installed",
      suggestion: [
        `App "${error.appId}" is not installed on the device.`,
        "Install it before running tests, or configure `apps.android.appPath`",
        "/ `apps.ios.appPath` in spana.config.ts for auto-install.",
      ].join("\n"),
    };
  }

  if (tag === "DriverError") {
    return categorizeDynamicDriver(error, msg);
  }

  return undefined;
}

function categorizeDynamicDriver(
  error: TaggedLike,
  msg: string,
): { category: FailureCategory; suggestion: string } {
  for (const rule of driverRules) {
    if (rule.pattern && matchesPattern(msg, rule.pattern)) {
      return {
        category: typeof rule.category === "function" ? rule.category(msg) : rule.category,
        suggestion:
          typeof rule.suggestion === "function" ? rule.suggestion(error, msg) : rule.suggestion,
      };
    }
  }

  return {
    category: "driver-error",
    suggestion: error.command
      ? `Driver command "${error.command}" failed. Check the device connection and driver logs.`
      : "A low-level driver operation failed. Check the device connection and driver logs.",
  };
}

/** Pattern rules for DriverError sub-classification. */
const driverRules: readonly PatternRule[] = [
  {
    pattern: "dismissKeyboard()",
    category: "driver-error",
    suggestion: [
      "Keyboard dismissal failed.",
      'On Android, try `app.dismissKeyboard({ strategy: "back" })`.',
      "On iOS, prefer tapping a visible Done / Close control or a non-input element.",
    ].join("\n"),
  },
  {
    pattern: "backUntilVisible()",
    category: "driver-error",
    suggestion: [
      "System back navigation failed before the target screen became visible.",
      "If this route uses app-level navigation, tap the visible back / close control instead.",
      "This is especially common on iOS where a system back button may not exist.",
    ].join("\n"),
  },
  {
    pattern: "Input text failed",
    category: "driver-error",
    suggestion: [
      "Text input failed at the driver layer.",
      "Make sure the field is focused first, and retry with shorter input chunks if needed.",
      "If the keyboard is in the way, dismiss it before continuing the flow.",
    ].join("\n"),
  },
] as const;

/** Tag-only rules (no message pattern needed). */
const tagOnlyRules: readonly PatternRule[] = [
  {
    tag: "TimeoutError",
    category: "timeout",
    suggestion: [
      "The operation took longer than the allowed timeout.",
      "Try increasing `defaults.waitTimeout` in spana.config.ts,",
      "or set a per-flow timeout: `flow('name', { timeout: 30000 }, ...)`.",
    ].join("\n"),
  },
  {
    tag: ["ConfigError", "FlowSyntaxError"],
    category: "config-error",
    suggestion: "Run `spana validate-config` to check your configuration.",
  },
] as const;

/** Heuristic fallback rules for errors that aren't Effect TaggedErrors. */
const heuristicRules: readonly PatternRule[] = [
  {
    pattern: /[Tt]imed out/,
    category: "timeout",
    suggestion:
      "The operation timed out. Try increasing `defaults.waitTimeout` in spana.config.ts.",
  },
  {
    pattern: /not found|not visible|not fillable|covered by/,
    category: (msg: string) => categorizeElementFailure(msg),
    suggestion: (_error, msg) => {
      if (msg.includes("scroll(s) toward")) {
        return "The target stayed off-screen while scrolling. Increase `maxScrolls` / `timeout`, or reverse the scroll search direction.";
      }
      const category = categorizeElementFailure(msg);
      return elementSuggestion(category, "the target selector", undefined);
    },
  },
  {
    pattern: "dismissKeyboard()",
    category: "driver-error",
    suggestion:
      'Keyboard dismissal failed. On Android try `app.dismissKeyboard({ strategy: "back" })`; on iOS prefer an explicit Done / Close control.',
  },
  {
    pattern: /ECONNREFUSED|ECONNRESET|disconnected/,
    category: "device-disconnected",
    suggestion: "The connection was lost. Check the device or emulator/simulator is still running.",
  },
] as const;

function matchesPattern(msg: string, pattern: string | RegExp): boolean {
  return typeof pattern === "string" ? msg.includes(pattern) : pattern.test(msg);
}

function matchesTag(tag: string | undefined, rule: PatternRule): boolean {
  if (!rule.tag) return true;
  if (Array.isArray(rule.tag)) return tag != null && (rule.tag as readonly string[]).includes(tag);
  return tag === rule.tag;
}

function categorize(error: TaggedLike): { category: FailureCategory; suggestion?: string } {
  const tag = error[TAG_KEY];
  const msg = error.message ?? "";

  // 0. A crashed page renderer (PageCrashedError), whatever wrapped it.
  if (msg.includes("Page crashed:") || msg.includes("Target crashed")) {
    return {
      category: "app-crashed",
      suggestion: [
        "The browser's renderer process for the page crashed (Chrome reported Target.targetCrashed).",
        "That is a browser bug or an out-of-memory kill, not a test timing problem; rerunning the flow alone often passes.",
        'If it repeats on chrome-headless-shell, try full Chrome (`execution.web.chromiumBinary: "chrome"`) or a newer shell (`npx spana install headless-shell`).',
      ].join("\n"),
    };
  }

  // 0b. The browser's CDP connection dropped (browser exited, was killed, or froze).
  if (msg.includes("Browser connection lost:")) {
    return {
      category: "device-disconnected",
      suggestion: [
        "spana lost its CDP connection to the browser mid-flow and failed the flow at once; the next flow runs on a new browser.",
        "Usual causes: the browser was killed for memory (check the runner's memory and `dmesg` for the OOM killer), or it crashed.",
        "Fewer workers per runner, or fewer contexts per browser (`execution.web.maxContextsPerBrowser`), lower the memory peak.",
      ].join("\n"),
    };
  }

  // 1. Dynamic rules that depend on runtime error properties
  const dynamic = categorizeDynamic(error, tag, msg);
  if (dynamic) return dynamic;

  // 2. Tag-only rules (no message pattern)
  for (const rule of tagOnlyRules) {
    if (matchesTag(tag, rule)) {
      return {
        category: typeof rule.category === "function" ? rule.category(msg) : rule.category,
        suggestion:
          typeof rule.suggestion === "function" ? rule.suggestion(error, msg) : rule.suggestion,
      };
    }
  }

  // 3. Heuristic fallbacks for untagged errors
  for (const rule of heuristicRules) {
    if (rule.pattern && matchesPattern(msg, rule.pattern)) {
      return {
        category: typeof rule.category === "function" ? rule.category(msg) : rule.category,
        suggestion:
          typeof rule.suggestion === "function" ? rule.suggestion(error, msg) : rule.suggestion,
      };
    }
  }

  return { category: "unknown" };
}

/** Classify an Error into a typed FlowError with category, code frame, and actionable suggestion. */
export function classifyError(
  error: Error,
  opts?: { flowFilePath?: string; fallbackStack?: string },
): FlowError {
  const tagged = unwrapTaggedError(error);
  const { category, suggestion } = categorize(tagged);
  const extracted =
    extractCodeFrame(error.stack, opts?.flowFilePath) ??
    extractCodeFrame(opts?.fallbackStack, opts?.flowFilePath);
  return {
    message: tagged.message ?? error.message,
    stack: error.stack,
    category,
    suggestion,
    ...ifTruthy(extracted, (val) => ({ location: val.location, codeFrame: val.frame })),
  };
}
