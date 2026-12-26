/**
 * Built-in browser web-app performance collector, budget analyzer, reporter, and fix-brief generator.
 *
 * Activated only when `spana test --profile` or `profiling.enabled: true` is set (zero overhead when off).
 * Uses `PerformanceObserver({ buffered: true })` via an init script so Chromium actually populates
 * LCP, CLS, INP (`event`), Long Tasks, and Long Animation Frames (LoAF) with element & script attribution.
 */

import { ifDefined } from "../core/compact.js";
export interface WebPerfBudgets {
  /** Largest Contentful Paint threshold in ms (default: 2500). */
  lcpMs?: number;
  /** Interaction to Next Paint threshold in ms (default: 200). */
  inpMs?: number;
  /** Cumulative Layout Shift threshold (default: 0.1). */
  cls?: number;
  /** Time to First Byte threshold in ms (default: 800). */
  ttfbMs?: number;
  /** Total Long Task blocking time per page in ms (default: 300). */
  longTaskTotalMs?: number;
  /** Max DOM node count (default: 1500). */
  domNodeCount?: number;
  /** Flag single assets larger than this transfer size in bytes (default: 250_000). */
  maxAssetBytes?: number;
  /** Flag API/fetch/XHR requests slower than this duration in ms (default: 500). */
  slowApiMs?: number;
}

export const DEFAULT_WEB_PERF_BUDGETS: Required<WebPerfBudgets> = {
  lcpMs: 2500,
  inpMs: 200,
  cls: 0.1,
  ttfbMs: 800,
  longTaskTotalMs: 300,
  domNodeCount: 1500,
  maxAssetBytes: 250_000,
  slowApiMs: 500,
};

export interface WebPerfResourceEntry {
  name: string;
  initiatorType: string;
  durationMs: number;
  transferSize: number;
  encodedBodySize?: number;
  renderBlockingStatus?: string;
}

export interface WebPerfLoafScript {
  sourceURL: string;
  sourceFunctionName: string;
  invoker: string;
  durationMs: number;
}

export interface WebPerfSnapshot {
  url: string;
  pathname: string;
  timestamp: string;
  flowName?: string;
  flowFile?: string;
  navigation?: {
    ttfbMs: number;
    domContentLoadedMs: number;
    loadEventMs: number;
    transferSizeBytes: number;
  };
  vitals: {
    fcpMs?: number;
    lcpMs?: number;
    lcpElement?: string;
    lcpUrl?: string;
    cls: number;
    clsElements?: string[];
    inpMs?: number;
    inpTarget?: string;
    inpEvent?: string;
  };
  longTaskCount: number;
  longTaskTotalMs: number;
  blockingScripts: WebPerfLoafScript[];
  resourceCount: number;
  slowestResources: WebPerfResourceEntry[];
  largestResources: WebPerfResourceEntry[];
  slowApiCalls: WebPerfResourceEntry[];
  jsHeap?: {
    usedBytes: number;
    totalBytes: number;
    limitBytes: number;
  };
  domNodeCount: number;
}

export type WebPerfIssueCategory =
  | "lcp"
  | "inp"
  | "cls"
  | "ttfb"
  | "long-task"
  | "blocking-script"
  | "large-asset"
  | "slow-api"
  | "dom-size";

export type WebPerfSeverity = "error" | "warning";

export interface WebPerfIssue {
  id: string;
  category: WebPerfIssueCategory;
  severity: WebPerfSeverity;
  route: string;
  flowName?: string;
  flowFile?: string;
  metric: string;
  actual: number;
  budget: number;
  unit: string;
  summary: string;
  evidence: {
    url?: string;
    element?: string;
    scriptUrl?: string;
    functionName?: string;
    resourceUrl?: string;
    transferSizeBytes?: number;
  };
  likelyCause: string;
  fixSuggestion: string;
  verifyCommand?: string;
}

export interface WebPerfRouteSummary {
  route: string;
  samples: number;
  flows: string[];
  p95LcpMs?: number;
  p95InpMs?: number;
  maxCls: number;
  p95TtfbMs?: number;
  maxLongTaskTotalMs: number;
  maxDomNodes: number;
  issueCount: number;
}

