/**
 * Built-in browser web-app performance collector, budget analyzer, reporter, and fix-brief generator.
 *
 * Activated only when `spana test --profile` or `profiling.enabled: true` is set (zero overhead when off).
 * Uses `PerformanceObserver({ buffered: true })` via an init script so Chromium actually populates
 * LCP, CLS, INP (`event`), Long Tasks, and Long Animation Frames (LoAF) with element & script attribution.
 */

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

export function analyzeWebPerfSnapshots(
  snapshots: WebPerfSnapshot[],
  customBudgets?: WebPerfBudgets,
): WebPerfReport {
  const budgets: Required<WebPerfBudgets> = {
    ...DEFAULT_WEB_PERF_BUDGETS,
    ...customBudgets,
  };

  const issues: WebPerfIssue[] = [];
  let issueSeq = 0;
  const nextId = (prefix: string) => `${prefix}-${++issueSeq}`;

  const byRoute = new Map<string, WebPerfSnapshot[]>();
  for (const snap of snapshots) {
    if (!snap.url || snap.url === "about:blank") continue;
    const route = snap.pathname || "/";
    const list = byRoute.get(route) ?? [];
    list.push(snap);
    byRoute.set(route, list);
  }

  for (const [route, routeSnaps] of byRoute) {
    // Pick worst offending snapshot per metric on this route to keep reports crisp & deduplicated
    const worstLcp = routeSnaps
      .filter((s) => typeof s.vitals.lcpMs === "number")
      .toSorted((a, b) => (b.vitals.lcpMs ?? 0) - (a.vitals.lcpMs ?? 0))[0];
    if (worstLcp && (worstLcp.vitals.lcpMs ?? 0) > budgets.lcpMs) {
      const actual = worstLcp.vitals.lcpMs!;
      const el = worstLcp.vitals.lcpElement;
      const resUrl = worstLcp.vitals.lcpUrl;
      issues.push({
        id: nextId("lcp"),
        category: "lcp",
        severity: actual > budgets.lcpMs * 1.6 ? "error" : "warning",
        route,
        flowName: worstLcp.flowName,
        flowFile: worstLcp.flowFile,
        metric: "LCP",
        actual,
        budget: budgets.lcpMs,
        unit: "ms",
        summary: `Slow LCP on ${route}: ${actual} ms (budget ${budgets.lcpMs} ms)${el ? ` on ${el}` : ""}`,
        evidence: { url: worstLcp.url, element: el, resourceUrl: resUrl },
        likelyCause: resUrl
          ? `Hero media (${resUrl}) loaded late, lacked preload/fetchpriority="high", or was blocked by render-blocking JS/CSS.`
          : "Render-blocking scripts/stylesheets or slow server TTFB delayed first main-content paint.",
        fixSuggestion: resUrl
          ? `Preload ${resUrl}, add fetchpriority="high" (and remove loading="lazy") on ${el || "the LCP image"}, and serve WebP/AVIF at display dimensions.`
          : `Inline critical CSS, defer non-critical scripts, and reduce TTFB/hydration work blocking ${el || "the LCP element"}.`,
        verifyCommand: worstLcp.flowFile
          ? `npx spana test ${worstLcp.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    const worstInp = routeSnaps
      .filter((s) => typeof s.vitals.inpMs === "number")
      .toSorted((a, b) => (b.vitals.inpMs ?? 0) - (a.vitals.inpMs ?? 0))[0];
    if (worstInp && (worstInp.vitals.inpMs ?? 0) > budgets.inpMs) {
      const actual = worstInp.vitals.inpMs!;
      const topScript = worstInp.blockingScripts[0];
      issues.push({
        id: nextId("inp"),
        category: "inp",
        severity: actual > budgets.inpMs * 2 ? "error" : "warning",
        route,
        flowName: worstInp.flowName,
        flowFile: worstInp.flowFile,
        metric: "INP",
        actual,
        budget: budgets.inpMs,
        unit: "ms",
        summary: `Slow interaction (INP) on ${route}: ${actual} ms (budget ${budgets.inpMs} ms)${worstInp.vitals.inpTarget ? ` on ${worstInp.vitals.inpTarget}` : ""}`,
        evidence: {
          url: worstInp.url,
          element: worstInp.vitals.inpTarget,
          scriptUrl: topScript?.sourceURL,
          functionName: topScript?.sourceFunctionName,
        },
        likelyCause: topScript
          ? `Main thread blocked for ${topScript.durationMs} ms in ${topScript.sourceFunctionName || topScript.invoker || "script"} (${topScript.sourceURL || "inline"}).`
          : `Heavy synchronous JS or layout thrash inside the ${worstInp.vitals.inpEvent || "interaction"} handler.`,
        fixSuggestion:
          "Yield to the main thread (`scheduler.yield()` / `startTransition`), memoize expensive re-renders, and avoid forced synchronous layout reads after DOM writes.",
        verifyCommand: worstInp.flowFile
          ? `npx spana test ${worstInp.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    const worstCls = routeSnaps.toSorted((a, b) => b.vitals.cls - a.vitals.cls)[0];
    if (worstCls && worstCls.vitals.cls > budgets.cls) {
      const actual = worstCls.vitals.cls;
      const el = worstCls.vitals.clsElements?.[0];
      issues.push({
        id: nextId("cls"),
        category: "cls",
        severity: actual > budgets.cls * 2.5 ? "error" : "warning",
        route,
        flowName: worstCls.flowName,
        flowFile: worstCls.flowFile,
        metric: "CLS",
        actual,
        budget: budgets.cls,
        unit: "",
        summary: `Layout shift (CLS) on ${route}: ${actual} (budget ${budgets.cls})${el ? ` shifting ${el}` : ""}`,
        evidence: { url: worstCls.url, element: el },
        likelyCause:
          "Images, embeds, async banners, or web fonts changed size after initial paint without reserved space.",
        fixSuggestion: `Set explicit width/height or CSS aspect-ratio on ${el || "shifting elements"}, reserve skeleton height for async content, and use font-display: optional/swap with size-adjust.`,
        verifyCommand: worstCls.flowFile
          ? `npx spana test ${worstCls.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    const worstTtfb = routeSnaps
      .filter((s) => typeof s.navigation?.ttfbMs === "number")
      .toSorted((a, b) => (b.navigation?.ttfbMs ?? 0) - (a.navigation?.ttfbMs ?? 0))[0];
    if (worstTtfb && (worstTtfb.navigation?.ttfbMs ?? 0) > budgets.ttfbMs) {
      const actual = worstTtfb.navigation!.ttfbMs;
      issues.push({
        id: nextId("ttfb"),
        category: "ttfb",
        severity: actual > budgets.ttfbMs * 2 ? "error" : "warning",
        route,
        flowName: worstTtfb.flowName,
        flowFile: worstTtfb.flowFile,
        metric: "TTFB",
        actual,
        budget: budgets.ttfbMs,
        unit: "ms",
        summary: `Slow server TTFB on ${route}: ${actual} ms (budget ${budgets.ttfbMs} ms)`,
        evidence: { url: worstTtfb.url },
        likelyCause:
          "Slow SSR rendering, uncached database queries, or serial server waterfalls before sending the first HTML byte.",
        fixSuggestion:
          "Parallelize server data fetches, cache hot queries/SSR fragments, or stream HTML shell early.",
        verifyCommand: worstTtfb.flowFile
          ? `npx spana test ${worstTtfb.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    const worstLt = routeSnaps.toSorted((a, b) => b.longTaskTotalMs - a.longTaskTotalMs)[0];
    if (worstLt && worstLt.longTaskTotalMs > budgets.longTaskTotalMs) {
      const topScript = worstLt.blockingScripts[0];
      issues.push({
        id: nextId("longtask"),
        category: topScript ? "blocking-script" : "long-task",
        severity: worstLt.longTaskTotalMs > budgets.longTaskTotalMs * 2 ? "error" : "warning",
        route,
        flowName: worstLt.flowName,
        flowFile: worstLt.flowFile,
        metric: "LongTasks",
        actual: worstLt.longTaskTotalMs,
        budget: budgets.longTaskTotalMs,
        unit: "ms",
        summary: `Main-thread blocking on ${route}: ${worstLt.longTaskTotalMs} ms across ${worstLt.longTaskCount} long tasks (budget ${budgets.longTaskTotalMs} ms)`,
        evidence: {
          url: worstLt.url,
          scriptUrl: topScript?.sourceURL,
          functionName: topScript?.sourceFunctionName,
        },
        likelyCause: topScript
          ? `Long Animation Frame attributed to ${topScript.sourceFunctionName || topScript.invoker || "script"} in ${topScript.sourceURL || "inline"} (${topScript.durationMs} ms).`
          : "Large JS parse/hydration or synchronous computation blocking the main thread.",
        fixSuggestion:
          "Code-split non-critical routes/components, defer third-party scripts, and break up >50 ms synchronous work.",
        verifyCommand: worstLt.flowFile
          ? `npx spana test ${worstLt.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    const worstDom = routeSnaps.toSorted((a, b) => b.domNodeCount - a.domNodeCount)[0];
    if (worstDom && worstDom.domNodeCount > budgets.domNodeCount) {
      issues.push({
        id: nextId("dom"),
        category: "dom-size",
        severity: worstDom.domNodeCount > budgets.domNodeCount * 2 ? "error" : "warning",
        route,
        flowName: worstDom.flowName,
        flowFile: worstDom.flowFile,
        metric: "DOMNodes",
        actual: worstDom.domNodeCount,
        budget: budgets.domNodeCount,
        unit: "nodes",
        summary: `Large DOM on ${route}: ${worstDom.domNodeCount} nodes (budget ${budgets.domNodeCount})`,
        evidence: { url: worstDom.url },
        likelyCause:
          "Unvirtualized long lists/tables or deeply nested hidden panels mounted in the DOM.",
        fixSuggestion:
          "Virtualize long lists/tables, paginate large collections, and lazy-mount offscreen tabs/drawers.",
        verifyCommand: worstDom.flowFile
          ? `npx spana test ${worstDom.flowFile} --profile`
          : "npx spana test --profile",
      });
    }

    // Oversized assets (deduplicated per route by URL)
    const seenAssets = new Set<string>();
    for (const snap of routeSnaps) {
      for (const res of snap.largestResources) {
        if (res.transferSize > budgets.maxAssetBytes && !seenAssets.has(res.name)) {
          seenAssets.add(res.name);
          issues.push({
            id: nextId("asset"),
            category: "large-asset",
            severity: res.transferSize > budgets.maxAssetBytes * 2 ? "error" : "warning",
            route,
            flowName: snap.flowName,
            flowFile: snap.flowFile,
            metric: "AssetSize",
            actual: res.transferSize,
            budget: budgets.maxAssetBytes,
            unit: "bytes",
            summary: `Oversized ${res.initiatorType} asset on ${route}: ${fmtKb(res.transferSize)} (budget ${fmtKb(budgets.maxAssetBytes)}) — ${res.name}`,
            evidence: { url: snap.url, resourceUrl: res.name, transferSizeBytes: res.transferSize },
            likelyCause:
              "Uncompressed or unsplit bundle / unoptimized image shipped on initial load.",
            fixSuggestion:
              res.initiatorType === "img"
                ? `Resize and re-encode ${res.name} as WebP/AVIF with responsive srcset.`
                : `Enable Brotli/gzip compression, tree-shake unused exports, and lazy-load chunks for ${res.name}.`,
            verifyCommand: snap.flowFile
              ? `npx spana test ${snap.flowFile} --profile`
              : "npx spana test --profile",
          });
        }
      }
      for (const api of snap.slowApiCalls) {
        if (api.durationMs > budgets.slowApiMs && !seenAssets.has(`api:${api.name}`)) {
          seenAssets.add(`api:${api.name}`);
          issues.push({
            id: nextId("api"),
            category: "slow-api",
            severity: api.durationMs > budgets.slowApiMs * 2 ? "error" : "warning",
            route,
            flowName: snap.flowName,
            flowFile: snap.flowFile,
            metric: "ApiLatency",
            actual: api.durationMs,
            budget: budgets.slowApiMs,
            unit: "ms",
            summary: `Slow API call on ${route}: ${api.durationMs} ms (budget ${budgets.slowApiMs} ms) — ${api.name}`,
            evidence: { url: snap.url, resourceUrl: api.name },
            likelyCause:
              "Slow backend query, N+1 DB calls, or missing cache headers on API response.",
            fixSuggestion: `Profile the endpoint backing ${api.name}, add indexes/caching, or avoid over-fetching fields.`,
            verifyCommand: snap.flowFile
              ? `npx spana test ${snap.flowFile} --profile`
              : "npx spana test --profile",
          });
        }
      }
    }
  }

  // Sort errors first, then largest budget overrun ratio
  issues.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
    const ratioA = a.budget > 0 ? a.actual / a.budget : a.actual;
    const ratioB = b.budget > 0 ? b.actual / b.budget : b.actual;
    return ratioB - ratioA;
  });

  const routes: WebPerfRouteSummary[] = Array.from(byRoute.entries()).map(([route, list]) => {
    const flows = Array.from(
      new Set(list.map((s) => s.flowName).filter((x): x is string => Boolean(x))),
    );
    const lcps = list.map((s) => s.vitals.lcpMs).filter((n): n is number => typeof n === "number");
    const inps = list.map((s) => s.vitals.inpMs).filter((n): n is number => typeof n === "number");
    const ttfbs = list
      .map((s) => s.navigation?.ttfbMs)
      .filter((n): n is number => typeof n === "number");
    return {
      route,
      samples: list.length,
      flows,
      p95LcpMs: percentile95(lcps),
      p95InpMs: percentile95(inps),
      maxCls: Math.max(0, ...list.map((s) => s.vitals.cls)),
      p95TtfbMs: percentile95(ttfbs),
      maxLongTaskTotalMs: Math.max(0, ...list.map((s) => s.longTaskTotalMs)),
      maxDomNodes: Math.max(0, ...list.map((s) => s.domNodeCount)),
      issueCount: issues.filter((i) => i.route === route).length,
    };
  });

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

export function formatWebPerfConsoleSummary(report: WebPerfReport, reportPath?: string): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(
    `Web App Performance Profile (${report.totals.snapshots} snapshots across ${report.totals.routes} routes — ${report.totals.errors} errors, ${report.totals.warnings} warnings)`,
  );
  if (report.routes.length > 0) {
    lines.push(
      "  Route                  LCP(p95)  INP(p95)  CLS    TTFB(p95)  LongTasks  DOM    Issues",
    );
    for (const r of report.routes.slice(0, 15)) {
      const routeCol = r.route.length > 22 ? `…${r.route.slice(-21)}` : r.route.padEnd(22);
      const lcp = r.p95LcpMs !== undefined ? `${r.p95LcpMs}ms`.padEnd(9) : "-".padEnd(9);
      const inp = r.p95InpMs !== undefined ? `${r.p95InpMs}ms`.padEnd(9) : "-".padEnd(9);
      const cls = String(r.maxCls).padEnd(6);
      const ttfb = r.p95TtfbMs !== undefined ? `${r.p95TtfbMs}ms`.padEnd(10) : "-".padEnd(10);
      const lt = `${r.maxLongTaskTotalMs}ms`.padEnd(10);
      const dom = String(r.maxDomNodes).padEnd(6);
      lines.push(`  ${routeCol} ${lcp} ${inp} ${cls} ${ttfb} ${lt} ${dom} ${r.issueCount}`);
    }
  }
  if (report.issues.length > 0) {
    lines.push("");
    lines.push("  Top issues:");
    for (const issue of report.issues.slice(0, 8)) {
      const badge = issue.severity === "error" ? "[ERR]" : "[WARN]";
      lines.push(`    ${badge} ${issue.summary}`);
      lines.push(`          Fix: ${issue.fixSuggestion}`);
    }
  }
  if (reportPath) {
    lines.push("");
    lines.push(`  Report saved: ${reportPath}`);
    lines.push(`  Next: run \`npx spana perf fix ${reportPath}\` for a prioritized fix brief.`);
  }
  return lines.join("\n");
}

export function formatWebPerfFixBrief(report: WebPerfReport): string {
  const lines: string[] = [];
  lines.push("# Spana Web App Performance Fix Brief");
  lines.push("");
  lines.push(
    `Generated: ${report.generatedAt} | Snapshots: ${report.totals.snapshots} | Routes: ${report.totals.routes} | Errors: ${report.totals.errors} | Warnings: ${report.totals.warnings}`,
  );
  lines.push("");
  if (report.issues.length === 0) {
    lines.push("All profiled routes passed every performance budget. No fixes needed.");
    return lines.join("\n");
  }
  lines.push("## Prioritized Fixes");
  lines.push("");
  for (let i = 0; i < report.issues.length; i++) {
    const issue = report.issues[i]!;
    lines.push(`### ${i + 1}. [${issue.severity.toUpperCase()}] ${issue.summary}`);
    if (issue.flowName || issue.flowFile) {
      lines.push(
        `- **Flow:** ${issue.flowName ?? ""}${issue.flowFile ? ` (${issue.flowFile})` : ""}`,
      );
    }
    if (issue.evidence.element) lines.push(`- **Element:** \`${issue.evidence.element}\``);
    if (issue.evidence.resourceUrl) lines.push(`- **Resource:** \`${issue.evidence.resourceUrl}\``);
    if (issue.evidence.scriptUrl) {
      lines.push(
        `- **Script:** \`${issue.evidence.scriptUrl}\`${issue.evidence.functionName ? ` (\`${issue.evidence.functionName}\`)` : ""}`,
      );
    }
    lines.push(`- **Likely cause:** ${issue.likelyCause}`);
    lines.push(`- **Recommended fix:** ${issue.fixSuggestion}`);
    if (issue.verifyCommand) {
      lines.push(`- **Verify:** \`${issue.verifyCommand}\``);
    }
    lines.push("");
  }
  return lines.join("\n");
}
