import type { PromiseApp } from "../api/app.js";
import { isRecord } from "../core/type-guards.js";
import type { Element } from "../schemas/element.js";
import type { Platform, Selector } from "../schemas/selector.js";
import { flattenElements } from "../smart/element-matcher.js";
import {
  buildDefaultUiActions,
  createRng,
  fuzzActionKey,
  type ActionGenerator,
  type DiscoveredControl,
  type FuzzAction,
} from "./actions.js";
import { exportFuzzTraceToFlow } from "./export-flow.js";
import {
  createExtractorContext,
  extract,
  type ExtractorCell,
  type FuzzStateSnapshot,
} from "./extract.js";
import { always, createPropertyEvaluator, type Formula, type PropertyEvaluator } from "./ltl.js";
import { shrinkFailingTrace, type ShrinkOptions, type ShrinkReason } from "./shrink.js";

/** Complete specification for a property-based fuzz run. */
export interface FuzzSpec {
  readonly name?: string;
  readonly extractors?: readonly ExtractorCell<unknown>[];
  readonly properties: Readonly<Record<string, Formula>>;
  readonly actions?: ActionGenerator<FuzzAction>;
  readonly fuzzStrings?: readonly string[];
  /** Include the built-in web safety invariants alongside custom properties (default: true). */
  readonly includeDefaultProperties?: boolean;
  /** Optional hook executed in the page context to populate `state.custom`. */
  readonly customStateScript?: string;
}

export function defineFuzzSpec(spec: FuzzSpec): FuzzSpec {
  return spec;
}

/** Built-in state cell bound automatically to the active fuzz run's snapshot. */
export const fuzzState: ExtractorCell<FuzzStateSnapshot> = extract("state", (snapshot) => snapshot);

/**
 * Default zero-config web safety invariants:
 * no uncaught JS errors, no console errors (optional), no HTTP 5xx responses, no broken images.
 */
export function defaultWebProperties(
  stateCell: ExtractorCell<FuzzStateSnapshot> = fuzzState,
  options?: { readonly allowConsoleErrors?: boolean },
): Record<string, Formula> {
  const props: Record<string, Formula> = {
    "no-uncaught-page-errors": always(() => stateCell.current.pageErrors.length === 0),
    "no-server-5xx": always(() =>
      stateCell.current.failedResponses.every((res) => res.status < 500),
    ),
    "no-broken-images": always(() => stateCell.current.brokenImages === 0),
  };
  if (!options?.allowConsoleErrors) {
    props["no-console-errors"] = always(() => stateCell.current.consoleErrors.length === 0);
  }
  return props;
}

export interface FuzzRunOptions {
  readonly app: PromiseApp;
  readonly platform: Platform;
  readonly startUrl?: string;
  readonly seed?: number;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly spec?: FuzzSpec;
  readonly allowedOrigins?: readonly string[];
  readonly allowConsoleErrors?: boolean;
  readonly shrink?: boolean;
  readonly shrinkOptions?: ShrinkOptions;
  /** Reset the app back to clean initial state between shrink replay candidates. */
  readonly resetApp?: () => Promise<void>;
  /** Native hierarchy reader for mobile/desktop targets without a DOM. */
  readonly dumpNativeHierarchy?: () => Promise<Element>;
  /** Stop immediately upon the first property violation (default: true). */
  readonly exitOnViolation?: boolean;
  readonly onStep?: (info: {
    readonly step: number;
    readonly action: FuzzAction;
    readonly url: string;
    readonly uniqueStates: number;
  }) => void;
  readonly onViolation?: (violation: FuzzViolation) => void;
}

export interface FuzzViolation {
  readonly propertyName: string;
  readonly reason: string;
  readonly step: number;
  readonly elapsedMs: number;
  readonly url: string;
  readonly originalTrace: readonly FuzzAction[];
  readonly shrunkTrace: readonly FuzzAction[];
  readonly shrinkAttempts: number;
  readonly shrinkReason?: ShrinkReason;
  readonly flowCode: string;
}

export interface FuzzRunResult {
  readonly seed: number;
  readonly platform: Platform;
  readonly steps: number;
  readonly durationMs: number;
  readonly actionsPerSecond: number;
  readonly uniqueStates: number;
  readonly visitedUrls: readonly string[];
  readonly violations: readonly FuzzViolation[];
  readonly flowCode?: string;
  readonly endReason: "violation" | "max-steps" | "timeout" | "no-actions" | "error";
  readonly error?: string;
}