export interface WebPerfReport {
  generatedAt: string;
  budgets: Required<WebPerfBudgets>;
  totals: {
    snapshots: number;
    routes: number;
    errors: number;
    warnings: number;
    passed: boolean;
  };
  routes: WebPerfRouteSummary[];
  issues: WebPerfIssue[];
  snapshots: WebPerfSnapshot[];
}

/**
 * Init script injected into pages when `--profile` / `profiling.enabled` is active.
 * Installs buffered PerformanceObservers for LCP, CLS, INP, Long Tasks, and LoAF.
 */
export const WEB_PERF_INIT_SCRIPT = `(() => {
  if (typeof window === "undefined" || window.__spanaPerfInstalled) return;
  window.__spanaPerfInstalled = true;

  function describeEl(el) {
    if (!el || el.nodeType !== 1) return "";
    var tag = (el.tagName || "").toLowerCase();
    var id = el.id ? "#" + el.id : "";
    var tid = el.getAttribute && el.getAttribute("data-testid");
    if (tid) return tag + '[data-testid="' + tid + '"]';
    var cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return (tag + id + cls).slice(0, 120);
  }

  var state = {
    lcpMs: undefined,
    lcpElement: "",
    lcpUrl: "",
    cls: 0,
    clsElements: [],
    inpMs: undefined,
    inpTarget: "",
    inpEvent: "",
    longTaskCount: 0,
    longTaskTotalMs: 0,
    blockingScripts: [],
  };

  function safeObserve(type, opts, cb) {
    if (typeof PerformanceObserver === "undefined") return;
    try {
      var obs = new PerformanceObserver(function(list) {
        try { cb(list.getEntries()); } catch (e) {}
      });
      obs.observe(Object.assign({ type: type, buffered: true }, opts || {}));
    } catch (e) {}
  }

  safeObserve("largest-contentful-paint", {}, function(entries) {
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      state.lcpMs = Math.round(Number(e.startTime || 0));
      state.lcpElement = describeEl(e.element);
      state.lcpUrl = String(e.url || "").slice(0, 180);
    }
  });

  safeObserve("layout-shift", {}, function(entries) {
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e.hadRecentInput && typeof e.value === "number") {
        state.cls += e.value;
        if (Array.isArray(e.sources)) {
          for (var j = 0; j < e.sources.length; j++) {
            var sel = describeEl(e.sources[j] && e.sources[j].node);
            if (sel && state.clsElements.indexOf(sel) === -1 && state.clsElements.length < 6) {
              state.clsElements.push(sel);
            }
          }
        }
      }
    }
  });

  safeObserve("event", { durationThreshold: 16 }, function(entries) {
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.interactionId && typeof e.duration === "number") {
        var d = Math.round(e.duration);
        if (state.inpMs === undefined || d > state.inpMs) {
          state.inpMs = d;
          state.inpEvent = String(e.name || "");
          state.inpTarget = describeEl(e.target);
        }
      }
    }
  });

  safeObserve("longtask", {}, function(entries) {
    for (var i = 0; i < entries.length; i++) {
      state.longTaskCount += 1;
      state.longTaskTotalMs += Number(entries[i].duration || 0);
    }
  });

  safeObserve("long-animation-frame", {}, function(entries) {
    for (var i = 0; i < entries.length; i++) {
      var frame = entries[i];
      if (!Array.isArray(frame.scripts)) continue;
      for (var j = 0; j < frame.scripts.length; j++) {
        var sc = frame.scripts[j];
        var dur = Math.round(Number(sc.duration || 0));
        if (dur >= 30 && state.blockingScripts.length < 25) {
          state.blockingScripts.push({
            sourceURL: String(sc.sourceURL || "").slice(0, 180),
            sourceFunctionName: String(sc.sourceFunctionName || "").slice(0, 80),
            invoker: String(sc.invoker || "").slice(0, 80),
            durationMs: dur,
          });
        }
      }
    }
  });

  window.__spanaPerfSnapshot = function() {
    var perf = window.performance;
    var navEntries = perf && perf.getEntriesByType ? perf.getEntriesByType("navigation") : [];
    var nav = navEntries && navEntries[0];
    var paintEntries = perf && perf.getEntriesByType ? perf.getEntriesByType("paint") : [];
    var fcpEntry = null;
    for (var p = 0; p < paintEntries.length; p++) {
      if (paintEntries[p].name === "first-contentful-paint") { fcpEntry = paintEntries[p]; break; }
    }
    var resources = perf && perf.getEntriesByType ? perf.getEntriesByType("resource") : [];
    var mapped = [];
    for (var r = 0; r < resources.length; r++) {
      var res = resources[r];
      mapped.push({
        name: String(res.name || "").slice(0, 180),
        initiatorType: String(res.initiatorType || "other"),
        durationMs: Math.round(Number(res.duration || 0)),
        transferSize: Number(res.transferSize || 0),
        encodedBodySize: Number(res.encodedBodySize || 0),
        renderBlockingStatus: typeof res.renderBlockingStatus === "string" ? res.renderBlockingStatus : undefined,
      });
    }
    var slowestResources = mapped.slice().sort(function(a, b) { return b.durationMs - a.durationMs; }).slice(0, 10);
    var largestResources = mapped.slice().sort(function(a, b) { return b.transferSize - a.transferSize; }).slice(0, 10);
    var slowApiCalls = mapped
      .filter(function(x) { return x.initiatorType === "fetch" || x.initiatorType === "xmlhttprequest"; })
      .sort(function(a, b) { return b.durationMs - a.durationMs; })
      .slice(0, 10);

    var mem = perf && perf.memory ? {
      usedBytes: Number(perf.memory.usedJSHeapSize || 0),
      totalBytes: Number(perf.memory.totalJSHeapSize || 0),
      limitBytes: Number(perf.memory.jsHeapSizeLimit || 0),
    } : undefined;

    var urlStr = String(window.location.href || "");
    var pathname = "/";
    try { pathname = new URL(urlStr).pathname || "/"; } catch (e) {}

    return {
      url: urlStr,
      pathname: pathname,
      timestamp: new Date().toISOString(),
      navigation: nav ? {
        ttfbMs: Math.round(Number(nav.responseStart || 0)),
        domContentLoadedMs: Math.round(Number(nav.domContentLoadedEventEnd || 0)),
        loadEventMs: Math.round(Number(nav.loadEventEnd || 0)),
        transferSizeBytes: Number(nav.transferSize || 0),
      } : undefined,
      vitals: {
        fcpMs: fcpEntry ? Math.round(Number(fcpEntry.startTime || 0)) : undefined,
        lcpMs: state.lcpMs,
        lcpElement: state.lcpElement || undefined,
        lcpUrl: state.lcpUrl || undefined,
        cls: Math.round(state.cls * 10000) / 10000,
        clsElements: state.clsElements.length > 0 ? state.clsElements.slice() : undefined,
        inpMs: state.inpMs,
        inpTarget: state.inpTarget || undefined,
        inpEvent: state.inpEvent || undefined,
      },
      longTaskCount: state.longTaskCount,
      longTaskTotalMs: Math.round(state.longTaskTotalMs),
      blockingScripts: state.blockingScripts.slice().sort(function(a, b) { return b.durationMs - a.durationMs; }).slice(0, 10),
      resourceCount: resources.length,
      slowestResources: slowestResources,
      largestResources: largestResources,
      slowApiCalls: slowApiCalls,
      jsHeap: mem,
      domNodeCount: document.querySelectorAll("*").length,
    };
  };
})();`;

