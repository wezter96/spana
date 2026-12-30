import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Predicate } from "effect";
import type { AccessibilityViolation } from "../core/accessibility-audit.js";
import { readBaseline, resolveBaselinePath, writeBaseline } from "../core/baseline-manager.js";
import { ifTruthyItems, optionalItems } from "../core/compact.js";
import { applyMask, cropToElement } from "../core/screenshot-compare.js";
import type { CaptureMetrics, RawDriverService } from "../drivers/raw-driver.js";
import {
  DriverError,
  type ElementNotFoundError,
  type WaitTimeoutError,
  formatError as formatUnknownError,
} from "../errors.js";
import type { Element } from "../schemas/element.js";
import type { ExtendedSelector, Platform } from "../schemas/selector.js";
import { waitForElement, type WaitOptions } from "./auto-wait.js";
import type { HierarchyCache } from "./hierarchy-cache.js";

interface AxeAuditOptions {
  rules?: string[];
  disableRules?: string[];
  tags?: string[];
  targetSelector?: string;
  includeSelectors?: string[];
  excludeSelectors?: string[];
}

interface AxeResult {
  violations: Array<{
    id: string;
    impact: string | null;
    description: string;
    helpUrl: string;
    tags: string[];
    nodes: Array<{ target: string[]; html: string; failureSummary: string }>;
  }>;
}

function toAccessibilitySeverity(
  impact: string | null | undefined,
): AccessibilityViolation["severity"] {
  switch (impact) {
    case "critical":
    case "serious":
    case "moderate":
    case "minor":
      return impact;
    default:
      return "minor";
  }
}

function buildAxeContext(options: AxeAuditOptions): string {
  const axeContext: Record<string, string[][]> = {};
  const includes = [
    ...ifTruthyItems(options.targetSelector, (t) => [t]),
    ...optionalItems(options.includeSelectors),
  ];
  if (includes.length > 0) {
    axeContext["include"] = includes.map((s) => [s]);
  }
  if (options.excludeSelectors && options.excludeSelectors.length > 0) {
    axeContext["exclude"] = options.excludeSelectors.map((s) => [s]);
  }
  return Object.keys(axeContext).length > 0 ? JSON.stringify(axeContext) : "document";
}

function buildAxeOptions(options: AxeAuditOptions): Record<string, unknown> {
  const axeOptions: Record<string, unknown> = { resultTypes: ["violations"] };
  const rulesConfig: Record<string, { enabled: boolean }> = {};
  for (const r of options.rules ?? []) rulesConfig[r] = { enabled: true };
  for (const r of options.disableRules ?? []) rulesConfig[r] = { enabled: false };
  if (Object.keys(rulesConfig).length > 0) {
    axeOptions["rules"] = rulesConfig;
  }
  if (options.tags && options.tags.length > 0) {
    axeOptions["runOnly"] = { type: "tag", values: options.tags };
  }
  return axeOptions;
}

function mapAxeViolations(axeResult: AxeResult | undefined): AccessibilityViolation[] {
  return (axeResult?.violations ?? []).map((v) => ({
    ruleId: v.id,
    severity: toAccessibilitySeverity(v.impact),
    description: v.description,
    helpUrl: v.helpUrl,
    wcagCriteria: v.tags.filter((t) => t.startsWith("wcag")),
    elements: v.nodes.map((n) => ({
      selector: n.target.join(", "),
      html: n.html,
      failureSummary: n.failureSummary,
    })),
  }));
}

function evaluateAxeScript<A, T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  script: string,
): Effect.Effect<A, DriverError> {
  // spana's own read-only script: on a DOM channel it skips `driver.evaluate`'s run-once
  // probe, whose per-call token made the ~640 KB source differ on every call and so missed
  // V8's compilation cache (a full re-parse of axe-core, ~45 ms, on every new document).
  const channel = driver.domChannel;
  return channel?.isConnected()
    ? Effect.tryPromise({
        try: () => channel.evaluate<A>(script),
        catch: (e) =>
          new DriverError({
            message: `Accessibility audit failed: ${formatUnknownError(e)}`,
          }),
      })
    : driver.evaluate<A>(script);
}

