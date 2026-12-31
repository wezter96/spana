import { Option, Schema } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import { browserRedactor } from "./redact.js";
import type { StepResult, FlowError, Attachment } from "./types.js";

interface BundleStep {
  index: number;
  command: string;
  selector: StepResult["selector"];
  durationMs: number;
  error?: string;
}

interface RuntimeDiagnosticsSummary {
  consoleErrorCount: number;
  consoleWarnCount: number;
  recentConsoleErrors: string[];
  jsErrorCount: number;
  recentJsErrors: string[];
}

export interface FailureBundle {
  schemaVersion: number;
  flow: string;
  platform: string;
  timestamp: string;
  failedStep: BundleStep | null;
  lastPassedStep: BundleStep | null;
  steps?: Array<BundleStep & { status: StepResult["status"] }>;
  error: {
    message: string;
    category: string;
    suggestion?: string;
    errorCode?: string;
    location?: { file: string; line: number; column: number };
    codeFrame?: string;
  };
  selectorContext?: {
    attempted: StepResult["selector"];
    nearbyAlternatives: string[];
  };
  /** Argent-inspired inline runtime diagnostics (console errors + JS exceptions) for rapid agent triage. */
  runtimeDiagnostics?: RuntimeDiagnosticsSummary;
  artifacts: Record<string, string>;
  reproCommand: string;
  durationMs: number;
  selectorWarnings?: Array<{ rule: string; stepIndex?: number; message: string }>;
}

const JsonFromString = Schema.fromJsonString(Schema.Json);

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asJsonString(value: Schema.Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

interface HierarchyIdentifiers {
  testIDs: string[];
  texts: string[];
  accessibilityLabels: string[];
}

interface StepPair {
  failedStep: BundleStep | null;
  lastPassedStep: BundleStep | null;
}

interface ClassifiedConsoleEntry {
  kind: "error" | "warn" | "other";
  text: string;
}

interface ConsoleLogDiagnostics {
  errorCount: number;
  warnCount: number;
  recentErrors: string[];
}

interface JsErrorDiagnostics {
  errorCount: number;
  recentErrors: string[];
}

type ArtifactMap = FailureBundle["artifacts"];

const ARTIFACT_KEY_BY_FILENAME = new Map<string, string>([
  ["screenshot.png", "screenshot"],
  ["screenshot.jpg", "screenshot"],
  ["hierarchy.json", "hierarchy"],
  ["console-logs.json", "consoleLogs"],
  ["js-errors.json", "jsErrors"],
  ["network.har", "har"],
  ["driver-logs.txt", "driverLogs"],
]);

/**
 * Compute Levenshtein distance between two strings.
 */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  let curr: number[] = Array.from({ length: n + 1 }, () => 0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const diag = prev[j - 1] ?? 0;
      curr[j] = a[i - 1] === b[j - 1] ? diag : 1 + Math.min(prev[j] ?? 0, curr[j - 1] ?? 0, diag);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n] ?? 0;
}

/**
 * Extract all testID and text values from a hierarchy JSON string via DFS.
 */
function extractIdentifiers(hierarchyJson: string): HierarchyIdentifiers {
  const testIDs: string[] = [];
  const texts: string[] = [];
  const accessibilityLabels: string[] = [];

  const parsed = Schema.decodeOption(JsonFromString)(hierarchyJson);
  if (Option.isNone(parsed)) return { testIDs, texts, accessibilityLabels };

  const queue: Schema.Json[] = [parsed.value];
  while (queue.length > 0) {
    const node = queue.pop();
    if (!isJsonObject(node)) continue;
    if (node["visible"] !== false) {
      const testID = asJsonString(node["testID"]) ?? asJsonString(node["id"]);
      if (testID) testIDs.push(testID);
      const text = asJsonString(node["text"]);
      if (text) texts.push(text);
      const accessibilityLabel = asJsonString(node["accessibilityLabel"]);
      if (accessibilityLabel) accessibilityLabels.push(accessibilityLabel);
    }
    const children = node["children"];
    if (Array.isArray(children)) {
      for (const child of children) queue.push(child);
    }
  }

  return { testIDs, texts, accessibilityLabels };
}

/**
 * Find selectors in the hierarchy that are similar to the attempted selector.
 * Returns up to 5 matches ranked by relevance.
 */
interface NearbySearch {
  readonly exact: string;
  readonly target: string;
  readonly candidates: readonly string[];
}

function resolveNearbySearch(
  attempted: StepResult["selector"],
  identifiers: HierarchyIdentifiers,
): NearbySearch | undefined {
  if (typeof attempted === "string") {
    return {
      exact: attempted,
      target: attempted.toLowerCase(),
      candidates: [...identifiers.testIDs, ...identifiers.texts],
    };
  }
  if (!isRecord(attempted)) return undefined;
  if (typeof attempted.testID === "string") {
    return {
      exact: attempted.testID,
      target: attempted.testID.toLowerCase(),
      candidates: identifiers.testIDs,
    };
  }
  if (typeof attempted.text === "string") {
    return {
      exact: attempted.text,
      target: attempted.text.toLowerCase(),
      candidates: identifiers.texts,
    };
  }
  if (typeof attempted.accessibilityLabel === "string") {
    return {
      exact: attempted.accessibilityLabel,
      target: attempted.accessibilityLabel.toLowerCase(),
      candidates: identifiers.accessibilityLabels,
    };
  }
  return undefined;
}