interface RawDomSnapshot {
  readonly url: string;
  readonly title: string;
  readonly brokenImages: number;
  readonly domTextLength: number;
  readonly failedResponses: readonly { readonly url: string; readonly status: number }[];
  readonly controls: readonly RawDomControl[];
  readonly custom: Record<string, unknown>;
}

interface RawDomControl {
  readonly kind: "button" | "link" | "input" | "checkbox" | "select" | "other";
  readonly testId?: string;
  readonly id?: string;
  readonly name?: string;
  readonly label?: string;
  readonly role?: string;
  readonly text?: string;
  readonly href?: string;
  readonly inputType?: string;
}

const DOM_INSPECT_SCRIPT = `(customExpr) => {
  if (!window.__SPANA_FUZZ_HOOKED__) {
    window.__SPANA_FUZZ_HOOKED__ = true;
    window.__SPANA_FUZZ_5XX__ = [];
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        if (res && res.status >= 500 && window.__SPANA_FUZZ_5XX__.length < 20) {
          window.__SPANA_FUZZ_5XX__.push({ url: String(res.url || args[0] || ""), status: res.status });
        }
        return res;
      };
    }
  }
  const visible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  };
  const controls = [];
  const els = document.querySelectorAll("a[href], button, input, textarea, select, [role='button'], [role='link'], [role='tab'], [role='checkbox'], [role='switch']");
  for (const el of els) {
    if (controls.length >= 80) break;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    if (!visible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    let kind = "other";
    if (tag === "a" || el.getAttribute("role") === "link") kind = "link";
    else if (tag === "input" && (inputType === "checkbox" || inputType === "radio")) kind = "checkbox";
    else if (tag === "input" || tag === "textarea") kind = "input";
    else if (tag === "select") kind = "select";
    else if (tag === "button" || el.getAttribute("role") === "button" || el.getAttribute("role") === "tab" || el.getAttribute("role") === "switch") kind = "button";
    const text = (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 60);
    const label = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || text || "").slice(0, 60);
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id") || undefined;
    const id = el.id || undefined;
    const role = el.getAttribute("role") || (tag === "button" ? "button" : tag === "a" ? "link" : undefined);
    const href = tag === "a" ? el.getAttribute("href") || undefined : undefined;
    const name = el.getAttribute("name") || undefined;
    controls.push({ kind, testId, id, name, label: label || undefined, role, text: text || undefined, href, inputType: inputType || undefined });
  }
  const imgs = document.querySelectorAll("img");
  let brokenImages = 0;
  for (const img of imgs) {
    if (img.complete && img.naturalWidth === 0 && img.getAttribute("src")) brokenImages++;
  }
  let custom = {};
  if (customExpr) {
    try {
      const fn = new Function("return (" + customExpr + ")");
      const out = fn();
      if (out && typeof out === "object") custom = out;
    } catch (e) {
      custom = { __error: e instanceof Error ? e.message : String(e) };
    }
  }
  return {
    url: location.href,
    title: document.title || "",
    brokenImages,
    domTextLength: (document.body?.innerText || "").length,
    failedResponses: Array.isArray(window.__SPANA_FUZZ_5XX__) ? window.__SPANA_FUZZ_5XX__.slice() : [],
    controls,
    custom,
  };
}`;

function parseRawDomControl(raw: unknown): RawDomControl | null {
  if (!isRecord(raw)) return null;
  const kind = raw["kind"];
  if (
    kind !== "button" &&
    kind !== "link" &&
    kind !== "input" &&
    kind !== "checkbox" &&
    kind !== "select" &&
    kind !== "other"
  ) {
    return null;
  }
  return {
    kind,
    ...(typeof raw["testId"] === "string" ? { testId: raw["testId"] } : {}),
    ...(typeof raw["id"] === "string" ? { id: raw["id"] } : {}),
    ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
    ...(typeof raw["label"] === "string" ? { label: raw["label"] } : {}),
    ...(typeof raw["role"] === "string" ? { role: raw["role"] } : {}),
    ...(typeof raw["text"] === "string" ? { text: raw["text"] } : {}),
    ...(typeof raw["href"] === "string" ? { href: raw["href"] } : {}),
    ...(typeof raw["inputType"] === "string" ? { inputType: raw["inputType"] } : {}),
  };
}