export const runAxeAuditEffect = Effect.fn("Spana.runAxeAuditEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  options: AxeAuditOptions;
  state: { hasInjectedAxe: boolean };
  loadAxeSource: () => Promise<string>;
  maybeWarnObscura: () => void;
}): Effect.fn.Return<AccessibilityViolation[], DriverError> {
  const { driver, options, state, loadAxeSource, maybeWarnObscura } = params;
  maybeWarnObscura();
  const serializedContext = buildAxeContext(options);
  const axeOptions = buildAxeOptions(options);

  // Fast path: check whether `window.axe` is already loaded in the current document before
  // transmitting ~640 KB of axe-core source over CDP.
  const runExpr = `axe.run(${serializedContext}, ${JSON.stringify(axeOptions)}).then(function (r) { return { violations: r.violations.map(function (v) { return { id: v.id, impact: v.impact, description: v.description, helpUrl: v.helpUrl, tags: v.tags, nodes: v.nodes.map(function (n) { return { target: n.target, html: n.html, failureSummary: n.failureSummary }; }) }; }) }; })`;

  let rawResult: AxeResult | { __spanaNeedAxe: true } = { __spanaNeedAxe: true };
  if (state.hasInjectedAxe) {
    const fastScript = `(function() { if (typeof axe === "undefined") return { __spanaNeedAxe: true }; return ${runExpr}; })()`;
    rawResult = yield* evaluateAxeScript<AxeResult | { __spanaNeedAxe: true }, T, R>(
      driver,
      fastScript,
    );
  }
  if (rawResult && typeof rawResult === "object" && "__spanaNeedAxe" in rawResult) {
    const axeSource = yield* Effect.tryPromise({
      try: () => loadAxeSource(),
      catch: (error) =>
        new DriverError({
          message: Predicate.isError(error) ? error.message : String(error),
        }),
    }).pipe(Effect.orDie);
    const injectAndRunScript = `(function() { if (typeof axe === "undefined") { ${axeSource} } return ${runExpr}; })()`;
    rawResult = yield* evaluateAxeScript<AxeResult, T, R>(driver, injectAndRunScript);
    state.hasInjectedAxe = true;
  }
  return mapAxeViolations(rawResult);
});

interface ScreenshotOptions {
  threshold?: number | undefined;
  maxDiffPixelRatio?: number | undefined;
  comparisonWorkers?: number | undefined;
  mask?: Array<{ x: number; y: number; width: number; height: number }>;
  maskSelectors?: ExtendedSelector[] | undefined;
  maskColor?: string | undefined;
  fullPage?: boolean | undefined;
  updateBaselines?: boolean | undefined;
  missingBaseline?: "write" | "fail" | undefined;
  outputDir?: string | undefined;
  baselinesDir?: string | undefined;
}

type PixelBox = { x: number; y: number; width: number; height: number };

function tryOrDieDriverError<A>(fn: () => Promise<A>): Effect.Effect<A> {
  return Effect.tryPromise({
    try: fn,
    catch: (error) =>
      new DriverError({
        message: Predicate.isError(error) ? error.message : String(error),
      }),
  }).pipe(Effect.orDie);
}

function canDirectClipElement<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  targetElement: Element | undefined,
  fullPage: boolean | undefined,
): boolean {
  if (!targetElement || fullPage) return false;
  if (targetElement.bounds.width <= 0 || targetElement.bounds.height <= 0) return false;
  return typeof driver.takeClippedScreenshot === "function";
}

const noMetrics = { x: 0, y: 0, width: 0 };

function readCaptureMetrics<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  platform: string,
  fullPage: boolean,
): Effect.Effect<CaptureMetrics, DriverError> {
  if (driver.captureMetrics) return driver.captureMetrics;
  if (platform === "ios") {
    return Effect.map(driver.getDeviceInfo, (info) => ({ ...noMetrics, width: info.screenWidth }));
  }
  const dc = driver.domChannel;
  if (platform !== "web" || !dc?.isConnected()) return Effect.succeed(noMetrics);
  return Effect.tryPromise({
    try: () =>
      dc.evaluate<CaptureMetrics>(
        fullPage
          ? "({ x: scrollX, y: scrollY, width: Math.max(innerWidth, document.documentElement.scrollWidth) })"
          : "({ x: 0, y: 0, width: innerWidth })",
      ),
    catch: (error) =>
      new DriverError({ message: "Screenshot metrics failed: " + formatUnknownError(error) }),
  });
}

function pngScale(bytes: Buffer, logicalWidth: number) {
  if (!(logicalWidth > 0) || bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) return 1;
  return bytes.readUInt32BE(16) / logicalWidth;
}

function scaledBounds(bounds: PixelBox, metrics: CaptureMetrics, scale: number) {
  return {
    x: (bounds.x + metrics.x) * scale,
    y: (bounds.y + metrics.y) * scale,
    width: bounds.width * scale,
    height: bounds.height * scale,
  };
}