function rankNearbyCandidates(
  exact: string,
  target: string,
  candidates: readonly string[],
): string[] {
  const scored: Array<{ value: string; score: number }> = [];
  for (const c of candidates) {
    if (c === exact) continue;
    const cl = c.toLowerCase();
    const substringMatch = cl.includes(target) || target.includes(cl);
    const score = substringMatch ? 0 : levenshtein(target, cl);
    if (score <= 5) scored.push({ value: c, score });
  }
  scored.sort((a, b) => a.score - b.score);

  const seen = new Set<string>();
  const results: string[] = [];
  for (const s of scored) {
    if (seen.has(s.value)) continue;
    seen.add(s.value);
    results.push(s.value);
    if (results.length >= 5) break;
  }
  return results;
}

export function findNearbySelectors(
  attempted: StepResult["selector"],
  hierarchyJson: string | null,
): string[] {
  if (!hierarchyJson) return [];
  const search = resolveNearbySearch(attempted, extractIdentifiers(hierarchyJson));
  if (!search) return [];
  return rankNearbyCandidates(search.exact, search.target, search.candidates);
}

/**
 * Build the artifact map from attachment list — maps type to relative filename.
 */
function buildArtifactMap(attachments: Attachment[] | undefined): ArtifactMap {
  const map: ArtifactMap = {};
  if (!attachments) return map;

  for (const att of attachments) {
    const filename = basename(att.path);
    const key = ARTIFACT_KEY_BY_FILENAME.get(filename);
    if (key !== undefined) map[key] = filename;
  }

  return map;
}

function toBundleStep(
  entry: StepResult | undefined,
  index: number,
  includeError: boolean,
): BundleStep | null {
  if (!entry) return null;
  const base: BundleStep = {
    index,
    command: entry.command,
    selector: entry.selector ?? null,
    durationMs: entry.durationMs,
  };
  return includeError
    ? {
        ...base,
        ...ifDefined(entry.error, (defined) => ({ error: browserRedactor.redact(defined) })),
      }
    : base;
}

function findStepPair(steps: StepResult[]): StepPair {
  const failedStepIndex = steps.findLastIndex((s) => s.status === "failed");
  const failedEntry = failedStepIndex >= 0 ? steps[failedStepIndex] : undefined;
  const lastPassedIndex =
    failedStepIndex > 0
      ? steps.findLastIndex((s, i) => i < failedStepIndex && s.status === "passed")
      : -1;
  const lastPassedEntry = lastPassedIndex >= 0 ? steps[lastPassedIndex] : undefined;
  return {
    failedStep: toBundleStep(failedEntry, failedStepIndex, true),
    lastPassedStep: toBundleStep(lastPassedEntry, lastPassedIndex, false),
  };
}