function selectorForDomControl(ctrl: RawDomControl): Selector | null {
  if (ctrl.testId) return { testID: ctrl.testId };
  if (ctrl.id) return { css: `#${ctrl.id.replaceAll(/[^A-Za-z0-9_-]/g, "\\$&")}` };
  if (ctrl.role && ctrl.label) return { role: ctrl.role, name: ctrl.label };
  if (ctrl.text) return { text: ctrl.text, exact: true };
  if (ctrl.name) return { css: `[name=${JSON.stringify(ctrl.name)}]` };
  return null;
}

function toDiscoveredControls(rawControls: readonly RawDomControl[]): DiscoveredControl[] {
  const out: DiscoveredControl[] = [];
  const seen = new Set<string>();
  for (const ctrl of rawControls) {
    const selector = selectorForDomControl(ctrl);
    if (!selector) continue;
    const key = JSON.stringify(selector);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: ctrl.kind,
      selector,
      key,
      ...(ctrl.label ? { label: ctrl.label } : {}),
      ...(ctrl.href ? { href: ctrl.href } : {}),
      ...(ctrl.inputType ? { inputType: ctrl.inputType } : {}),
    });
  }
  return out;
}

function validNonnegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseRawDomSnapshot(value: unknown, fallbackUrl: string): RawDomSnapshot {
  if (!isRecord(value)) {
    return {
      url: fallbackUrl,
      title: "",
      brokenImages: 0,
      domTextLength: 0,
      failedResponses: [],
      controls: [],
      custom: {},
    };
  }
  const rawFailed = Array.isArray(value["failedResponses"]) ? value["failedResponses"] : [];
  const failedResponses: { url: string; status: number }[] = [];
  for (const item of rawFailed) {
    if (!isRecord(item) || typeof item["url"] !== "string") continue;
    const status = validNonnegativeInteger(item["status"]);
    if (status !== undefined) failedResponses.push({ url: item["url"], status });
  }
  const rawControls = Array.isArray(value["controls"]) ? value["controls"] : [];
  const controls: RawDomControl[] = [];
  for (const item of rawControls) {
    const parsed = parseRawDomControl(item);
    if (parsed) controls.push(parsed);
  }
  return {
    url: typeof value["url"] === "string" ? value["url"] : fallbackUrl,
    title: typeof value["title"] === "string" ? value["title"] : "",
    brokenImages: validNonnegativeInteger(value["brokenImages"]) ?? 0,
    domTextLength: validNonnegativeInteger(value["domTextLength"]) ?? 0,
    failedResponses,
    controls,
    custom: isRecord(value["custom"]) ? { ...value["custom"] } : {},
  };
}

function controlsFromNativeTree(root: Element): DiscoveredControl[] {
  const out: DiscoveredControl[] = [];
  const seen = new Set<string>();
  for (const el of flattenElements(root)) {
    if (out.length >= 60) break;
    if (el.visible === false || el.enabled === false) continue;
    if (!el.clickable && !el.editable) continue;
    let selector: Selector | null = null;
    if (el.id) selector = { testID: el.id };
    else if (el.accessibilityLabel) selector = { accessibilityLabel: el.accessibilityLabel };
    else if (el.text && el.text.trim().length > 0 && el.text.trim().length <= 50) {
      selector = { text: el.text.trim(), exact: true };
    }
    if (!selector) continue;
    const key = JSON.stringify(selector);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: el.editable ? "input" : "button",
      selector,
      key,
      ...(el.text ? { label: el.text.slice(0, 60) } : {}),
    });
  }
  return out;
}

function computeStateFingerprint(
  url: string,
  title: string,
  domTextLength: number,
  controls: readonly DiscoveredControl[],
): string {
  const keys = controls
    .map((c) => c.key)
    .toSorted()
    .slice(0, 40)
    .join("|");
  return `${url}|${title}|${domTextLength}#${keys}`;
}

function deriveAllowedOrigins(
  startUrl: string | undefined,
  explicit?: readonly string[],
): string[] {
  if (explicit && explicit.length > 0) return [...explicit];
  if (!startUrl) return [];
  try {
    return [new URL(startUrl).origin];
  } catch {
    return [];
  }
}

interface CaptureBaseline {
  consoleOffset: number;
  jsErrorOffset: number;
}

