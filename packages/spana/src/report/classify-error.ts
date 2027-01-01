import { ifDefined, ifTruthy } from "../core/compact.js";
import type { FailureCategory, FlowError } from "./types.js";
import { extractCodeFrame } from "./code-frame.js";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";

const TAG_KEY = "_tag";
const FIBER_FAILURE_CAUSE_SYMBOL = Symbol.for("effect/Runtime/FiberFailure/Cause");

interface TaggedLike {
  readonly [TAG_KEY]?: string;
  readonly message?: string | undefined;
  readonly selectorText?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  readonly deviceId?: string | undefined;
  readonly appId?: string | undefined;
  readonly command?: string | undefined;
  readonly platform?: string | undefined;
}

interface CategorizationResult {
  readonly category: FailureCategory;
  readonly suggestion?: string;
}

interface DriverCategorizationResult {
  readonly category: FailureCategory;
  readonly suggestion: string;
}

function readSelectorText(obj: object): string | undefined {
  if (!isRecord(obj)) return undefined;
  const selector = obj["selector"];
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

function toTaggedLike(obj: object): TaggedLike {
  if (!isRecord(obj)) return {};
  return {
    ...ifDefined(asOptString(obj[TAG_KEY]), (tag) => ({ [TAG_KEY]: tag })),
    ...ifDefined(asOptString(obj["message"]), (defined) => ({ message: defined })),
    ...ifDefined(readSelectorText(obj), (defined) => ({ selectorText: defined })),
    ...ifDefined(asOptNumber(obj["timeoutMs"]), (defined) => ({ timeoutMs: defined })),
    ...ifDefined(asOptString(obj["expected"]), (defined) => ({ expected: defined })),
    ...ifDefined(asOptString(obj["actual"]), (defined) => ({ actual: defined })),
    ...ifDefined(asOptString(obj["deviceId"]), (defined) => ({ deviceId: defined })),
    ...ifDefined(asOptString(obj["appId"]), (defined) => ({ appId: defined })),
    ...ifDefined(asOptString(obj["command"]), (defined) => ({ command: defined })),
    ...ifDefined(asOptString(obj["platform"]), (defined) => ({ platform: defined })),
  };
}

function unwrapFiberFailureCause(error: object): object | undefined {
  if (!(FIBER_FAILURE_CAUSE_SYMBOL in error)) return undefined;
  const cause = error[FIBER_FAILURE_CAUSE_SYMBOL];
  if (!isRecord(cause)) return undefined;
  const inner = cause["error"] ?? cause["defect"];
  if (isRecord(inner) && typeof inner[TAG_KEY] === "string") {
    return inner;
  }
  return undefined;
}

function unwrapTaggedError(error: Error): TaggedLike {
  if (isRecord(error) && typeof error[TAG_KEY] === "string") {
    return toTaggedLike(error);
  }
  const inner = unwrapFiberFailureCause(error);
  if (inner) {
    return toTaggedLike(inner);
  }
  return toTaggedLike(error);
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

const ELEMENT_SUGGESTION_BUILDERS = new Map<FailureCategory, (selector: string) => string>([
  [
    "element-not-visible",
    (selector) =>
      [
        `Selector ${selector} matched an element, but it is currently hidden.`,
        "Check whether an animation, modal, or loading state is covering it before retrying.",
        "Consider increasing waitTimeout if the element becomes visible after a delay.",
      ].join("\n"),
  ],
  [
    "element-off-screen",
    (selector) =>
      [
        `Selector ${selector} matched an element that is off-screen.`,
        "Use scrollUntilVisible() or scroll to the element before interacting with it.",
        "If the target is above the current viewport, reverse the search direction.",
      ].join("\n"),
  ],
  [
    "element-not-interactive",
    (selector) =>
      [
        `Selector ${selector} matched an element that is disabled or not interactive.`,
        "Wait for the app to enable it, or verify the prerequisite app state first.",
        "Consider increasing waitTimeout if the control becomes enabled after async work completes.",
      ].join("\n"),
  ],
]);

function elementSuggestion(
  category: FailureCategory,
  selector: string,
  timeoutMs: number | undefined,
): string {
  const builder = ELEMENT_SUGGESTION_BUILDERS.get(category);
  if (builder) return builder(selector);
  return [
    `Selector ${selector} was not found within ${timeoutMs ?? "?"}ms.`,
    "Run `spana selectors` to inspect the current screen and confirm the best selector.",
    "Consider increasing waitTimeout if the element appears after a delay.",
  ].join("\n");
}

interface PatternRule {
  tag?: string | readonly string[];
  pattern?: string | RegExp;
  category: FailureCategory | ((msg: string) => FailureCategory);
  suggestion: string | ((error: TaggedLike, msg: string) => string);
}

function categorizeElementOrWaitError(error: TaggedLike, msg: string): CategorizationResult {
  const sel = error.selectorText ?? "undefined";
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

const DYNAMIC_TAG_HANDLERS = new Map<
  string,
  (error: TaggedLike, msg: string) => CategorizationResult
>([
  ["ElementNotFoundError", categorizeElementOrWaitError],
  ["WaitTimeoutError", categorizeElementOrWaitError],
  [
    "TextMismatchError",
    (error) => ({
      category: "text-mismatch",
      suggestion: [
        `Expected text "${error.expected}" but found "${error.actual ?? "(empty)"}".`,
        "The element exists but its content differs. Check for whitespace, truncation,",
        "or platform-specific text rendering differences.",
      ].join("\n"),
    }),
  ],
  [
    "DeviceDisconnectedError",
    (error) => {
      const id = error.deviceId ? ` (${error.deviceId})` : "";
      return {
        category: "device-disconnected",
        suggestion: [
          `The device${id} disconnected during the test.`,
          "Check the physical connection or emulator/simulator stability.",
          "Run `spana devices` to verify available devices.",
        ].join("\n"),
      };
    },
  ],
  [
    "AppCrashedError",
    (error) => {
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
    },
  ],
  [
    "AppNotInstalledError",
    (error) => ({
      category: "app-not-installed",
      suggestion: [
        `App "${error.appId}" is not installed on the device.`,
        "Install it before running tests, or configure `apps.android.appPath`",
        "/ `apps.ios.appPath` in spana.config.ts for auto-install.",
      ].join("\n"),
    }),
  ],
  ["DriverError", categorizeDynamicDriver],
]);

/**
 * Dynamic rules that depend on runtime error properties (selector, deviceId, etc.)
 * and must be checked before the static lookup table.
 */
function categorizeDynamic(
  error: TaggedLike,
  tag: string | undefined,
  msg: string,
): CategorizationResult | undefined {
  if (tag === undefined) return undefined;
  const handler = DYNAMIC_TAG_HANDLERS.get(tag);
  return handler ? handler(error, msg) : undefined;
}

function evaluatePatternRule(
  rule: PatternRule,
  error: TaggedLike,
  msg: string,
): DriverCategorizationResult {
  return {
    category: typeof rule.category === "function" ? rule.category(msg) : rule.category,
    suggestion:
      typeof rule.suggestion === "function" ? rule.suggestion(error, msg) : rule.suggestion,
  };
}

function categorizeDynamicDriver(error: TaggedLike, msg: string): DriverCategorizationResult {
  for (const rule of driverRules) {
    if (rule.pattern && matchesPattern(msg, rule.pattern)) {
      return evaluatePatternRule(rule, error, msg);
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
    pattern: /(^|[^A-Za-z-])(?:timed? ?out|timeout)(?![A-Za-z-])/i,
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
    pattern:
      /ECONNREFUSED|ECONNRESET|disconnected|web\s*socket closed|connection lost|spana-bridge server stopped/i,
    category: "device-disconnected",
    suggestion: "The connection was lost. Check the device or emulator/simulator is still running.",
  },
] as const;

function matchesPattern(msg: string, pattern: string | RegExp): boolean {
  return typeof pattern === "string" ? msg.includes(pattern) : pattern.test(msg);
}

function matchesTag(tag: string | undefined, rule: PatternRule): boolean {
  if (!rule.tag) return true;
  if (typeof rule.tag === "string") return tag === rule.tag;
  return tag !== undefined && rule.tag.includes(tag);
}

function categorizeBrowserFatal(msg: string): CategorizationResult | undefined {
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

  return undefined;
}

function findMatchingRule(
  rules: readonly PatternRule[],
  error: TaggedLike,
  msg: string,
  predicate: (rule: PatternRule) => boolean,
): CategorizationResult | undefined {
  for (const rule of rules) {
    if (predicate(rule)) {
      return evaluatePatternRule(rule, error, msg);
    }
  }
  return undefined;
}

function categorize(error: TaggedLike): CategorizationResult {
  const tag = error[TAG_KEY];
  const msg = error.message ?? "";

  return (
    categorizeBrowserFatal(msg) ??
    categorizeDynamic(error, tag, msg) ??
    findMatchingRule(tagOnlyRules, error, msg, (rule) => matchesTag(tag, rule)) ??
    findMatchingRule(
      heuristicRules,
      error,
      msg,
      (rule) => rule.pattern !== undefined && matchesPattern(msg, rule.pattern),
    ) ?? { category: "unknown" }
  );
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
    ...ifDefined(error.stack, (value) => ({ stack: value })),
    category,
    ...ifDefined(suggestion, (value) => ({ suggestion: value })),
    ...ifTruthy(extracted, (val) => ({ location: val.location, codeFrame: val.frame })),
  };
}
