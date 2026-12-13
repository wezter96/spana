import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WEB_PERF_BUDGETS,
  WEB_PERF_INIT_SCRIPT,
  WEB_PERF_SNAPSHOT_EXPR,
  analyzeWebPerfSnapshots,
  formatWebPerfConsoleSummary,
  formatWebPerfFixBrief,
  type WebPerfSnapshot,
} from "./web-perf.js";

function makeSnapshot(overrides: Partial<WebPerfSnapshot> = {}): WebPerfSnapshot {
  return {
    url: "http://localhost:3000/dashboard",
    pathname: "/dashboard",
    timestamp: "2026-12-02T00:00:00.000Z",
    flowName: "dashboard loads",
    flowFile: "flows/dashboard.flow.ts",
    navigation: {
      ttfbMs: 120,
      domContentLoadedMs: 280,
      loadEventMs: 420,
      transferSizeBytes: 32_000,
    },
    vitals: {
      fcpMs: 220,
      lcpMs: 650,
      cls: 0.01,
      inpMs: 32,
    },
    longTaskCount: 0,
    longTaskTotalMs: 0,
    blockingScripts: [],
    resourceCount: 12,
    slowestResources: [],
    largestResources: [],
    slowApiCalls: [],
    domNodeCount: 240,
    ...overrides,
  };
}

describe("web-perf collector, analyzer & fix brief", () => {
  test("init script and snapshot expression are valid JavaScript", () => {
    const transpiler = new Bun.Transpiler({ loader: "js" });
    expect(() => transpiler.transformSync(WEB_PERF_INIT_SCRIPT)).not.toThrow();
    expect(() => transpiler.transformSync(`(${WEB_PERF_SNAPSHOT_EXPR});`)).not.toThrow();
    expect(WEB_PERF_INIT_SCRIPT).toContain("largest-contentful-paint");
    expect(WEB_PERF_INIT_SCRIPT).toContain("layout-shift");
    expect(WEB_PERF_INIT_SCRIPT).toContain("long-animation-frame");
  });

  test("passes cleanly when all metrics are within default budgets", () => {
    const report = analyzeWebPerfSnapshots([makeSnapshot()]);
    expect(report.totals.passed).toBe(true);
    expect(report.totals.errors).toBe(0);
    expect(report.totals.warnings).toBe(0);
    expect(report.routes).toHaveLength(1);
    expect(report.routes[0]?.route).toBe("/dashboard");
    expect(formatWebPerfFixBrief(report)).toContain("passed every performance budget");
  });

  test("flags LCP, INP, CLS, LoAF blocking script, large asset, slow API, and DOM size with evidence", () => {
    const slowSnap = makeSnapshot({
      url: "http://localhost:3000/checkout",
      pathname: "/checkout",
      navigation: {
        ttfbMs: 1900,
        domContentLoadedMs: 2400,
        loadEventMs: 4900,
        transferSizeBytes: 85_000,
      },
      vitals: {
        fcpMs: 1200,
        lcpMs: 4400,
        lcpElement: 'img[data-testid="hero-banner"]',
        lcpUrl: "http://localhost:3000/images/hero.png",
        cls: 0.31,
        clsElements: ["div.promo-banner"],
        inpMs: 480,
        inpTarget: 'button[data-testid="pay-now"]',
        inpEvent: "click",
      },
      longTaskCount: 5,
      longTaskTotalMs: 740,
      blockingScripts: [
        {
          sourceURL: "http://localhost:3000/assets/checkout.js",
          sourceFunctionName: "recalculateCart",
          invoker: "event-listener",
          durationMs: 310,
        },
      ],
      largestResources: [
        {
          name: "http://localhost:3000/assets/vendor.js",
          initiatorType: "script",
          durationMs: 320,
          transferSize: 640_000,
        },
      ],
      slowApiCalls: [
        {
          name: "http://localhost:3000/api/checkout/quote",
          initiatorType: "fetch",
          durationMs: 1350,
          transferSize: 4_200,
        },
      ],
      domNodeCount: 3400,
    });

    const report = analyzeWebPerfSnapshots([slowSnap], DEFAULT_WEB_PERF_BUDGETS);
    expect(report.totals.passed).toBe(false);
    expect(report.totals.errors).toBeGreaterThan(0);

    const categories = new Set(report.issues.map((i) => i.category));
    expect(categories.has("lcp")).toBe(true);
    expect(categories.has("inp")).toBe(true);
    expect(categories.has("cls")).toBe(true);
    expect(categories.has("ttfb")).toBe(true);
    expect(categories.has("blocking-script")).toBe(true);
    expect(categories.has("large-asset")).toBe(true);
    expect(categories.has("slow-api")).toBe(true);
    expect(categories.has("dom-size")).toBe(true);

    // Errors are sorted before warnings
    const firstWarnIdx = report.issues.findIndex((i) => i.severity === "warning");
    const lastErrIdx = report.issues.map((i) => i.severity).lastIndexOf("error");
    expect(lastErrIdx).toBeGreaterThanOrEqual(0);
    expect(firstWarnIdx === -1 || lastErrIdx < firstWarnIdx).toBe(true);

    const consoleSummary = formatWebPerfConsoleSummary(report, ".spana/perf-report.json");
    expect(consoleSummary).toContain("/checkout");
    expect(consoleSummary).toContain("npx spana perf fix");

    const fixBrief = formatWebPerfFixBrief(report);
    expect(fixBrief).toContain('img[data-testid="hero-banner"]');
    expect(fixBrief).toContain("recalculateCart");
    expect(fixBrief).toContain("http://localhost:3000/api/checkout/quote");
    expect(fixBrief).toContain("npx spana test flows/dashboard.flow.ts --profile");
  });
});