async function readDiagnosticOffsets(app: PromiseApp): Promise<CaptureBaseline> {
  const [logs, errors] = await Promise.all([
    app.getConsoleLogs().catch(() => []),
    app.getJSErrors().catch(() => []),
  ]);
  return { consoleOffset: logs.length, jsErrorOffset: errors.length };
}

async function captureState(
  options: FuzzRunOptions,
  step: number,
  elapsedMs: number,
  baseline: CaptureBaseline,
): Promise<{ snapshot: FuzzStateSnapshot; controls: DiscoveredControl[] }> {
  const isNative = options.platform === "android" || options.platform === "ios";
  if (isNative && options.dumpNativeHierarchy) {
    const root = await options.dumpNativeHierarchy();
    const controls = controlsFromNativeTree(root);
    return {
      snapshot: {
        step,
        elapsedMs,
        url: options.startUrl ?? "",
        title: "",
        platform: options.platform,
        consoleErrors: [],
        pageErrors: [],
        failedResponses: [],
        brokenImages: 0,
        domTextLength: 0,
        interactiveCount: controls.length,
        custom: {},
      },
      controls,
    };
  }

  const customExpr = options.spec?.customStateScript ?? "";
  const [rawDom, consoleLogs, jsErrors] = await Promise.all([
    options.app
      .evaluate(`(${DOM_INSPECT_SCRIPT})(${JSON.stringify(customExpr)})`)
      .catch(() => null),
    options.app.getConsoleLogs().catch(() => []),
    options.app.getJSErrors().catch(() => []),
  ]);
  const dom = parseRawDomSnapshot(rawDom, options.startUrl ?? "");
  const consoleErrors = consoleLogs
    .slice(baseline.consoleOffset)
    .filter((entry) => entry.type === "error")
    .map((entry) => entry.text);
  const pageErrors = jsErrors.slice(baseline.jsErrorOffset).map((entry) => entry.message);
  const controls = toDiscoveredControls(dom.controls);

  return {
    snapshot: {
      step,
      elapsedMs,
      url: dom.url,
      title: dom.title,
      platform: options.platform,
      consoleErrors,
      pageErrors,
      failedResponses: dom.failedResponses,
      brokenImages: dom.brokenImages,
      domTextLength: dom.domTextLength,
      interactiveCount: controls.length,
      custom: dom.custom,
    },
    controls,
  };
}

async function executeAction(app: PromiseApp, action: FuzzAction): Promise<void> {
  const actionOpts = { timeout: 2_500 };
  switch (action.kind) {
    case "tap":
      await app.tap(action.selector, actionOpts);
      return;
    case "fill":
      await app.fill(action.selector, action.value, actionOpts);
      return;
    case "pressKey":
      await app.pressKey(action.key);
      return;
    case "scroll":
      await app.scroll(action.direction);
      return;
    case "back":
      await app.back();
      return;
    case "openLink":
      await app.openLink(action.url);
      return;
    case "wait":
      await new Promise((resolveWait) => {
        setTimeout(resolveWait, Math.max(0, Math.round(action.ms)));
      });
      return;
    case "custom":
      await action.run(app);
      return;
  }
}

function buildProperties(
  spec: FuzzSpec | undefined,
  allowConsoleErrors: boolean,
): Record<string, Formula> {
  const includeDefaults = spec?.includeDefaultProperties ?? true;
  const base = includeDefaults ? defaultWebProperties(fuzzState, { allowConsoleErrors }) : {};
  return spec ? { ...base, ...spec.properties } : base;
}

function buildEvaluators(props: Readonly<Record<string, Formula>>): PropertyEvaluator[] {
  return Object.entries(props).map(([name, formula]) => createPropertyEvaluator(name, formula));
}

function evaluateStep(
  evaluators: readonly PropertyEvaluator[],
  extractorCtx: ReturnType<typeof createExtractorContext<FuzzStateSnapshot>>,
  elapsedMs: number,
): { propertyName: string; reason: string } | null {
  return extractorCtx.runWith(() => {
    for (const evaluator of evaluators) {
      const result = evaluator.step(elapsedMs);
      if (result.status === "false") {
        return {
          propertyName: evaluator.name,
          reason: result.reason ?? `${evaluator.name} violated`,
        };
      }
    }
    return null;
  });
}