function captureTargetScreenshot<T extends string, R extends string>(
  driver: RawDriverService<T, R>,
  targetElement: Element | undefined,
  platform: string,
  options: ScreenshotOptions,
) {
  return Effect.gen(function* () {
    const { fullPage } = options;
    if (
      canDirectClipElement(driver, targetElement, fullPage) &&
      targetElement &&
      driver.takeClippedScreenshot
    ) {
      const clipped = yield* driver.takeClippedScreenshot(targetElement.bounds);
      const screenshotBuf = Buffer.isBuffer(clipped) ? clipped : Buffer.from(clipped);
      const scale = pngScale(screenshotBuf, targetElement.bounds.width);
      return {
        screenshotBuf,
        scale,
        metrics: noMetrics,
        cropOriginX: targetElement.bounds.x * scale,
        cropOriginY: targetElement.bounds.y * scale,
      };
    }
    const metrics =
      targetElement || options.maskSelectors?.length
        ? yield* readCaptureMetrics(
            driver,
            platform,
            Boolean(fullPage && driver.takeFullPageScreenshot),
          )
        : noMetrics;
    const capture =
      fullPage && driver.takeFullPageScreenshot
        ? driver.takeFullPageScreenshot()
        : (driver.takeVisualScreenshot ?? driver.takeScreenshot);
    const raw = yield* capture;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const scale = pngScale(buf, metrics.width);
    if (!targetElement)
      return { screenshotBuf: buf, scale, metrics, cropOriginX: 0, cropOriginY: 0 };
    const bounds = scaledBounds(targetElement.bounds, metrics, scale);
    const screenshotBuf = yield* tryOrDieDriverError(() => cropToElement(buf, bounds));
    return {
      screenshotBuf,
      scale,
      metrics,
      cropOriginX: Math.max(0, Math.round(bounds.x)),
      cropOriginY: Math.max(0, Math.round(bounds.y)),
    };
  });
}

function resolveEffectiveMasks(params: {
  metrics: CaptureMetrics;
  scale: number;
  resolveAllBounds: (selector: ExtendedSelector) => Effect.Effect<Element["bounds"][], DriverError>;
  hasSelector: boolean;
  cropOriginX: number;
  cropOriginY: number;
  options: ScreenshotOptions;
}): Effect.Effect<PixelBox[], DriverError> {
  return Effect.gen(function* () {
    const { metrics, scale, resolveAllBounds, hasSelector, cropOriginX, cropOriginY, options } =
      params;
    const resolvedMasks: PixelBox[] = [...optionalItems(options.mask)];
    if (options.maskSelectors && options.maskSelectors.length > 0) {
      // Every match of each mask selector is covered (Playwright's `mask: [locator]`).
      yield* Effect.forEach(
        options.maskSelectors,
        (maskSel) =>
          Effect.map(resolveAllBounds(maskSel), (allBounds) => {
            for (const bounds of allBounds) {
              resolvedMasks.push(scaledBounds(bounds, metrics, scale));
            }
          }),
        { concurrency: 1, discard: true },
      );
    }

    if (!hasSelector) return resolvedMasks;
    // Adjust mask coordinates relative to cropped element origin
    return resolvedMasks.map((m) => ({
      x: m.x - cropOriginX,
      y: m.y - cropOriginY,
      width: m.width,
      height: m.height,
    }));
  });
}

function maybeApplyScreenshotMask(
  buf: Buffer,
  effectiveMasks: PixelBox[],
  maskColor: string | undefined,
): Effect.Effect<Buffer> {
  if (effectiveMasks.length === 0) return Effect.succeed(buf);
  return tryOrDieDriverError(() => applyMask(buf, effectiveMasks, maskColor));
}

function buildScreenshotOutputPrefix(
  outDir: string,
  flowName: string,
  platform: string,
  name: string,
): string {
  mkdirSync(outDir, { recursive: true });
  const safeFlowName = flowName
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
  return join(outDir, `${safeFlowName}-${platform}-${name}`);
}

function writeScreenshotArtifact(path: string, data: Buffer | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function handleMissingBaseline(params: {
  baselinePath: string;
  screenshotBuf: Buffer;
  effectiveMasks: PixelBox[];
  name: string;
  options: ScreenshotOptions;
  outputPrefix: () => string;
}): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const { baselinePath, screenshotBuf, effectiveMasks, name, options, outputPrefix } = params;
    const toWrite = yield* maybeApplyScreenshotMask(
      screenshotBuf,
      effectiveMasks,
      options.maskColor,
    );
    if (options.missingBaseline === "write") {
      writeBaseline(baselinePath, toWrite);
      return undefined;
    }
    const actualPath = `${outputPrefix()}-actual.png`;
    writeScreenshotArtifact(actualPath, toWrite);
    return yield* new DriverError({
      message: `Screenshot baseline for "${name}" does not exist: ${baselinePath}. Wrote the actual to ${actualPath}. Re-run with --update-baselines to record it (or set visualRegression.missingBaseline: "write").`,
    });
  });
}

