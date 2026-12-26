import { ObservationHistory, type Screen } from "./observations.js";
import type { BrowserLogWatch } from "../drivers/raw-driver.js";
import { browserRedactor } from "../report/redact.js";
import { screenshotMime } from "../core/screenshot-format.js";
import { Option, Predicate, Schema } from "effect";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { createInterface } from "node:readline";
import { asOptBoolean, asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type { WebPerfReport } from "../diagnostics/web-perf.js";
import { isSystemUISelector, type ExtendedSelector, type Platform } from "../schemas/selector.js";
import type { ConnectOptions, Session } from "../agent/session.js";
import {
  buildComponentTreeScript,
  buildPerformanceProfileScript,
  type ComponentTreeReport,
  type PerformanceProfileReport,
} from "../diagnostics/live-inspector.js";

/** MCP Tool definition advertised by `tools/list`. */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, Schema.Json>;
    required?: string[];
  };
}

export interface McpContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Schema.JsonObject;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface SpanaMcpServerOptions {
  compact?: boolean;
  /** Custom session connector (defaults to `connect()` from `agent/session.js`). */
  connectFn?: (opts: ConnectOptions) => Promise<Session>;
  /** Custom flow runner for `spana_run_flow` (defaults to `runTestCommand`). */
  runFlowFn?: (opts: { flowPath: string; platform?: Platform | undefined }) => Promise<boolean>;
}

function isPlatform(value: unknown): value is Platform {
  switch (value) {
    case "android":
    case "ios":
    case "harmonyos":
    case "web":
    case "electron":
    case "electrobun":
    case "macos":
    case "windows":
    case "linux":
    case "wasm":
    case "tvos":
    case "android-tv":
      return true;
    default:
      return false;
  }
}

function isExtendedSelector(value: unknown): value is ExtendedSelector {
  return typeof value === "string" || isRecord(value);
}

function isWebPerfReport(value: unknown): value is WebPerfReport {
  return (
    isRecord(value) &&
    typeof value["generatedAt"] === "string" &&
    isRecord(value["budgets"]) &&
    isRecord(value["totals"]) &&
    Array.isArray(value["routes"]) &&
    Array.isArray(value["issues"]) &&
    Array.isArray(value["snapshots"])
  );
}

const JsonPayloadSchema = Schema.fromJsonString(Schema.Json);
const JsonObjectPayloadSchema = Schema.fromJsonString(Schema.JsonObject);

function parseJsonRpcRequest(rawLine: string): JsonRpcRequest {
  const parsed = Schema.decodeOption(JsonObjectPayloadSchema)(rawLine);
  if (Option.isNone(parsed)) {
    throw new Error("Parse error");
  }
  const raw = parsed.value;
  if (typeof raw["method"] !== "string") {
    throw new Error("Invalid JSON-RPC request");
  }
  const rawId = raw["id"];
  const id =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : undefined;
  const rawParams = raw["params"];
  const params = isRecord(rawParams) && !Array.isArray(rawParams) ? rawParams : undefined;
  return {
    jsonrpc: "2.0",
    ...ifDefined(id, (v) => ({ id: v })),
    method: raw["method"],
    ...ifDefined(params, (value) => ({ params: value })),
  };
}

/** Format a Spana selector into clean TypeScript code for verified `.flow.ts` generation. */
export function formatSelectorCode(selector: ExtendedSelector): string {
  if (typeof selector === "string") {
    return JSON.stringify(selector);
  }
  if ("systemUI" in selector && isSystemUISelector(selector)) {
    const rest = Object.fromEntries(Object.entries(selector).filter(([k]) => k !== "systemUI"));
    return `systemUI(${JSON.stringify(rest)})`;
  }
  return JSON.stringify(selector);
}

/** Generate a complete `.flow.ts` file from recorded verified MCP actions. */
export function buildFlowFileFromLines(flowName: string, lines: string[]): string {
  const usesSystemUI = lines.some((l) => l.includes("systemUI("));
  const imports = usesSystemUI
    ? 'import { flow, systemUI } from "spana-test";'
    : 'import { flow } from "spana-test";';
  const body =
    lines.length > 0 ? lines.map((l) => `  ${l}`).join("\n") : "  // Add verified steps here";
  return `${imports}\n\nexport default flow(${JSON.stringify(flowName)}, async ({ app, expect }) => {\n${body}\n});\n`;
}

const batchSteps = {
  type: "array",
  items: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "tap",
          "fill",
          "input_text",
          "press_key",
          "open_link",
          "back",
          "assert_visible",
          "assert_text",
          "observe",
        ],
      },
      selector: { type: "object" },
      value: { type: "string" },
      url: { type: "string" },
    },
    required: ["action"],
  },
};
const connectionOptions = {
  platform: {
    type: "string",
    enum: ["web", "android", "ios", "electron", "electrobun"],
  },
  baseUrl: { type: "string" },
  packageName: { type: "string" },
  bundleId: { type: "string" },
  device: { type: "string" },
  headless: { type: "boolean" },
  cdpUrl: { type: "string" },
};
const observationOptions = {
  observe: { type: "string", enum: ["full", "delta", "none"] },
  base: { type: "integer", minimum: 0 },
  maxElements: { type: "integer", minimum: 0 },
};
const compactTool: McpToolDefinition = {
  name: "spana_step",
  description:
    "Pass platform once to connect. Run steps in order using selector {testID, nth?} or {text}. Default delta from last screen. Pass base revision for automatic full recovery. stop returns recorded flow.",
  inputSchema: {
    type: "object",
    properties: {
      ...connectionOptions,
      steps: batchSteps,
      ...observationOptions,
      stop: { type: "boolean" },
      flowName: { type: "string" },
    },
  },
};