function finalizeEvaluators(
  evaluators: readonly PropertyEvaluator[],
  extractorCtx: ReturnType<typeof createExtractorContext<FuzzStateSnapshot>>,
): { propertyName: string; reason: string } | null {
  return extractorCtx.runWith(() => {
    for (const evaluator of evaluators) {
      const result = evaluator.finalize();
      if (result.status === "false") {
        return {
          propertyName: evaluator.name,
          reason: result.reason ?? `${evaluator.name} violated at end of trace`,
        };
      }
    }
    return null;
  });
}

async function replayMatchesViolation(
  options: FuzzRunOptions,
  props: Readonly<Record<string, Formula>>,
  extractorCtx: ReturnType<typeof createExtractorContext<FuzzStateSnapshot>>,
  targetProperty: string,
  candidate: readonly FuzzAction[],
): Promise<boolean> {
  if (!options.resetApp) return false;
  await options.resetApp();
  const baseline = await readDiagnosticOffsets(options.app);
  extractorCtx.reset();
  const targetFormula = props[targetProperty];
  if (!targetFormula) return false;
  const evaluator = createPropertyEvaluator(targetProperty, targetFormula);
  const start = performance.now();

  const initial = await captureState(options, 0, 0, baseline);
  extractorCtx.update(initial.snapshot);
  const initVerdict = extractorCtx.runWith(() => evaluator.step(0));
  if (initVerdict.status === "false") return true;

  for (let i = 0; i < candidate.length; i++) {
    const action = candidate[i];
    if (!action) continue;
    try {
      await executeAction(options.app, action);
    } catch {
      // Action may fail to find a control removed by shrinking — continue checking remaining steps.
      continue;
    }
    const elapsedMs = performance.now() - start;
    const snap = await captureState(options, i + 1, elapsedMs, baseline);
    extractorCtx.update(snap.snapshot);
    const verdict = extractorCtx.runWith(() => evaluator.step(elapsedMs));
    if (verdict.status === "false") return true;
  }

  return extractorCtx.runWith(() => evaluator.finalize().status === "false");
}

/**
 * Run a deterministic, zero-LLM property-based fuzzing session against any Spana target.
 * Extracts state after each action, checks 3-valued LTL temporal properties, shrinks the
 * failing trace with `ddmin` when `resetApp` is supplied, and exports a runnable `.flow.ts`.
 */