function compareAndReportScreenshot(params: {
  existing: Buffer;
  screenshotBuf: Buffer;
  effectiveMasks: PixelBox[];
  name: string;
  options: ScreenshotOptions;
  outputPrefix: () => string;
}): Effect.Effect<void, DriverError> {
  return Effect.gen(function* () {
    const { existing, screenshotBuf, effectiveMasks, name, options, outputPrefix } = params;
    const result = yield* Effect.tryPromise({
      try: async () =>
        (await import("../core/visual-pool.js")).compareVisual(
          existing,
          screenshotBuf,
          {
            mask: effectiveMasks,
            maskColor: options.maskColor,
            threshold: options.threshold,
            maxDiffPixelRatio: options.maxDiffPixelRatio,
          },
          options.comparisonWorkers,
        ),
      catch: (error) =>
        new DriverError({ message: "Screenshot comparison failed: " + formatUnknownError(error) }),
    });
    if (result.match) return undefined;

    const prefix = outputPrefix();
    writeScreenshotArtifact(`${prefix}-expected.png`, result.maskedExpected ?? existing);
    writeScreenshotArtifact(`${prefix}-actual.png`, result.maskedActual ?? screenshotBuf);
    if (result.diffImage) {
      writeScreenshotArtifact(`${prefix}-diff.png`, result.diffImage);
    }
    const detail = result.sizeMismatch
      ? "image dimensions differ"
      : `${result.diffPixelCount} differing pixels (ratio: ${(result.diffPixelRatio * 100).toFixed(2)}%)`;
    const diffSuffix = result.diffImage ? `, Diff: ${prefix}-diff.png` : "";
    return yield* new DriverError({
      message: `Screenshot mismatch for "${name}": ${detail}. Expected: ${prefix}-expected.png, Actual: ${prefix}-actual.png${diffSuffix}`,
    });
  });
}

export const assertScreenshotEffect = Effect.fn("Spana.assertScreenshotEffect")(function* <
  T extends string,
  R extends string,
>(params: {
  driver: RawDriverService<T, R>;
  parse: (raw: string) => Element;
  defaults: WaitOptions | undefined;
  configPlatform: Platform | undefined;
  configOutputDir: string | undefined;
  cache: HierarchyCache;
  resolveAllBounds: (selector: ExtendedSelector) => Effect.Effect<Element["bounds"][], DriverError>;
  selector: ExtendedSelector | undefined;
  name: string;
  flowFilePath: string;
  flowName: string;
  platform: string;
  options: ScreenshotOptions;
}): Effect.fn.Return<void, ElementNotFoundError | WaitTimeoutError | DriverError> {
  const {
    driver,
    parse,
    defaults,
    configPlatform,
    configOutputDir,
    cache,
    resolveAllBounds,
    selector,
    name,
    flowFilePath,
    flowName,
    platform,
    options,
  } = params;

  // 1. Resolve target element first when taking an element screenshot so CDP can clip compositor-side
  const targetElement =
    selector !== undefined
      ? yield* waitForElement(
          driver,
          selector,
          parse,
          { ...defaults, platform: configPlatform },
          cache,
        )
      : undefined;

  // 2. Take screenshot (clipped compositor-side for element shots when supported)
  const { screenshotBuf, cropOriginX, cropOriginY, scale, metrics } =
    yield* captureTargetScreenshot(driver, targetElement, platform, options);

  // Resolve mask selectors to pixel bounds if provided (3.2)
  const effectiveMasks = yield* resolveEffectiveMasks({
    metrics,
    scale,
    resolveAllBounds,
    hasSelector: selector !== undefined,
    cropOriginX,
    cropOriginY,
    options,
  });

  // 3. Resolve baseline path
  const baselinePath = resolveBaselinePath(
    flowFilePath,
    flowName,
    platform,
    name,
    options.baselinesDir,
  );

  // 4. If updateBaselines: write baseline and return
  if (options.updateBaselines) {
    const toWrite = yield* maybeApplyScreenshotMask(
      screenshotBuf,
      effectiveMasks,
      options.maskColor,
    );
    yield* tryOrDieDriverError(() => Promise.resolve(writeBaseline(baselinePath, toWrite)));
    return undefined;
  }

  const outputPrefix = () =>
    buildScreenshotOutputPrefix(
      options.outputDir ?? configOutputDir ?? "spana-output",
      flowName,
      platform,
      name,
    );

  // 5. No baseline: fail and write the actual for review (Playwright parity), unless
  //    `visualRegression.missingBaseline: "write"` asks to record it as the new baseline.
  const existing = readBaseline(baselinePath);
  if (existing === null) {
    return yield* handleMissingBaseline({
      baselinePath,
      screenshotBuf,
      effectiveMasks,
      name,
      options,
      outputPrefix,
    });
  }

  // 6-8. Apply masks, compare, and report mismatch
  return yield* compareAndReportScreenshot({
    existing,
    screenshotBuf,
    effectiveMasks,
    name,
    options,
    outputPrefix,
  });
});