function checkObservation(args: McpArgs, allowBoolean = false) {
  const mode = args["observe"];
  if (
    mode !== undefined &&
    !(allowBoolean && typeof mode === "boolean") &&
    mode !== "full" &&
    mode !== "delta" &&
    mode !== "none"
  )
    throw new Error("Invalid observe mode");
  for (const key of ["base", "maxElements"]) {
    const n = args[key];
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0))
      throw new Error("Invalid " + key);
  }
}

export const SPANA_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "spana_session_start",
    description:
      "Connect Spana to a live target (web, android, ios, electron, electrobun) and begin recording verified .flow.ts lines. Web: launches the browser from spana.config.ts (Direct CDP), or with cdpUrl attaches to an already open browser and drives its current tab. Returns a compact observation of the first screen.",
    inputSchema: {
      type: "object",
      properties: connectionOptions,
      required: ["platform"],
    },
  },
  {
    name: "spana_session_stop",
    description:
      "Disconnect the active Spana session and return the generated .flow.ts file containing every verified step.",
    inputSchema: {
      type: "object",
      properties: {
        flowName: { type: "string" },
      },
    },
  },
  {
    name: "spana_observe",
    description:
      "Inspect the current screen: returns actionable elements with suggested { testID } / systemUI() selectors plus recent console logs and JS errors.",
    inputSchema: {
      type: "object",
      properties: {
        ...observationOptions,
        format: {
          type: "string",
          enum: ["compact", "json"],
          description: "compact (default): one line per element. json: full objects with bounds.",
        },
      },
    },
  },
  {
    name: "spana_tap",
    description:
      'Tap an element via Spana\'s dual-channel resolver and return the verified `.flow.ts` line. Set observe: true to get the next screen in the same result. Repeated testIDs take nth (0-based), e.g. { testID: "result-link", nth: 2 }.',
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "object" },
        observe: { type: "boolean" },
      },
      required: ["selector"],
    },
  },
  {
    name: "spana_back",
    description:
      "Go back in browser history (web) or press Back (mobile) and record `await app.back();`. Set observe: true to get the screen in the same result.",
    inputSchema: {
      type: "object",
      properties: {
        observe: { type: "boolean" },
      },
    },
  },
  {
    name: "spana_batch",
    description:
      "Run several steps in one call, in order, with the same waits as a .flow.ts, and record each verified line. Stops at the first failing step. Ends with a compact observation of the screen unless observe: false. Step actions: tap {selector}, fill {selector, value}, input_text {value}, press_key {value}, open_link {url}, back, assert_visible {selector}, assert_text {selector, value} (element text contains value), observe (adds the current screen to the result, so you can read a page and go on). Use it when you can predict the next steps from any screen you have seen, e.g. fill + tap, or tap { testID, nth } + observe + back + tap + tap.",
    inputSchema: {
      type: "object",
      properties: {
        steps: batchSteps,
        ...observationOptions,
        observe: { anyOf: [{ type: "boolean" }, observationOptions.observe] },
      },
      required: ["steps"],
    },
  },
  {
    name: "spana_input_text",
    description: "Type text into the focused element and return the verified `.flow.ts` line.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
      },
      required: ["text"],
    },
  },
  {
    name: "spana_fill",
    description:
      "Atomically focus, clear, and fill an input/textarea in 1 round trip and return the verified `app.fill(...)` line.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "object" },
        value: { type: "string" },
        observe: { type: "boolean" },
      },
      required: ["selector", "value"],
    },
  },
  {
    name: "spana_assert_visible",
    description:
      "Verify that an element matching selector is currently visible on screen and return the verified `expect(...)` line.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "object" },
      },
      required: ["selector"],
    },
  },
  {
    name: "spana_assert_accessible",
    description:
      "Run a live WCAG accessibility audit (axe-core on web) and record `await expect.screen().toBeAccessible(...)` into the generated `.flow.ts`.",
    inputSchema: {
      type: "object",
      properties: {
        standard: {
          type: "string",
          enum: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
        },
        failOnSeverity: {
          type: "string",
          enum: ["critical", "serious", "moderate", "minor"],
        },
      },
    },
  },
  {
    name: "spana_assert_screenshot",
    description:
      "Capture/verify a visual regression checkpoint (accelerated by Spana's Rust SIMD PNG diff) and record `await expect.screen().toMatchScreenshot(...)` into the generated `.flow.ts`.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        mode: { type: "string", enum: ["pixel", "layout-tolerant"] },
        maxDiffPixelRatio: { type: "number" },
      },
      required: ["name"],
    },
  },
  {
    name: "spana_open_link",
    description:
      "Navigate the active target to a URL or deep link and record the verified line. Set observe: true to get the screen in the same result.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        observe: { type: "boolean" },
      },
      required: ["url"],
    },
  },
  {
    name: "spana_screenshot",
    description: "Capture a live PNG screenshot of the current screen for visual verification.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "spana_diagnostics",
    description:
      "Argent-inspired live runtime diagnostics: returns captured console logs, JS errors, element count, and platform metadata.",
    inputSchema: {
      type: "object",
      properties: {
        watch: {
          type: "boolean",
          description:
            "True starts a new log and JS error checkpoint for this session. Omit to read since that checkpoint, or pass false to restore full history.",
        },
      },
    },
  },
  {
    name: "spana_export_flow",
    description:
      "Export all verified actions from the current session as a runnable TypeScript `.flow.ts` file without disconnecting.",
    inputSchema: {
      type: "object",
      properties: {
        flowName: { type: "string" },
      },
    },
  },
  {
    name: "spana_run_flow",
    description:
      "Run an existing `.flow.ts` test file via Spana and return pass/fail status for rapid agent fix-and-verify loops.",
    inputSchema: {
      type: "object",
      properties: {
        flowPath: { type: "string" },
        platform: {
          type: "string",
          enum: ["web", "android", "ios", "electron", "electrobun"],
        },
      },
      required: ["flowPath"],
    },
  },
  {
    name: "spana_network_logs",
    description:
      "Argent-inspired live network inspector: query captured HTTP/Fetch requests with optional URL, method, and status/error filters.",
    inputSchema: {
      type: "object",
      properties: {
        urlIncludes: { type: "string" },
        method: { type: "string" },
        failedOnly: { type: "boolean" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "spana_component_tree",
    description:
      "Argent-inspired live component tree inspector: inspect mounted React Fiber, Vue 3, and Web Component hierarchy with prop previews.",
    inputSchema: {
      type: "object",
      properties: {
        maxDepth: { type: "number" },
        maxNodes: { type: "number" },
      },
    },
  },
  {
    name: "spana_performance_profile",
    description:
      "Argent-inspired live performance profiler: returns Web Vitals (FCP, LCP, CLS), navigation timing (TTFB, DCL, Load), long tasks, slowest resources, DOM size, and JS heap.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "spana_perf_report",
    description:
      "Read a `spana test --profile` report (default `.spana/perf-report.json`) and return ranked web-app performance issues plus a prioritized fix brief with exact element/script/asset evidence.",
    inputSchema: {
      type: "object",
      properties: {
        reportPath: {
          type: "string",
          description: "Path to perf-report.json (defaults to .spana/perf-report.json)",
        },
        format: {
          type: "string",
          enum: ["json", "brief"],
          description:
            "Return structured JSON issues (`json`) or Markdown fix brief (`brief`, default).",
        },
      },
    },
  },
];

/** Sent in `initialize`: each model request costs seconds, so tell the agent how to need fewer of them. */
const SPANA_MCP_INSTRUCTIONS =
  "Each tool call that needs a new model turn costs seconds. Fewer turns: (1) when you can predict the next steps from any screen you have seen (also pages you will go back to), send them together with spana_batch (it waits like a .flow.ts between steps and returns the final screen); put an observe step where you need to read a page on the way, e.g. tap a result, observe, back, tap the next page, tap a result; (2) single actions take observe: true to return the next screen, so do not call spana_observe after them; (3) pick repeated elements by position with { testID, nth } (0-based, as shown in the screen lines). Every successful step is recorded for spana_export_flow; add assert_text steps for values the test should check.";

/**
 * Model-free MCP (Model Context Protocol) server for Spana.
 *
 * Lets coding agents (Claude Code, Codex, Cursor, Antigravity) drive live
 * web, iOS, Android, Electron, and Electrobun sessions, inspect unified
 * DOM/native + console/error diagnostics, and receive verified `.flow.ts` lines.
 */
type McpArgs = Schema.JsonObject;
type McpToolHandler = (args: McpArgs) => Promise<McpToolResult>;
type SessionElement = Awaited<ReturnType<Session["selectors"]>>[number];
type SessionHar = Awaited<ReturnType<Session["getHAR"]>>;
type BatchFlowApp = Awaited<ReturnType<Session["flowApp"]>>;

interface BatchStepContext {
  app: BatchFlowApp;
  step: McpArgs;
  value: string;
  requireSelector: () => ExtendedSelector;
}

type BatchActionHandler = (ctx: BatchStepContext) => Promise<string>;

function asStringArg(args: McpArgs, key: string, fallback = ""): string {
  const value = args[key];
  return typeof value === "string" ? value : fallback;
}

function requireSelectorArg(args: McpArgs, toolName: string): ExtendedSelector {
  const rawSelector = args["selector"];
  if (!isExtendedSelector(rawSelector)) {
    throw new Error(`${toolName} requires a selector`);
  }
  return rawSelector;
}

function matchesSelectorElement(el: SessionElement, selector: ExtendedSelector): boolean {
  if (typeof selector === "string") return Boolean(el.text?.includes(selector));
  if ("testID" in selector && typeof selector.testID === "string") {
    return el.id === selector.testID;
  }
  if ("text" in selector && typeof selector.text === "string") {
    return Boolean(el.text?.includes(selector.text));
  }
  if ("accessibilityLabel" in selector && typeof selector.accessibilityLabel === "string") {
    return el.accessibilityLabel === selector.accessibilityLabel;
  }
  return false;
}

type ObservedSelector = { testID: string; nth: number } | ExtendedSelector | Record<string, never>;

function buildObservedSelector(
  el: SessionElement,
  counts: Map<string, number>,
  seen: Map<string, number>,
): ObservedSelector {
  if (el.id && (counts.get(el.id) ?? 0) > 1) {
    const nth = seen.get(el.id) ?? 0;
    seen.set(el.id, nth + 1);
    return { testID: el.id, nth };
  }
  return isRecord(el.suggestedSelector) ? { ...el.suggestedSelector } : {};
}

function formatObservedElementLine(
  el: SessionElement,
  counts: Map<string, number>,
  seen: Map<string, number>,
): string {
  const selector = buildObservedSelector(el, counts, seen);
  const label = el.text ?? el.accessibilityLabel ?? "";
  const sameAsSelector =
    isRecord(selector) &&
    Object.keys(selector).length === 1 &&
    "text" in selector &&
    selector.text === label;
  const parts = [
    el.elementType,
    label && !sameAsSelector ? JSON.stringify(label.slice(0, 80)) : undefined,
    JSON.stringify(selector),
  ];
  return parts.filter(Boolean).join(" ");
}

interface NetworkLogRow {
  method: string;
  url: string;
  status: number;
  statusText: string;
  durationMs: number;
  resourceType: string | undefined;
  failed: boolean;
  errorText: string | undefined;
}

function mapHarEntry(e: SessionHar["log"]["entries"][number]): NetworkLogRow {
  return {
    method: e.request.method,
    url: e.request.url,
    status: e.response.status,
    statusText: e.response.statusText,
    durationMs: e.time,
    resourceType: e["_resourceType"],
    failed: e.response.status === 0 || e.response.status >= 400 || Boolean(e["_failureText"]),
    errorText: e["_failureText"],
  };
}

function filterNetworkEntries(entries: NetworkLogRow[], args: McpArgs): NetworkLogRow[] {
  const urlIncludes =
    typeof args["urlIncludes"] === "string" ? args["urlIncludes"].toLowerCase() : undefined;
  const methodFilter =
    typeof args["method"] === "string" ? args["method"].toUpperCase() : undefined;
  const failedOnly = Boolean(args["failedOnly"]);
  const limit = typeof args["limit"] === "number" ? args["limit"] : 50;
  return entries
    .filter((e) => {
      if (urlIncludes && !e.url.toLowerCase().includes(urlIncludes)) return false;
      if (methodFilter && e.method.toUpperCase() !== methodFilter) return false;
      if (failedOnly && !e.failed) return false;
      return true;
    })
    .slice(-Math.max(1, limit));
}

const BATCH_ACTION_HANDLERS = {
  tap: async ({ app, requireSelector }) => {
    const sel = requireSelector();
    await app.tap(sel);
    return `await app.tap(${formatSelectorCode(sel)});`;
  },
  fill: async ({ app, requireSelector, value }) => {
    const sel = requireSelector();
    await app.fill(sel, value);
    return `await app.fill(${formatSelectorCode(sel)}, ${JSON.stringify(value)});`;
  },
  input_text: async ({ app, value }) => {
    await app.inputText(value);
    return `await app.inputText(${JSON.stringify(value)});`;
  },
  press_key: async ({ app, value }) => {
    await app.pressKey(value);
    return `await app.pressKey(${JSON.stringify(value)});`;
  },
  open_link: async ({ app, step }) => {
    const rawUrl = step["url"] ?? step["value"];
    const url = typeof rawUrl === "string" ? rawUrl : "";
    await app.openLink(url);
    return `await app.openLink(${JSON.stringify(browserRedactor.redact(url, "url"))});`;
  },
  back: async ({ app }) => {
    await app.back();
    return "await app.back();";
  },
  assert_visible: async ({ app, requireSelector }) => {
    const sel = requireSelector();
    if (!(await app.isVisible(sel, { timeout: 5_000 }))) {
      throw new Error(`not visible: ${formatSelectorCode(sel)}`);
    }
    return `await expect(${formatSelectorCode(sel)}).toBeVisible();`;
  },
  assert_text: async ({ app, requireSelector, value }) => {
    const sel = requireSelector();
    const text = await app.getText(sel);
    if (!text.includes(value)) {
      throw new Error(
        `text of ${formatSelectorCode(sel)} is ${JSON.stringify(text)}, expected it to contain ${JSON.stringify(value)}`,
      );
    }
    return `await expect(${formatSelectorCode(sel)}).toContainText(${JSON.stringify(value)});`;
  },
} satisfies Record<string, BatchActionHandler>;

function getBatchActionHandler(action: string): BatchActionHandler | undefined {
  for (const [key, handler] of Object.entries(BATCH_ACTION_HANDLERS)) {
    if (key === action) return handler;
  }
  return undefined;
}

async function executeBatchStep(app: BatchFlowApp, step: McpArgs, index: number): Promise<string> {
  const action = asStringArg(step, "action");
  const selector = isExtendedSelector(step["selector"]) ? step["selector"] : undefined;
  const value = asStringArg(step, "value");
  const requireSelector = () => {
    if (!selector) throw new Error(`step ${index + 1} (${action}) needs a selector`);
    return selector;
  };
  const handler = getBatchActionHandler(action);
  if (!handler) {
    throw new Error(`unknown action "${action}"`);
  }
  return handler({ app, step, value, requireSelector });
}

export class SpanaMcpServer {
  private history = new ObservationHistory();
  private readonly compact: boolean;
  private logWatch: BrowserLogWatch | undefined;
  private session: Session | null = null;
  private recordedLines: string[] = [];
  private readonly connectFn: (opts: ConnectOptions) => Promise<Session>;
  private readonly runFlowFn: (opts: {
    flowPath: string;
    platform?: Platform | undefined;
  }) => Promise<boolean>;
  private readonly toolHandlers: Record<string, McpToolHandler>;

  constructor(options: SpanaMcpServerOptions = {}) {
    this.compact = options.compact ?? false;
    this.connectFn =
      options.connectFn ??
      (async (opts) => {
        const { connect, connectWebForMcp } = await import("../agent/session.js");
        if (opts.platform !== "web") return connect({ ...opts, headless: opts.headless ?? true });
        const { loadConfig } = await import("../cli/config-loader.js");
        const { config } = await loadConfig({ allowMissing: true });
        return connectWebForMcp(config, opts);
      });
    this.runFlowFn =
      options.runFlowFn ??
      (async ({ flowPath, platform }) => {
        const { runTestCommand } = await import("../cli/test-command.js");
        return runTestCommand({
          flowPath,
          platforms: platform ? [platform] : [],
          quiet: true,
        });
      });
    this.toolHandlers = {
      spana_session_start: (args) => this.handleSessionStart(args),
      spana_session_stop: (args) => this.handleSessionStop(args),
      spana_observe: (args) => this.handleObserve(args),
      spana_tap: (args) => this.handleTap(args),
      spana_input_text: (args) => this.handleInputText(args),
      spana_fill: (args) => this.handleFill(args),
      spana_assert_accessible: (args) => this.handleAssertAccessible(args),
      spana_assert_screenshot: (args) => this.handleAssertScreenshot(args),
      spana_assert_visible: (args) => this.handleAssertVisible(args),
      spana_open_link: (args) => this.handleOpenLink(args),
      spana_back: (args) => this.handleBack(args),
      spana_batch: (args) => this.runBatch(this.requireSession(), args),
      spana_screenshot: () => this.handleScreenshot(),
      spana_diagnostics: (args) => this.handleDiagnostics(args),
      spana_export_flow: (args) => Promise.resolve(this.handleExportFlow(args)),
      spana_run_flow: (args) => this.handleRunFlow(args),
      spana_network_logs: (args) => this.handleNetworkLogs(args),
      spana_component_tree: (args) => this.handleComponentTree(args),
      spana_performance_profile: () => this.handlePerformanceProfile(),
      spana_perf_report: (args) => this.handlePerfReport(args),
    };
  }

  private requireSession(): Session {
    if (!this.session) {
      throw new Error(
        this.compact
          ? "No active Spana MCP session. Pass platform to `spana_step` first."
          : "No active Spana MCP session. Call `spana_session_start` first with a target platform.",
      );
    }
    return this.session;
  }

  private async disconnectSession(): Promise<void> {
    if (!this.session) return;
    await this.session.disconnect().catch(() => undefined);
    this.session = null;
    this.logWatch = undefined;
  }

  private async dispatchRpcMethod(
    req: JsonRpcRequest,
    id: string | number | null,
  ): Promise<JsonRpcResponse> {
    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "spana-mcp", version: "1.0.0" },
            instructions: this.compact ? compactTool.description : SPANA_MCP_INSTRUCTIONS,
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: this.compact ? [compactTool] : SPANA_MCP_TOOLS },
        };
      case "tools/call": {
        const name = typeof req.params?.["name"] === "string" ? req.params["name"] : "";
        const rawArgs = req.params?.["arguments"];
        const args: McpArgs = isRecord(rawArgs) ? rawArgs : {};
        const toolResult = await this.callTool(name, args);
        return { jsonrpc: "2.0", id, result: toolResult };
      }
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;

    // Notifications (no id) get no JSON-RPC response
    if (req.method === "notifications/initialized" || req.id === undefined) {
      return null;
    }

    try {
      return await this.dispatchRpcMethod(req, id);
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: Predicate.isError(err) ? err.message : String(err),
        },
      };
    }
  }

  async callTool(name: string, args: McpArgs): Promise<McpToolResult> {
    try {
      if (this.compact) {
        if (name !== compactTool.name) throw new Error("Unknown tool: " + name);
        checkObservation(args);
        if (args["stop"] === true) {
          if (args["platform"] !== undefined || args["steps"] !== undefined)
            throw new Error("Send stop separately");
          return await this.handleSessionStop(args);
        }
        const request: McpArgs = {
          ...Object.fromEntries(Object.entries(args)),
          observe: args["observe"] ?? "delta",
        };
        if (args["steps"] !== undefined) this.validateSteps(args);
        if (args["platform"] !== undefined) await this.startSession(args);
        return await (args["steps"] === undefined
          ? this.handleObserve(request)
          : this.runBatch(this.requireSession(), request));
      }
      const handler = Object.hasOwn(this.toolHandlers, name) ? this.toolHandlers[name] : undefined;
      if (!handler) {
        return {
          isError: true,
          content: [{ type: "text", text: browserRedactor.redact(`Unknown tool: ${name}`) }],
        };
      }
      return await handler(args);
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: browserRedactor.redact(Predicate.isError(err) ? err.message : String(err)),
          },
        ],
      };
    }
  }

  private async startSession(args: McpArgs) {
    if (!isPlatform(args["platform"])) {
      const rawPlatform = args["platform"];
      const label = typeof rawPlatform === "string" ? rawPlatform : JSON.stringify(rawPlatform);
      throw new Error(`Invalid platform: ${label}`);
    }
    const platform = args["platform"];
    await this.disconnectSession();
    this.history = new ObservationHistory();
    this.session = await this.connectFn({
      platform,
      baseUrl: asOptString(args["baseUrl"]),
      packageName: asOptString(args["packageName"]),
      bundleId: asOptString(args["bundleId"]),
      device: asOptString(args["device"]),
      headless: asOptBoolean(args["headless"]),
      cdpUrl: asOptString(args["cdpUrl"]),
    });
    this.recordedLines = [];
    return this.session;
  }

  private async handleSessionStart(args: McpArgs): Promise<McpToolResult> {
    const session = await this.startSession(args);
    const platform = session.platform;
    return this.textResult(`connected: ${platform}\n${await this.observeText(session)}`);
  }

  private async handleSessionStop(args: McpArgs): Promise<McpToolResult> {
    const flowName = asOptString(args["flowName"]) ?? "recorded flow";
    const code = buildFlowFileFromLines(flowName, this.recordedLines);
    await this.disconnectSession();
    return this.jsonResult({
      disconnected: true,
      stepCount: this.recordedLines.length,
      code,
    });
  }

  private async handleObserve(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    checkObservation(args);
    const mode = args["observe"];
    if (mode === "none") return this.jsonResult({ ok: true });
    const maxElements = asOptNumber(args["maxElements"]) ?? 60;
    if (mode === "full" || mode === "delta") {
      const screen = await this.readScreen(session, maxElements);
      return this.jsonResult(this.history.observe(screen, mode, asOptNumber(args["base"])));
    }
    if (args["format"] !== "json") {
      return this.textResult(await this.observeText(session, maxElements));
    }
    const elements = (await session.selectors()).slice(0, maxElements);
    const consoleLogs =
      this.logWatch?.getConsoleLogs() ?? (await session.getConsoleLogs().catch(() => []));
    const jsErrors = this.logWatch?.getJSErrors() ?? (await session.getJSErrors().catch(() => []));
    return this.jsonResult({
      platform: session.platform,
      elementCount: elements.length,
      elements,
      recentConsoleLogs: consoleLogs.slice(-15),
      jsErrors: jsErrors.slice(-10),
    });
  }

  private async handleTap(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const selector = requireSelectorArg(args, "spana_tap");
    await session.tap(selector);
    const codeLine = `await app.tap(${formatSelectorCode(selector)});`;
    this.recordedLines.push(codeLine);
    return this.actionResult(session, codeLine, args);
  }

  private async handleInputText(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const text = asStringArg(args, "text");
    await session.inputText(text);
    const codeLine = `await app.inputText(${JSON.stringify(text)});`;
    this.recordedLines.push(codeLine);
    return this.jsonResult({ ok: true, codeLine });
  }

  private async handleFill(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const selector = requireSelectorArg(args, "spana_fill");
    const value = asStringArg(args, "value");
    await session.tap(selector);
    await session.inputText(value);
    const codeLine = `await app.fill(${formatSelectorCode(selector)}, ${JSON.stringify(value)});`;
    this.recordedLines.push(codeLine);
    return this.actionResult(session, codeLine, args);
  }

  private async handleAssertAccessible(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const standard = asOptString(args["standard"]) ?? "wcag21aa";
    const failOnSeverity = asOptString(args["failOnSeverity"]) ?? "serious";
    const optsObj: Record<string, string> = {};
    if (args["standard"]) optsObj["standard"] = standard;
    if (args["failOnSeverity"]) optsObj["failOnSeverity"] = failOnSeverity;
    const optsArg = Object.keys(optsObj).length > 0 ? JSON.stringify(optsObj) : "";
    const codeLine = `await expect.screen().toBeAccessible(${optsArg});`;
    let quickIssues: string[] = [];
    if (session.platform === "web") {
      const elements = await session.selectors().catch(() => []);
      quickIssues = elements
        .filter((e) => !e.text && !e.accessibilityLabel)
        .slice(0, 10)
        .map((e) => `Unlabeled interactive control (${e.elementType ?? "element"})`);
    }
    this.recordedLines.push(codeLine);
    return this.jsonResult({
      ok: true,
      codeLine,
      standard,
      failOnSeverity,
      quickIssues,
    });
  }

  private async handleAssertScreenshot(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const shotName = asStringArg(args, "name", "screen");
    const png = await session.screenshot();
    const optsObj: Record<string, number> = {};
    if (typeof args["maxDiffPixelRatio"] === "number") {
      optsObj["maxDiffPixelRatio"] = args["maxDiffPixelRatio"];
    }
    const optsArg = Object.keys(optsObj).length > 0 ? `, ${JSON.stringify(optsObj)}` : "";
    const codeLine = `await expect.toMatchScreenshot(${JSON.stringify(shotName)}${optsArg});`;
    this.recordedLines.push(codeLine);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, name: shotName, codeLine, bytes: png.byteLength }),
        },
        {
          type: "image",
          data: Buffer.from(png).toString("base64"),
          mimeType: screenshotMime(png),
        },
      ],
    };
  }

  private async handleAssertVisible(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const selector = requireSelectorArg(args, "spana_assert_visible");
    const elements = await session.selectors();
    const matched = elements.some((el) => matchesSelectorElement(el, selector));
    if (!matched) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              message: `Element not visible: ${formatSelectorCode(selector)}`,
              availableTestIDs: elements
                .map((e) => e.id)
                .filter(Boolean)
                .slice(0, 20),
            }),
          },
        ],
      };
    }
    const codeLine = `await expect(${formatSelectorCode(selector)}).toBeVisible();`;
    this.recordedLines.push(codeLine);
    return this.jsonResult({ ok: true, codeLine });
  }

  private async handleOpenLink(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const url = asStringArg(args, "url");
    await session.openLink(url);
    const codeLine = `await app.openLink(${JSON.stringify(browserRedactor.redact(url, "url"))});`;
    this.recordedLines.push(codeLine);
    return this.actionResult(session, codeLine, args);
  }

  private async handleBack(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    await session.back();
    const codeLine = "await app.back();";
    this.recordedLines.push(codeLine);
    return this.actionResult(session, codeLine, args);
  }

  private async handleScreenshot(): Promise<McpToolResult> {
    const session = this.requireSession();
    const png = await session.screenshot();
    return {
      content: [
        {
          type: "image",
          data: Buffer.from(png).toString("base64"),
          mimeType: screenshotMime(png),
        },
      ],
    };
  }

  private async handleDiagnostics(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    if (args["watch"] === true) this.logWatch = session.watch();
    if (args["watch"] === false) this.logWatch = undefined;
    const [elements, consoleLogs, jsErrors] = await Promise.all([
      session.selectors().catch(() => []),
      this.logWatch?.getConsoleLogs() ?? session.getConsoleLogs().catch(() => []),
      this.logWatch?.getJSErrors() ?? session.getJSErrors().catch(() => []),
    ]);
    return this.jsonResult({
      platform: session.platform,
      actionableElements: elements.length,
      testIDCount: elements.filter((e) => Boolean(e.id)).length,
      consoleLogCount: consoleLogs.length,
      consoleLogs: consoleLogs.slice(-25),
      jsErrorCount: jsErrors.length,
      jsErrors: jsErrors.slice(-15),
    });
  }

  private handleExportFlow(args: McpArgs): McpToolResult {
    const flowName = asOptString(args["flowName"]) ?? "recorded flow";
    // Generated source may contain selectors resembling tokens. Mask registered literals only.
    return this.jsonResult(
      {
        flowName,
        stepCount: this.recordedLines.length,
        code: buildFlowFileFromLines(flowName, this.recordedLines),
      },
      "literals",
    );
  }

  private async handleRunFlow(args: McpArgs): Promise<McpToolResult> {
    const flowPath = asStringArg(args, "flowPath");
    const platform = isPlatform(args["platform"]) ? args["platform"] : undefined;
    const passed = await this.runFlowFn({ flowPath, platform });
    return this.jsonResult({ flowPath, platform: platform ?? "default", passed });
  }

  private async handleNetworkLogs(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const har = await session.getHAR().catch(() => null);
    const rawEntries = har?.log.entries ?? [];
    const entries = filterNetworkEntries(rawEntries.map(mapHarEntry), args);
    return this.jsonResult({ count: entries.length, entries });
  }

  private async handleComponentTree(args: McpArgs): Promise<McpToolResult> {
    const session = this.requireSession();
    const maxDepth = typeof args["maxDepth"] === "number" ? args["maxDepth"] : undefined;
    const maxNodes = typeof args["maxNodes"] === "number" ? args["maxNodes"] : undefined;
    const report = await session.evaluate<ComponentTreeReport>(
      buildComponentTreeScript({
        ...ifDefined(maxDepth, (defined) => ({ maxDepth: defined })),
        ...ifDefined(maxNodes, (defined) => ({ maxNodes: defined })),
      }),
    );
    return this.jsonResult(report);
  }

  private async handlePerformanceProfile(): Promise<McpToolResult> {
    const session = this.requireSession();
    const profile = await session.evaluate<PerformanceProfileReport>(
      buildPerformanceProfileScript(),
    );
    return this.jsonResult(profile);
  }

  private async handlePerfReport(args: McpArgs): Promise<McpToolResult> {
    const { readFile } = await import("node:fs/promises");
    const { resolve } = await import("node:path");
    const { formatWebPerfFixBrief } = await import("../diagnostics/web-perf.js");
    const relPath =
      typeof args["reportPath"] === "string" && args["reportPath"].trim()
        ? args["reportPath"]
        : ".spana/perf-report.json";
    const absPath = resolve(process.cwd(), relPath);
    const raw = await readFile(absPath, "utf-8");
    const parsedReport = Schema.decodeSync(JsonPayloadSchema)(raw);
    if (!isWebPerfReport(parsedReport)) {
      throw new Error(`Invalid performance report at ${absPath}`);
    }
    if (args["format"] === "json") {
      return this.jsonResult({
        totals: parsedReport.totals,
        routes: parsedReport.routes,
        issues: parsedReport.issues,
      });
    }
    return {
      content: [{ type: "text", text: formatWebPerfFixBrief(parsedReport) }],
    };
  }

  // Compact JSON: indentation costs agent tokens and carries no information.
  private jsonResult(payload: object, mode?: "literals"): McpToolResult {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(payload, (_key, value: unknown) =>
            typeof value === "string" ? browserRedactor.redact(value, mode) : value,
          ),
        },
      ],
    };
  }

  private textResult(text: string, isError = false): McpToolResult {
    return {
      content: [{ type: "text", text: browserRedactor.redact(text) }],
      ...ifTruthy(isError, (v) => ({ isError: v })),
    };
  }

  private async actionResult(
    session: Session,
    codeLine: string,
    args: McpArgs,
  ): Promise<McpToolResult> {
    if (args["observe"] !== true) return this.jsonResult({ ok: true, codeLine });
    return this.textResult(`ok: ${codeLine}\n${await this.observeText(session)}`);
  }

  /** One line per element, e.g. `link "Kestrel Lamp" {"testID":"result-link","nth":2}`; repeated testIDs get nth. */
  private async observeText(session: Session, maxElements = 60): Promise<string> {
    const { head, lines, tail } = await this.readScreen(session, maxElements);
    return [...head, ...lines, ...tail].join("\n");
  }

  private async readScreen(session: Session, maxElements: number): Promise<Screen> {
    if (session.platform === "web") {
      // A tap that navigates returns before the next page has loaded; observe that page, not the old one.
      const app = await session.flowApp();
      await app.waitForLoadState("domcontentloaded").catch(() => undefined);
    }
    const all = await session.selectors();
    const counts = new Map<string, number>();
    for (const el of all) if (el.id) counts.set(el.id, (counts.get(el.id) ?? 0) + 1);
    const seen = new Map<string, number>();
    const lines = all
      .slice(0, maxElements)
      .map((el) => formatObservedElementLine(el, counts, seen));
    const head: string[] = [];
    if (session.platform === "web") {
      const loc = await session
        .evaluate<{ url: string; title: string }>("({ url: location.href, title: document.title })")
        .catch(() => undefined);
      if (loc) head.push(`url: ${loc.url}`, `title: ${loc.title}`);
    }
    head.push(
      `elements: ${all.length}${all.length > maxElements ? ` (first ${maxElements})` : ""}`,
    );
    const jsErrors = this.logWatch?.getJSErrors() ?? (await session.getJSErrors().catch(() => []));
    const tail =
      jsErrors.length > 0
        ? [
            `js errors: ${jsErrors
              .slice(-5)
              .map((e) => e.message)
              .join(" | ")}`,
          ]
        : [];
    return { head, lines, tail };
  }

  private async runBatchFrom(
    session: Session,
    app: BatchFlowApp,
    steps: readonly McpArgs[],
    index: number,
    done: string[],
  ): Promise<McpToolResult | null> {
    const step = steps[index];
    if (!step) return null;
    const action = asStringArg(step, "action");
    if (action === "observe") {
      // A mid-batch screen, so the model can read a page and move on in the same call.
      done.push(`screen after step ${index}:\n${await this.observeText(session)}`);
      return this.runBatchFrom(session, app, steps, index + 1, done);
    }
    try {
      const codeLine = await executeBatchStep(app, step, index);
      this.recordedLines.push(codeLine);
      done.push(`ok: ${codeLine}`);
    } catch (err) {
      const message = Predicate.isError(err) ? err.message : String(err);
      const screen = await this.observeText(session).catch(() => "");
      return this.textResult(
        [
          `failed at step ${index + 1} of ${steps.length} (${action}): ${message}`,
          ...done,
          screen,
        ].join("\n"),
        true,
      );
    }
    return this.runBatchFrom(session, app, steps, index + 1, done);
  }

  private validateSteps(args: McpArgs) {
    const steps = args["steps"];
    if (
      !Array.isArray(steps) ||
      !steps.every(
        (step): step is Schema.JsonObject => isRecord(step) && typeof step["action"] === "string",
      )
    )
      throw new Error("Expected an array of steps with actions");
    return steps;
  }

  private async runBatch(session: Session, args: McpArgs): Promise<McpToolResult> {
    checkObservation(args, true);
    const steps = this.validateSteps(args);
    const app = await session.flowApp();
    const done: string[] = [];
    const failure = await this.runBatchFrom(session, app, steps, 0, done);
    if (failure) return failure;
    if (typeof args["observe"] === "string") {
      const result = await this.handleObserve(args);
      if (done.length) result.content.push(...this.textResult(done.join("\n")).content);
      return result;
    }
    if (args["observe"] === false) return this.textResult(done.join("\n"));
    return this.textResult([...done, await this.observeText(session)].join("\n"));
  }

  /** Run the server over newline-delimited JSON-RPC stdio until stdin closes. */
  async runStdio(): Promise<void> {
    // stdout carries JSON-RPC only. Anything else that prints (spana_run_flow's reporter, driver
    // warnings) goes to stderr, or the client sees a broken message stream.
    const protocolWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = process.stderr.write.bind(process.stderr);
    // Bun's console.log does not go through process.stdout.write.
    console.log = console.info = console.debug = console.error.bind(console);
    const send = (msg: JsonRpcResponse) => protocolWrite(`${JSON.stringify(msg)}\n`);
    // A client that stops the server with a signal must not leave the session's browser running.
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.once(signal, () => {
        void (async () => {
          try {
            await this.session?.disconnect();
          } catch (err) {
            console.error(`spana mcp: closing the session on ${signal} failed: ${String(err)}`);
          }
          process.exit(0);
        })();
      });
    }
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const req = parseJsonRpcRequest(trimmed);
        const res = await this.handleRequest(req);
        if (res) send(res);
      } catch (err) {
        const parseErr: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: Predicate.isError(err) ? err.message : "Parse error",
          },
        };
        send(parseErr);
      }
    }
    await this.disconnectSession();
  }
}