export async function runFuzzSession(options: FuzzRunOptions): Promise<FuzzRunResult> {
  const seed = options.seed ?? Math.floor(Math.random() * 0xffffffff);
  const rng = createRng(seed);
  const maxSteps = options.maxSteps ?? 100;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const allowedOrigins = deriveAllowedOrigins(options.startUrl, options.allowedOrigins);
  const exitOnViolation = options.exitOnViolation ?? true;
  const props = buildProperties(options.spec, options.allowConsoleErrors ?? false);
  const extractorCtx = createExtractorContext([fuzzState, ...(options.spec?.extractors ?? [])]);
  const evaluators = buildEvaluators(props);

  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  const baseline = await readDiagnosticOffsets(options.app);
  const trace: FuzzAction[] = [];
  const violations: FuzzViolation[] = [];
  const actionCounts = new Map<string, number>();
  const staleActionCounts = new Map<string, number>();
  const visitedUrls = new Set<string>();
  const uniqueStates = new Set<string>();
  let stepsExecuted = 0;
  let endReason: FuzzRunResult["endReason"] = "max-steps";

  const recordViolation = async (
    hit: { propertyName: string; reason: string },
    url: string,
    elapsedMs: number,
  ): Promise<FuzzViolation> => {
    const originalTrace = [...trace];
    let shrunkTrace: readonly FuzzAction[] = originalTrace;
    let shrinkAttempts = 0;
    let shrinkReason: ShrinkReason | undefined;

    if (options.shrink !== false && options.resetApp) {
      const shrinkRes = await shrinkFailingTrace(
        originalTrace,
        (candidate) =>
          replayMatchesViolation(options, props, extractorCtx, hit.propertyName, candidate),
        options.shrinkOptions,
      );
      shrunkTrace = shrinkRes.shrunk;
      shrinkAttempts = shrinkRes.attempts;
      shrinkReason = shrinkRes.reason;
    }

    const flowCode = exportFuzzTraceToFlow({
      seed,
      platform: options.platform,
      ...(options.startUrl ? { startUrl: options.startUrl } : {}),
      propertyName: hit.propertyName,
      reason: hit.reason,
      originalSteps: originalTrace.length,
      actions: shrunkTrace,
    });
    const violation: FuzzViolation = {
      propertyName: hit.propertyName,
      reason: hit.reason,
      step: stepsExecuted,
      elapsedMs,
      url,
      originalTrace,
      shrunkTrace,
      shrinkAttempts,
      ...(shrinkReason ? { shrinkReason } : {}),
      flowCode,
    };
    violations.push(violation);
    options.onViolation?.(violation);
    return violation;
  };

  let current = await captureState(options, 0, 0, baseline);
  extractorCtx.update(current.snapshot);
  if (current.snapshot.url) visitedUrls.add(current.snapshot.url);
  let lastFingerprint = computeStateFingerprint(
    current.snapshot.url,
    current.snapshot.title,
    current.snapshot.domTextLength,
    current.controls,
  );
  uniqueStates.add(lastFingerprint);

  const initialHit = evaluateStep(evaluators, extractorCtx, 0);
  if (initialHit) {
    await recordViolation(initialHit, current.snapshot.url, 0);
    endReason = "violation";
  }

  while (endReason === "max-steps" && stepsExecuted < maxSteps) {
    if (performance.now() >= deadline) {
      endReason = "timeout";
      break;
    }
    const sampleDefaultAction = (): FuzzAction | undefined => {
      const tree = buildDefaultUiActions(current.controls, {
        allowedOrigins,
        actionCounts,
        staleActionCounts,
        visitedUrls,
        currentUrl: current.snapshot.url,
        ...(options.spec?.fuzzStrings ? { fuzzStrings: options.spec.fuzzStrings } : {}),
        rng,
      });
      if ("value" in tree) return tree.value;
      const active = tree.branches.filter(([w]) => w > 0);
      if (active.length === 0) return undefined;
      const picked = rng.pickWeighted(active);
      return "value" in picked ? picked.value : undefined;
    };
    const candidate = options.spec?.actions
      ? extractorCtx.runWith(() => options.spec?.actions?.sample(rng))
      : sampleDefaultAction();

    if (!candidate) {
      endReason = "no-actions";
      break;
    }

    const key = fuzzActionKey(candidate);
    actionCounts.set(key, (actionCounts.get(key) ?? 0) + 1);
    try {
      await executeAction(options.app, candidate);
    } catch {
      // Transient action failure (detached element or covered control) — mark stale and continue.
      staleActionCounts.set(key, (staleActionCounts.get(key) ?? 0) + 1);
      continue;
    }

    stepsExecuted++;
    trace.push(candidate);
    const elapsedMs = performance.now() - startedAt;
    current = await captureState(options, stepsExecuted, elapsedMs, baseline);
    extractorCtx.update(current.snapshot);
    if (current.snapshot.url) visitedUrls.add(current.snapshot.url);
    const fingerprint = computeStateFingerprint(
      current.snapshot.url,
      current.snapshot.title,
      current.snapshot.domTextLength,
      current.controls,
    );
    if (fingerprint === lastFingerprint) {
      staleActionCounts.set(key, (staleActionCounts.get(key) ?? 0) + 1);
    } else {
      uniqueStates.add(fingerprint);
      lastFingerprint = fingerprint;
    }

    options.onStep?.({
      step: stepsExecuted,
      action: candidate,
      url: current.snapshot.url,
      uniqueStates: uniqueStates.size,
    });

    const hit = evaluateStep(evaluators, extractorCtx, elapsedMs);
    if (hit) {
      await recordViolation(hit, current.snapshot.url, elapsedMs);
      if (exitOnViolation) {
        endReason = "violation";
        break;
      }
    }
  }

  if (violations.length === 0) {
    const finalHit = finalizeEvaluators(evaluators, extractorCtx);
    if (finalHit) {
      await recordViolation(finalHit, current.snapshot.url, performance.now() - startedAt);
      endReason = "violation";
    }
  }

  const durationMs = performance.now() - startedAt;
  const actionsPerSecond =
    durationMs > 0 ? Math.round((stepsExecuted / (durationMs / 1000)) * 10) / 10 : 0;
  const firstFlowCode = violations[0]?.flowCode;

  return {
    seed,
    platform: options.platform,
    steps: stepsExecuted,
    durationMs: Math.round(durationMs * 100) / 100,
    actionsPerSecond,
    uniqueStates: uniqueStates.size,
    visitedUrls: [...visitedUrls],
    violations,
    ...(firstFlowCode !== undefined ? { flowCode: firstFlowCode } : {}),
    endReason,
  };
}
