import { ifDefined, ifTruthy } from "../core/compact.js";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { asOptString, isRecord } from "../core/type-guards.js";
import type { StepResult, FlowError, Attachment } from "./types.js";

interface BundleStep {
  index: number;
  command: string;
  selector: unknown;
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
    attempted: unknown;
    nearbyAlternatives: string[];
  };
  /** Argent-inspired inline runtime diagnostics (console errors + JS exceptions) for rapid agent triage. */
  runtimeDiagnostics?: RuntimeDiagnosticsSummary;
  artifacts: Record<string, string>;
  reproCommand: string;
  durationMs: number;
  selectorWarnings?: Array<{ rule: string; stepIndex?: number; message: string }>;
}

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
function extractIdentifiers(hierarchyJson: string): { testIDs: string[]; texts: string[] } {
  const testIDs: string[] = [];
  const texts: string[] = [];

  try {
    const root: unknown = JSON.parse(hierarchyJson);
    const queue: unknown[] = [root];
    while (queue.length > 0) {
      const node = queue.pop();
      if (!isRecord(node)) continue;
      const testID = asOptString(node["testID"]);
      if (testID) testIDs.push(testID);
      const text = asOptString(node["text"]);
      if (text) texts.push(text);
      const children = node["children"];
      if (Array.isArray(children)) {
        for (const child of children) queue.push(child);
      }
    }
  } catch {
    // Invalid JSON — return empty
  }

  return { testIDs, texts };
}

/**
 * Find selectors in the hierarchy that are similar to the attempted selector.
 * Returns up to 5 matches ranked by relevance.
 */
export function findNearbySelectors(attempted: unknown, hierarchyJson: string | null): string[] {
  if (!hierarchyJson) return [];

  const { testIDs, texts } = extractIdentifiers(hierarchyJson);

  let target: string;
  let candidates: string[];

  if (typeof attempted === "string") {
    // Bare string — search both testIDs and texts
    target = attempted.toLowerCase();
    candidates = [...testIDs, ...texts];
  } else if (isRecord(attempted)) {
    const sel = attempted;
    if (typeof sel.testID === "string") {
      target = sel.testID.toLowerCase();
      candidates = testIDs;
    } else if (typeof sel.text === "string") {
      target = sel.text.toLowerCase();
      candidates = texts;
    } else if (typeof sel.accessibilityLabel === "string") {
      target = sel.accessibilityLabel.toLowerCase();
      candidates = [...testIDs, ...texts];
    } else {
      return [];
    }
  } else {
    return [];
  }

  // Score each candidate: substring match (score 0) beats edit distance
  const scored = candidates
    .filter((c) => c !== target) // exclude exact match
    .map((c) => {
      const cl = c.toLowerCase();
      const substringMatch = cl.includes(target) || target.includes(cl);
      const dist = levenshtein(target, cl);
      return { value: c, score: substringMatch ? 0 : dist };
    })
    .filter((s) => s.score <= 5)
    .toSorted((a, b) => a.score - b.score);

  // Deduplicate and take top 5
  const seen = new Set<string>();
  const results: string[] = [];
  for (const s of scored) {
    if (!seen.has(s.value)) {
      seen.add(s.value);
      results.push(s.value);
      if (results.length >= 5) break;
    }
  }

  return results;
}

/**
 * Build the artifact map from attachment list — maps type to relative filename.
 */
function buildArtifactMap(attachments: Attachment[] | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!attachments) return map;

  for (const att of attachments) {
    const filename = basename(att.path);
    if (filename === "screenshot.png") map.screenshot = filename;
    else if (filename === "hierarchy.json") map.hierarchy = filename;
    else if (filename === "console-logs.json") map.consoleLogs = filename;
    else if (filename === "js-errors.json") map.jsErrors = filename;
    else if (filename === "network.har") map.har = filename;
    else if (filename === "driver-logs.txt") map.driverLogs = filename;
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
  return includeError ? { ...base, error: entry.error } : base;
}

function findStepPair(steps: StepResult[]): {
  failedStep: BundleStep | null;
  lastPassedStep: BundleStep | null;
} {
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
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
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

function extractConsoleLevel(entry: Record<string, unknown>): string {
  return (asOptString(entry["type"]) ?? asOptString(entry["level"]) ?? "").toLowerCase();
}

function classifyConsoleLogEntry(entry: unknown): { kind: "error" | "warn" | "other"; text: string } {
  if (!isRecord(entry)) return { kind: "other", text: "" };
  const lvl = extractConsoleLevel(entry);
  const text = asOptString(entry["text"]) ?? asOptString(entry["message"]) ?? "";
  if (lvl === "error") return { kind: "error", text };
  if (lvl === "warn" || lvl === "warning") return { kind: "warn", text };
  return { kind: "other", text };
}

function parseConsoleLogDiagnostics(consolePath: string): {
  errorCount: number;
  warnCount: number;
  recentErrors: string[];
} {
  const raw = readOptionalFile(consolePath);
  if (!raw) return { errorCount: 0, warnCount: 0, recentErrors: [] };

  let errorCount = 0;
  let warnCount = 0;
  const recentErrors: string[] = [];
  try {
    const logs: unknown = JSON.parse(raw);
    if (!Array.isArray(logs)) return { errorCount, warnCount, recentErrors };
    for (const entry of logs) {
      const classified = classifyConsoleLogEntry(entry);
      if (classified.kind === "error") {
        errorCount++;
        if (classified.text) recentErrors.push(classified.text);
      } else if (classified.kind === "warn") {
        warnCount++;
      }
    }
  } catch {
    // Ignore malformed console log artifact
  }
  return { errorCount, warnCount, recentErrors: recentErrors.slice(-5) };
}

function formatJsErrorEntry(entry: unknown): string | undefined {
  if (isRecord(entry)) {
    const msg = asOptString(entry["message"]) ?? asOptString(entry["text"]);
    if (msg) return msg;
  }
  return JSON.stringify(entry);
}

function parseJsErrorDiagnostics(jsErrPath: string): {
  errorCount: number;
  recentErrors: string[];
} {
  const raw = readOptionalFile(jsErrPath);
  if (!raw) return { errorCount: 0, recentErrors: [] };

  let errorCount = 0;
  const recentErrors: string[] = [];
  try {
    const errs: unknown = JSON.parse(raw);
    if (!Array.isArray(errs)) return { errorCount, recentErrors };
    errorCount = errs.length;
    for (const e of errs.slice(-5)) {
      const msg = formatJsErrorEntry(e);
      if (msg) recentErrors.push(msg);
    }
  } catch {
    // Ignore malformed js error artifact
  }
  return { errorCount, recentErrors };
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
      ...ifDefined(s.error, (v) => ({ error: v })),
    })),
    error: {
      message: error.message,
      category: error.category,
      suggestion: error.suggestion,
      errorCode: error.errorCode,
      ...ifTruthy(error.location, (v) => ({ location: v })),
      ...ifTruthy(error.codeFrame, (v) => ({ codeFrame: v })),
    },
    selectorContext,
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