export const WEB_PERF_SNAPSHOT_EXPR = `(typeof window !== "undefined" && typeof window.__spanaPerfSnapshot === "function" ? window.__spanaPerfSnapshot() : null)`;

function percentile95(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx];
}

function fmtKb(bytes: number): string {
  return `${Math.round(bytes / 1024)} KB`;
}

function verifyProfileCommand(flowFile?: string): string {
  return flowFile ? `npx spana test ${flowFile} --profile` : "npx spana test --profile";
}

function groupSnapshotsByRoute(snapshots: WebPerfSnapshot[]): Map<string, WebPerfSnapshot[]> {
  const byRoute = new Map<string, WebPerfSnapshot[]>();
  for (const snap of snapshots) {
    if (!snap.url || snap.url === "about:blank") continue;
    const route = snap.pathname || "/";
    const list = byRoute.get(route) ?? [];
    list.push(snap);
    byRoute.set(route, list);
  }
  return byRoute;
}

function findWorstMetricSnapshot(
  snapshots: WebPerfSnapshot[],
  getMetric: (snap: WebPerfSnapshot) => number | undefined,
): { snap: WebPerfSnapshot; value: number } | undefined {
  let worst: { snap: WebPerfSnapshot; value: number } | undefined;
  for (const snap of snapshots) {
    const value = getMetric(snap);
    if (typeof value === "number" && (!worst || value > worst.value)) {
      worst = { snap, value };
    }
  }
  return worst;
}