function readOptionalFile(path: string): string | null {
  if (!existsSync(path)) return null;
  let content: string | null = null;
  try {
    content = readFileSync(path, "utf-8");
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to read optional file ${path}: ${String(err)}\n`);
    }
  }
  return content;
}

const MAX_DIAGNOSTIC_ENTRY_CHARS = 500;

function sanitizeDiagnosticText(text: string): string {
  const redacted = browserRedactor.redact(text);
  if (redacted.length <= MAX_DIAGNOSTIC_ENTRY_CHARS) return redacted;
  return `${redacted.slice(0, MAX_DIAGNOSTIC_ENTRY_CHARS)}... truncated`;
}

function buildSelectorContext(
  failedStep: BundleStep | null,
  error: FlowError,
  artifactDir: string,
): FailureBundle["selectorContext"] {
  if (!failedStep?.selector) return undefined;
  if (error.category !== "element-not-found" && error.category !== "element-not-visible") {
    return undefined;
  }
  const hierarchyJson = readOptionalFile(join(artifactDir, "hierarchy.json"));
  return {
    attempted: failedStep.selector,
    nearbyAlternatives: findNearbySelectors(failedStep.selector, hierarchyJson),
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function buildReproCommand(flowName: string, platform: string, flowPath?: string): string {
  const flowFile = flowPath ?? `flows/${flowName.replaceAll(" ", "-")}.flow.ts`;
  return `spana test ${shellQuote(flowFile)} --platform ${platform} --grep ${shellQuote(flowName)}`;
}

function extractConsoleLevel(entry: Schema.JsonObject): string {
  return (asJsonString(entry["type"]) ?? asJsonString(entry["level"]) ?? "").toLowerCase();
}

function classifyConsoleLogEntry(entry: Schema.Json): ClassifiedConsoleEntry {
  if (!isJsonObject(entry)) return { kind: "other", text: "" };
  const lvl = extractConsoleLevel(entry);
  const text = asJsonString(entry["text"]) ?? asJsonString(entry["message"]) ?? "";
  if (lvl === "error") return { kind: "error", text };
  if (lvl === "warn" || lvl === "warning") return { kind: "warn", text };
  return { kind: "other", text };
}

function parseConsoleLogDiagnostics(consolePath: string): ConsoleLogDiagnostics {
  const raw = readOptionalFile(consolePath);
  if (!raw) return { errorCount: 0, warnCount: 0, recentErrors: [] };

  let errorCount = 0;
  let warnCount = 0;
  const recentErrors: string[] = [];
  const parsed = Schema.decodeOption(JsonFromString)(raw);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return { errorCount, warnCount, recentErrors };
  }
  for (const entry of parsed.value) {
    const classified = classifyConsoleLogEntry(entry);
    if (classified.kind === "error") {
      errorCount++;
      if (classified.text) recentErrors.push(sanitizeDiagnosticText(classified.text));
    } else if (classified.kind === "warn") {
      warnCount++;
    }
  }
  return { errorCount, warnCount, recentErrors: recentErrors.slice(-5) };
}

function formatJsErrorEntry(entry: Schema.Json): string | undefined {
  if (typeof entry === "string") return entry;
  if (isJsonObject(entry)) {
    const msg = asJsonString(entry["message"]) ?? asJsonString(entry["text"]);
    if (msg) return msg;
  }
  return JSON.stringify(entry);
}

function parseJsErrorDiagnostics(jsErrPath: string): JsErrorDiagnostics {
  const raw = readOptionalFile(jsErrPath);
  if (!raw) return { errorCount: 0, recentErrors: [] };

  const parsed = Schema.decodeOption(JsonFromString)(raw);
  if (Option.isNone(parsed) || !Array.isArray(parsed.value)) {
    return { errorCount: 0, recentErrors: [] };
  }
  const errs = parsed.value;
  const recentErrors: string[] = [];
  for (const e of errs.slice(-5)) {
    const msg = formatJsErrorEntry(e);
    if (msg) recentErrors.push(sanitizeDiagnosticText(msg));
  }
  return { errorCount: errs.length, recentErrors };
}

function collectRuntimeDiagnostics(artifactDir: string): RuntimeDiagnosticsSummary | undefined {
  const consolePath = join(artifactDir, "console-logs.json");
  const jsErrPath = join(artifactDir, "js-errors.json");
  if (!existsSync(consolePath) && !existsSync(jsErrPath)) return undefined;

  const consoleDiag = parseConsoleLogDiagnostics(consolePath);
  const jsDiag = parseJsErrorDiagnostics(jsErrPath);

  if (consoleDiag.errorCount === 0 && consoleDiag.warnCount === 0 && jsDiag.errorCount === 0) {
    return undefined;
  }
  return {
    consoleErrorCount: consoleDiag.errorCount,
    consoleWarnCount: consoleDiag.warnCount,
    recentConsoleErrors: consoleDiag.recentErrors,
    jsErrorCount: jsDiag.errorCount,
    recentJsErrors: jsDiag.recentErrors,
  };
}

/**
 * Create a structured failure bundle JSON for a failed flow.
 */
export function createFailureBundle(
  flowName: string,
  platform: string,
  steps: StepResult[],
  error: FlowError,
  artifactDir: string,
  attachments?: Attachment[],
  flowPath?: string,
): FailureBundle {
  const { failedStep, lastPassedStep } = findStepPair(steps);
  const selectorContext = buildSelectorContext(failedStep, error, artifactDir);
  const reproCommand = buildReproCommand(flowName, platform, flowPath);
  const runtimeDiagnostics = collectRuntimeDiagnostics(artifactDir);

  const bundle: FailureBundle = {
    schemaVersion: 1,
    flow: flowName,
    platform,
    timestamp: new Date().toISOString(),
    failedStep,
    lastPassedStep,
    steps: steps.map((s, index) => ({
      index,
      command: s.command,
      selector: s.selector ?? null,
      durationMs: s.durationMs,
      status: s.status,
      ...ifDefined(s.error, (v) => ({ error: browserRedactor.redact(v) })),
    })),
    error: {
      message: browserRedactor.redact(error.message),
      category: error.category,
      ...ifDefined(error.suggestion, (defined) => ({
        suggestion: browserRedactor.redact(defined),
      })),
      ...ifDefined(error.errorCode, (defined) => ({ errorCode: defined })),
      ...ifTruthy(error.location, (v) => ({ location: v })),
      ...ifTruthy(error.codeFrame, (v) => ({ codeFrame: browserRedactor.redact(v) })),
    },
    ...ifDefined(selectorContext, (value) => ({ selectorContext: value })),
    ...ifTruthy(runtimeDiagnostics, (v) => ({ runtimeDiagnostics: v })),
    artifacts: buildArtifactMap(attachments),
    reproCommand,
    durationMs: steps.reduce((sum, s) => sum + s.durationMs, 0),
  };

  return bundle;
}

/**
 * Write a failure bundle to disk as JSON.
 */
export function writeFailureBundle(bundle: FailureBundle, artifactDir: string): string {
  const path = join(artifactDir, "failure-bundle.json");
  writeFileSync(path, JSON.stringify(bundle, null, 2), "utf-8");
  return path;
}
