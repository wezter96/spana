import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHtmlReporter, driverName } from "./html.js";
import type { FlowResult, RunSummary } from "./types.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-html-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});

function result(overrides: Partial<FlowResult> = {}): FlowResult {
  return uncheckedCast<FlowResult>({
    name: "flow",
    platform: "web",
    status: "passed",
    durationMs: 100,
    attempts: 1,
    ...overrides,
  });
}

function render(results: FlowResult[], overrides: Partial<RunSummary> = {}): string {
  const dir = tempDir();
  const reporter = createHtmlReporter(dir);
  reporter.onRunComplete?.(
    uncheckedCast<RunSummary>({
      results,
      platforms: ["web"],
      total: results.length,
      passed: results.filter((r) => r.status === "passed").length,
      failed: results.filter((r) => r.status === "failed").length,
      skipped: 0,
      flaky: 0,
      durationMs: 1000,
      ...overrides,
    }),
  );
  return readFileSync(join(dir, "report.html"), "utf8");
}

describe("driverName boundaries", () => {
  test("driver type names win over platform defaults", () => {
    expect(driverName("web", "cdp")).toBe("Direct CDP");
    expect(driverName("android", "uiautomator2")).toBe("UiAutomator2");
    expect(driverName("ios", "wda")).toBe("WebDriverAgent");
    expect(driverName("android", "appium")).toBe("Appium");
    expect(driverName("android", "android-agent")).toBe("Spana Android Agent");
    expect(driverName("macos", "macos-jxa")).toBe("macOS Accessibility (JXA)");
    expect(driverName("macos", "macos-background")).toBe("macOS in the background");
    expect(driverName("macos", "appium-mac2")).toBe("Appium Mac2");
    expect(driverName("windows", "windows-uia")).toBe("Windows UI Automation");
    expect(driverName("windows", "winappdriver")).toBe("WinAppDriver");
    expect(driverName("linux", "o-negative")).toBe("O-negative (Blood Native)");
    expect(driverName("android-tv", "android-tv")).toBe("Android TV");
    expect(driverName("tvos", "tvos-wda")).toBe("tvOS WebDriverAgent");
    expect(driverName("tvos", "tvos-simctl")).toBe("tvOS Simulator");
    expect(driverName("wasm", "wasm")).toBe("WASM");
    expect(driverName("web", "playwright")).toBe("Playwright");
    expect(driverName("electron", "electron")).toBe("Electron");
    expect(driverName("electrobun", "electrobun")).toBe("Electrobun");
  });

  test("unknown driver types fall back to platform names", () => {
    expect(driverName("web", "not-a-driver")).toBe("Playwright");
    expect(driverName("ios")).toBe("WebDriverAgent");
    expect(driverName("android")).toBe("UiAutomator2");
  });

  test("unknown platforms fall back to the raw platform string", () => {
    expect(driverName("haiku")).toBe("haiku");
  });
});

describe("html report escaping boundaries", () => {
  test("flow names with HTML metacharacters are escaped in the document", () => {
    const html = render([result({ name: '<script>alert("x")</script>' })]);
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot;x&quot;");
  });

  test("error messages with metacharacters are escaped", () => {
    const html = render([
      result({
        status: "failed",
        error: uncheckedCast<never>({
          category: "timeout",
          message: "<img src=x onerror=alert(1)>",
        }),
      }),
    ]);
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;img");
  });

  test("ampersands escape before angle brackets so entities are not double-encoded", () => {
    const html = render([result({ name: "a & <b>" })]);
    expect(html).toContain("a &amp; &lt;b&gt;");
    expect(html).not.toContain("&amp;lt;");
  });

  test("suggestions escape too", () => {
    const html = render([
      result({
        status: "failed",
        error: uncheckedCast<never>({
          category: "timeout",
          message: "m",
          suggestion: "<b>bold</b>",
        }),
      }),
    ]);
    expect(html).not.toContain("<b>bold</b>");
  });
});

describe("html report structure boundaries", () => {
  test("writes report.html into the output directory", () => {
    const dir = tempDir();
    const reporter = createHtmlReporter(dir);
    reporter.onRunComplete?.(
      uncheckedCast<RunSummary>({
        results: [result()],
        platforms: ["web"],
        total: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        flaky: 0,
        durationMs: 1000,
      }),
    );
    const html = readFileSync(join(dir, "report.html"), "utf8");
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("</html>");
  });

  test("durations render with one decimal in seconds", () => {
    const html = render([result({ durationMs: 2500 })]);
    expect(html).toContain("2.5s");
  });

  test("status badges use per-status classes", () => {
    const html = render([
      result({ name: "p", status: "passed" }),
      result({ name: "f", status: "failed" }),
      result({ name: "s", status: "skipped" }),
    ]);
    expect(html).toContain("badge-pass");
    expect(html).toContain("badge-fail");
    expect(html).toContain("badge-skip");
    expect(html).toContain("PASSED");
    expect(html).toContain("FAILED");
    expect(html).toContain("SKIPPED");
  });

  test("empty run renders a valid document without crashing", () => {
    const html = render([]);
    expect(html).toContain("</html>");
  });
});