interface RouteAnalysisContext {
  route: string;
  routeSnaps: WebPerfSnapshot[];
  budgets: Required<WebPerfBudgets>;
  nextId: (prefix: string) => string;
}

function analyzeLcpIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.vitals.lcpMs);
  if (!worst || worst.value <= ctx.budgets.lcpMs) return undefined;
  const { snap, value: actual } = worst;
  const el = snap.vitals.lcpElement;
  const resUrl = snap.vitals.lcpUrl;
  return {
    id: ctx.nextId("lcp"),
    category: "lcp",
    severity: actual > ctx.budgets.lcpMs * 1.6 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "LCP",
    actual,
    budget: ctx.budgets.lcpMs,
    unit: "ms",
    summary: `Slow LCP on ${ctx.route}: ${actual} ms (budget ${ctx.budgets.lcpMs} ms)${el ? ` on ${el}` : ""}`,
    evidence: {
      url: snap.url,
      ...ifDefined(el, (defined) => ({ element: defined })),
      ...ifDefined(resUrl, (defined) => ({ resourceUrl: defined })),
    },
    likelyCause: resUrl
      ? `Hero media (${resUrl}) loaded late, lacked preload/fetchpriority="high", or was blocked by render-blocking JS/CSS.`
      : "Render-blocking scripts/stylesheets or slow server TTFB delayed first main-content paint.",
    fixSuggestion: resUrl
      ? `Preload ${resUrl}, add fetchpriority="high" (and remove loading="lazy") on ${el || "the LCP image"}, and serve WebP/AVIF at display dimensions.`
      : `Inline critical CSS, defer non-critical scripts, and reduce TTFB/hydration work blocking ${el || "the LCP element"}.`,
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function analyzeInpIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.vitals.inpMs);
  if (!worst || worst.value <= ctx.budgets.inpMs) return undefined;
  const { snap, value: actual } = worst;
  const topScript = snap.blockingScripts[0];
  const targetSuffix = snap.vitals.inpTarget ? ` on ${snap.vitals.inpTarget}` : "";
  return {
    id: ctx.nextId("inp"),
    category: "inp",
    severity: actual > ctx.budgets.inpMs * 2 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "INP",
    actual,
    budget: ctx.budgets.inpMs,
    unit: "ms",
    summary: `Slow interaction (INP) on ${ctx.route}: ${actual} ms (budget ${ctx.budgets.inpMs} ms)${targetSuffix}`,
    evidence: {
      url: snap.url,
      ...ifDefined(snap.vitals.inpTarget, (defined) => ({ element: defined })),
      ...ifDefined(topScript?.sourceURL, (defined) => ({ scriptUrl: defined })),
      ...ifDefined(topScript?.sourceFunctionName, (defined) => ({ functionName: defined })),
    },
    likelyCause: topScript
      ? `Main thread blocked for ${topScript.durationMs} ms in ${topScript.sourceFunctionName || topScript.invoker || "script"} (${topScript.sourceURL || "inline"}).`
      : `Heavy synchronous JS or layout thrash inside the ${snap.vitals.inpEvent || "interaction"} handler.`,
    fixSuggestion:
      "Yield to the main thread (`scheduler.yield()` / `startTransition`), memoize expensive re-renders, and avoid forced synchronous layout reads after DOM writes.",
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function analyzeClsIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.vitals.cls);
  if (!worst || worst.value <= ctx.budgets.cls) return undefined;
  const { snap, value: actual } = worst;
  const el = snap.vitals.clsElements?.[0];
  return {
    id: ctx.nextId("cls"),
    category: "cls",
    severity: actual > ctx.budgets.cls * 2.5 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "CLS",
    actual,
    budget: ctx.budgets.cls,
    unit: "",
    summary: `Layout shift (CLS) on ${ctx.route}: ${actual} (budget ${ctx.budgets.cls})${el ? ` shifting ${el}` : ""}`,
    evidence: { url: snap.url, ...ifDefined(el, (defined) => ({ element: defined })) },
    likelyCause:
      "Images, embeds, async banners, or web fonts changed size after initial paint without reserved space.",
    fixSuggestion: `Set explicit width/height or CSS aspect-ratio on ${el || "shifting elements"}, reserve skeleton height for async content, and use font-display: optional/swap with size-adjust.`,
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function analyzeTtfbIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.navigation?.ttfbMs);
  if (!worst || worst.value <= ctx.budgets.ttfbMs) return undefined;
  const { snap, value: actual } = worst;
  return {
    id: ctx.nextId("ttfb"),
    category: "ttfb",
    severity: actual > ctx.budgets.ttfbMs * 2 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "TTFB",
    actual,
    budget: ctx.budgets.ttfbMs,
    unit: "ms",
    summary: `Slow server TTFB on ${ctx.route}: ${actual} ms (budget ${ctx.budgets.ttfbMs} ms)`,
    evidence: { url: snap.url },
    likelyCause:
      "Slow SSR rendering, uncached database queries, or serial server waterfalls before sending the first HTML byte.",
    fixSuggestion:
      "Parallelize server data fetches, cache hot queries/SSR fragments, or stream HTML shell early.",
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function analyzeLongTaskIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.longTaskTotalMs);
  if (!worst || worst.value <= ctx.budgets.longTaskTotalMs) return undefined;
  const { snap, value: actual } = worst;
  const topScript = snap.blockingScripts[0];
  return {
    id: ctx.nextId("longtask"),
    category: topScript ? "blocking-script" : "long-task",
    severity: actual > ctx.budgets.longTaskTotalMs * 2 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "LongTasks",
    actual,
    budget: ctx.budgets.longTaskTotalMs,
    unit: "ms",
    summary: `Main-thread blocking on ${ctx.route}: ${actual} ms across ${snap.longTaskCount} long tasks (budget ${ctx.budgets.longTaskTotalMs} ms)`,
    evidence: {
      url: snap.url,
      ...ifDefined(topScript?.sourceURL, (defined) => ({ scriptUrl: defined })),
      ...ifDefined(topScript?.sourceFunctionName, (defined) => ({ functionName: defined })),
    },
    likelyCause: topScript
      ? `Long Animation Frame attributed to ${topScript.sourceFunctionName || topScript.invoker || "script"} in ${topScript.sourceURL || "inline"} (${topScript.durationMs} ms).`
      : "Large JS parse/hydration or synchronous computation blocking the main thread.",
    fixSuggestion:
      "Code-split non-critical routes/components, defer third-party scripts, and break up >50 ms synchronous work.",
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function analyzeDomSizeIssue(ctx: RouteAnalysisContext): WebPerfIssue | undefined {
  const worst = findWorstMetricSnapshot(ctx.routeSnaps, (s) => s.domNodeCount);
  if (!worst || worst.value <= ctx.budgets.domNodeCount) return undefined;
  const { snap, value: actual } = worst;
  return {
    id: ctx.nextId("dom"),
    category: "dom-size",
    severity: actual > ctx.budgets.domNodeCount * 2 ? "error" : "warning",
    route: ctx.route,
    ...ifDefined(snap.flowName, (defined) => ({ flowName: defined })),
    ...ifDefined(snap.flowFile, (defined) => ({ flowFile: defined })),
    metric: "DOMNodes",
    actual,
    budget: ctx.budgets.domNodeCount,
    unit: "nodes",
    summary: `Large DOM on ${ctx.route}: ${actual} nodes (budget ${ctx.budgets.domNodeCount})`,
    evidence: { url: snap.url },
    likelyCause:
      "Unvirtualized long lists/tables or deeply nested hidden panels mounted in the DOM.",
    fixSuggestion:
      "Virtualize long lists/tables, paginate large collections, and lazy-mount offscreen tabs/drawers.",
    verifyCommand: verifyProfileCommand(snap.flowFile),
  };
}

function appendOversizedAssetIssues(
  ctx: RouteAnalysisContext,
  snap: WebPerfSnapshot,
  seenAssets: Set<string>,
  issues: WebPerfIssue[],
): void {
  for (const res of snap.largestResources) {
    if (res.transferSize <= ctx.budgets.maxAssetBytes || seenAssets.has(res.name)) continue;
    seenAssets.add(res.name);
    issues.push({
      id: ctx.nextId("asset"),
      category: "large-asset",
      severity: res.transferSize > ctx.budgets.maxAssetBytes * 2 ? "error" : "warning",
      route: ctx.route,
      ...ifDefined(snap.flowName, (value) => ({ flowName: value })),
      ...ifDefined(snap.flowFile, (value) => ({ flowFile: value })),
      metric: "AssetSize",
      actual: res.transferSize,
      budget: ctx.budgets.maxAssetBytes,
      unit: "bytes",
      summary: `Oversized ${res.initiatorType} asset on ${ctx.route}: ${fmtKb(res.transferSize)} (budget ${fmtKb(ctx.budgets.maxAssetBytes)}) — ${res.name}`,
      evidence: { url: snap.url, resourceUrl: res.name, transferSizeBytes: res.transferSize },
      likelyCause: "Uncompressed or unsplit bundle / unoptimized image shipped on initial load.",
      fixSuggestion:
        res.initiatorType === "img"
          ? `Resize and re-encode ${res.name} as WebP/AVIF with responsive srcset.`
          : `Enable Brotli/gzip compression, tree-shake unused exports, and lazy-load chunks for ${res.name}.`,
      verifyCommand: verifyProfileCommand(snap.flowFile),
    });
  }
}

function appendSlowApiIssues(
  ctx: RouteAnalysisContext,
  snap: WebPerfSnapshot,
  seenAssets: Set<string>,
  issues: WebPerfIssue[],
): void {
  for (const api of snap.slowApiCalls) {
    const key = `api:${api.name}`;
    if (api.durationMs <= ctx.budgets.slowApiMs || seenAssets.has(key)) continue;
    seenAssets.add(key);
    issues.push({
      id: ctx.nextId("api"),
      category: "slow-api",
      severity: api.durationMs > ctx.budgets.slowApiMs * 2 ? "error" : "warning",
      route: ctx.route,
      ...ifDefined(snap.flowName, (value) => ({ flowName: value })),
      ...ifDefined(snap.flowFile, (value) => ({ flowFile: value })),
      metric: "ApiLatency",
      actual: api.durationMs,
      budget: ctx.budgets.slowApiMs,
      unit: "ms",
      summary: `Slow API call on ${ctx.route}: ${api.durationMs} ms (budget ${ctx.budgets.slowApiMs} ms) — ${api.name}`,
      evidence: { url: snap.url, resourceUrl: api.name },
      likelyCause: "Slow backend query, N+1 DB calls, or missing cache headers on API response.",
      fixSuggestion: `Profile the endpoint backing ${api.name}, add indexes/caching, or avoid over-fetching fields.`,
      verifyCommand: verifyProfileCommand(snap.flowFile),
    });
  }
}

const ROUTE_VITAL_ANALYZERS = [
  analyzeLcpIssue,
  analyzeInpIssue,
  analyzeClsIssue,
  analyzeTtfbIssue,
  analyzeLongTaskIssue,
  analyzeDomSizeIssue,
] as const;

function collectRouteIssues(ctx: RouteAnalysisContext, issues: WebPerfIssue[]): void {
  for (const analyze of ROUTE_VITAL_ANALYZERS) {
    const issue = analyze(ctx);
    if (issue) issues.push(issue);
  }
  const seenAssets = new Set<string>();
  for (const snap of ctx.routeSnaps) {
    appendOversizedAssetIssues(ctx, snap, seenAssets, issues);
    appendSlowApiIssues(ctx, snap, seenAssets, issues);
  }
}

function compareWebPerfIssues(a: WebPerfIssue, b: WebPerfIssue): number {
  if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
  const ratioA = a.budget > 0 ? a.actual / a.budget : a.actual;
  const ratioB = b.budget > 0 ? b.actual / b.budget : b.actual;
  return ratioB - ratioA;
}

function collectDefinedNumbers(
  list: WebPerfSnapshot[],
  pick: (snap: WebPerfSnapshot) => number | undefined,
): number[] {
  const out: number[] = [];
  for (const snap of list) {
    const val = pick(snap);
    if (typeof val === "number") out.push(val);
  }
  return out;
}

function summarizeRouteSnapshots(
  route: string,
  list: WebPerfSnapshot[],
  issues: WebPerfIssue[],
): WebPerfRouteSummary {
  const flowSet = new Set<string>();
  for (const snap of list) {
    if (snap.flowName) flowSet.add(snap.flowName);
  }
  const lcps = collectDefinedNumbers(list, (s) => s.vitals.lcpMs);
  const inps = collectDefinedNumbers(list, (s) => s.vitals.inpMs);
  const ttfbs = collectDefinedNumbers(list, (s) => s.navigation?.ttfbMs);
  return {
    route,
    samples: list.length,
    flows: Array.from(flowSet),
    ...ifDefined(percentile95(lcps), (value) => ({ p95LcpMs: value })),
    ...ifDefined(percentile95(inps), (value) => ({ p95InpMs: value })),
    maxCls: Math.max(0, ...list.map((s) => s.vitals.cls)),
    ...ifDefined(percentile95(ttfbs), (value) => ({ p95TtfbMs: value })),
    maxLongTaskTotalMs: Math.max(0, ...list.map((s) => s.longTaskTotalMs)),
    maxDomNodes: Math.max(0, ...list.map((s) => s.domNodeCount)),
    issueCount: issues.filter((i) => i.route === route).length,
  };
}

export function analyzeWebPerfSnapshots(
  snapshots: WebPerfSnapshot[],
  customBudgets?: WebPerfBudgets,
): WebPerfReport {
  const budgets: Required<WebPerfBudgets> = {
    ...DEFAULT_WEB_PERF_BUDGETS,
    ...customBudgets,
  };

  const collectedIssues: WebPerfIssue[] = [];
  let issueSeq = 0;
  const nextId = (prefix: string) => `${prefix}-${++issueSeq}`;
  const byRoute = groupSnapshotsByRoute(snapshots);

  for (const [route, routeSnaps] of byRoute) {
    collectRouteIssues({ route, routeSnaps, budgets, nextId }, collectedIssues);
  }

  const issues = collectedIssues.toSorted(compareWebPerfIssues);
  const routes: WebPerfRouteSummary[] = Array.from(byRoute.entries()).map(([route, list]) =>
    summarizeRouteSnapshots(route, list, issues),
  );
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;

  return {
    generatedAt: new Date().toISOString(),
    budgets,
    totals: {
      snapshots: snapshots.length,
      routes: routes.length,
      errors,
      warnings,
      passed: errors === 0,
    },
    routes,
    issues,
    snapshots,
  };
}

function formatMsColumn(value: number | undefined, width: number): string {
  return (value !== undefined ? `${value}ms` : "-").padEnd(width);
}

function formatRouteTableRow(r: WebPerfRouteSummary): string {
  const routeCol = r.route.length > 22 ? `…${r.route.slice(-21)}` : r.route.padEnd(22);
  const lcp = formatMsColumn(r.p95LcpMs, 9);
  const inp = formatMsColumn(r.p95InpMs, 9);
  const cls = String(r.maxCls).padEnd(6);
  const ttfb = formatMsColumn(r.p95TtfbMs, 10);
  const lt = `${r.maxLongTaskTotalMs}ms`.padEnd(10);
  const dom = String(r.maxDomNodes).padEnd(6);
  return `  ${routeCol} ${lcp} ${inp} ${cls} ${ttfb} ${lt} ${dom} ${r.issueCount}`;
}

function formatTopIssuesLines(issues: WebPerfIssue[]): string[] {
  const lines = ["", "  Top issues:"];
  for (const issue of issues.slice(0, 8)) {
    const badge = issue.severity === "error" ? "[ERR]" : "[WARN]";
    lines.push(`    ${badge} ${issue.summary}`);
    lines.push(`          Fix: ${issue.fixSuggestion}`);
  }
  return lines;
}

export function formatWebPerfConsoleSummary(report: WebPerfReport, reportPath?: string): string {
  const lines: string[] = [
    "",
    `Web App Performance Profile (${report.totals.snapshots} snapshots across ${report.totals.routes} routes — ${report.totals.errors} errors, ${report.totals.warnings} warnings)`,
  ];
  if (report.routes.length > 0) {
    lines.push(
      "  Route                  LCP(p95)  INP(p95)  CLS    TTFB(p95)  LongTasks  DOM    Issues",
    );
    for (const r of report.routes.slice(0, 15)) {
      lines.push(formatRouteTableRow(r));
    }
  }
  if (report.issues.length > 0) {
    lines.push(...formatTopIssuesLines(report.issues));
  }
  if (reportPath) {
    lines.push("");
    lines.push(`  Report saved: ${reportPath}`);
    lines.push(`  Next: run \`npx spana perf fix ${reportPath}\` for a prioritized fix brief.`);
  }
  return lines.join("\n");
}

function formatFixBriefIssueLines(issue: WebPerfIssue, index: number): string[] {
  const lines = [`### ${index + 1}. [${issue.severity.toUpperCase()}] ${issue.summary}`];
  if (issue.flowName || issue.flowFile) {
    lines.push(
      `- **Flow:** ${issue.flowName ?? ""}${issue.flowFile ? ` (${issue.flowFile})` : ""}`,
    );
  }
  if (issue.evidence.element) lines.push(`- **Element:** \`${issue.evidence.element}\``);
  if (issue.evidence.resourceUrl) lines.push(`- **Resource:** \`${issue.evidence.resourceUrl}\``);
  if (issue.evidence.scriptUrl) {
    const fnSuffix = issue.evidence.functionName ? ` (\`${issue.evidence.functionName}\`)` : "";
    lines.push(`- **Script:** \`${issue.evidence.scriptUrl}\`${fnSuffix}`);
  }
  lines.push(`- **Likely cause:** ${issue.likelyCause}`);
  lines.push(`- **Recommended fix:** ${issue.fixSuggestion}`);
  if (issue.verifyCommand) {
    lines.push(`- **Verify:** \`${issue.verifyCommand}\``);
  }
  lines.push("");
  return lines;
}

export function formatWebPerfFixBrief(report: WebPerfReport): string {
  const lines: string[] = [
    "# Spana Web App Performance Fix Brief",
    "",
    `Generated: ${report.generatedAt} | Snapshots: ${report.totals.snapshots} | Routes: ${report.totals.routes} | Errors: ${report.totals.errors} | Warnings: ${report.totals.warnings}`,
    "",
  ];
  if (report.issues.length === 0) {
    lines.push("All profiled routes passed every performance budget. No fixes needed.");
    return lines.join("\n");
  }
  lines.push("## Prioritized Fixes", "");
  for (const [index, issue] of report.issues.entries()) {
    lines.push(...formatFixBriefIssueLines(issue, index));
  }
  return lines.join("\n");
}
