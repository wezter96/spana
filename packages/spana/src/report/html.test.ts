import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { Platform } from "../schemas/selector.js";
import { createHtmlReporter } from "./html.js";
import type { RunSummary } from "./types.js";

const createdDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-html-report-"));
  createdDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createHtmlReporter", () => {
  test("writes an escaped HTML report with embedded screenshots", () => {
    const outputDir = createTempDir();
    const screenshotDir = createTempDir();
    const finalScreenshot = join(screenshotDir, "final.png");
    const stepScreenshot = join(screenshotDir, "step.png");
    const consoleLogsPath = join(screenshotDir, "console-logs.json");
    const jsErrorsPath = join(screenshotDir, "js-errors.json");

    writeFileSync(finalScreenshot, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    writeFileSync(stepScreenshot, Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
    writeFileSync(
      consoleLogsPath,
      JSON.stringify([{ type: "info", text: 'ready <ok> & "quoted"' }]),
    );
    writeFileSync(
      jsErrorsPath,
      JSON.stringify([{ name: "Error", message: 'boom <bad> & "worse"' }]),
    );

    const reporter = createHtmlReporter(outputDir);
    const summary: RunSummary = {
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 1_234,
      platforms: ["web"],
      results: [
        {
          name: 'Checkout <danger> & "quotes"',
          platform: "web",
          status: "failed",
          durationMs: 321,
          error: { message: 'boom <bad> & "worse"', category: "unknown" },
          attachments: [
            { name: "failed-screenshot", contentType: "image/png", path: finalScreenshot },
            { name: "failed-console-logs", contentType: "application/json", path: consoleLogsPath },
            { name: "failed-js-errors", contentType: "application/json", path: jsErrorsPath },
          ],
          steps: [
            {
              command: 'tap <cta> & "confirm"',
              status: "failed",
              durationMs: 12,
              selector: { text: "<Save>" },
              attachments: [{ name: "step-shot", contentType: "image/png", path: stepScreenshot }],
            },
          ],
        },
      ],
    };

    reporter.onRunComplete(summary);

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).toContain("spana test report");
    expect(html).toContain("Checkout &lt;danger&gt; &amp; &quot;quotes&quot;");
    expect(html).toContain("boom &lt;bad&gt; &amp; &quot;worse&quot;");
    expect(html).toContain("tap &lt;cta&gt; &amp; &quot;confirm&quot;");
    expect(html).toContain("&lt;Save&gt;");
    expect(html).toContain("Playwright");
    expect(html).toContain("data:image/png;base64,3q2+7w==");
    expect(html).toContain("data:image/png;base64,yv66vg==");
    expect(html).toContain("Failure diagnostics");
    expect(html).toContain("Console logs");
    expect(html).toContain("ready &lt;ok&gt; &amp; &quot;quoted&quot;");
    expect(html).toContain("JavaScript errors");
    expect(html).toContain("boom &lt;bad&gt; &amp; &quot;worse&quot;");
  });

  test("playback JSON cannot break out of its <script> block", () => {
    const outputDir = createTempDir();
    const tracePath = join(createTempDir(), "flow-playback.json");
    const evil = "</script><img src=x onerror=alert(1)> & \u2028";
    writeFileSync(
      tracePath,
      JSON.stringify({
        version: 1,
        flowName: "f",
        platform: "web",
        startedAtIso: "2026-01-01T00:00:00Z",
        durationMs: 10,
        frames: [{ timestampMs: 0, dataBase64: "AA==", mimeType: "image/png" }],
        steps: [{ index: 0, command: evil, startedAtMs: 0, durationMs: 1, status: "passed" }],
      }),
    );
    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: ["web"],
      results: [
        {
          name: "f",
          platform: "web",
          status: "passed",
          durationMs: 10,
          attachments: [{ name: "playback", contentType: "application/json", path: tracePath }],
        },
      ],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    const match = html.match(/<script type="application\/json" class="pb-data">([^]*?)<\/script>/);
    const json = match?.[1];
    if (!json) throw new Error("expected embedded pb-data JSON");
    expect(json).not.toMatch(/[<>&\u2028]/);
    expect(JSON.parse(json).steps[0].command).toBe(evil);
  });

  test("escapes unknown driver labels derived from custom platforms", () => {
    const outputDir = createTempDir();
    const platform = uncheckedCast<Platform>("web<img src=x onerror=alert(1)>");
    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: [platform],
      results: [{ name: "f", platform, status: "passed", durationMs: 10 }],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).not.toContain("(<img src=x onerror=alert(1)>)");
    expect(html).toContain("(web&lt;img src=x onerror=alert(1)&gt;)");
  });

  test("reads visual diff directories for slash-prefixed flow names", () => {
    const outputDir = createTempDir();
    const diffDir = join(outputDir, "checkout-web");
    mkdirSync(diffDir, { recursive: true });
    writeFileSync(join(diffDir, "shot-diff.png"), "diff");

    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: ["web"],
      results: [{ name: "/checkout", platform: "web", status: "failed", durationMs: 10 }],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).toContain("Visual diff");
  });

  test("renders expected and actual screenshots when dimensions differ without a diff image", () => {
    const outputDir = createTempDir();
    const diffDir = join(outputDir, "resize-web");
    mkdirSync(diffDir, { recursive: true });
    writeFileSync(join(diffDir, "card-expected.png"), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    writeFileSync(join(diffDir, "card-actual.png"), Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
    // Orphan actual without expected or diff (e.g., missing baseline) should not appear as a visual diff.
    writeFileSync(join(diffDir, "orphan-actual.png"), Buffer.from([0x01, 0x02, 0x03, 0x04]));
    writeFileSync(join(diffDir, "<xss>-expected.png"), Buffer.from([0xaa, 0xbb]));
    writeFileSync(join(diffDir, "<xss>-actual.png"), Buffer.from([0xcc, 0xdd]));

    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: ["web"],
      results: [{ name: "resize", platform: "web", status: "failed", durationMs: 10 }],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).toContain("Visual diff");
    expect(html).toContain("data:image/png;base64,3q2+7w==");
    expect(html).toContain("data:image/png;base64,yv66vg==");
    expect(html).toContain("no file");
    expect(html).not.toContain("data:image/png;base64,AQIDBA==");
    expect(html).not.toContain("<xss>");
    expect(html).toContain("&lt;xss&gt;");
  });

  test("does not read visual diff directories outside the report output", () => {
    const parentDir = createTempDir();
    const outputDir = join(parentDir, "report");
    const escapedDiffDir = join(parentDir, "escape-web");
    mkdirSync(escapedDiffDir, { recursive: true });
    writeFileSync(join(escapedDiffDir, "shot-diff.png"), "diff");
    writeFileSync(join(escapedDiffDir, "shot-actual.png"), "actual");
    writeFileSync(join(escapedDiffDir, "shot-expected.png"), "expected");

    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: ["web"],
      results: [{ name: "../escape", platform: "web", status: "failed", durationMs: 10 }],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).not.toContain("Visual diff");
    expect(html).not.toContain("data:image/png;base64");
  });

  test("escapes malformed playback frame data in image attributes", () => {
    const outputDir = createTempDir();
    const tracePath = join(createTempDir(), "flow-playback.json");
    writeFileSync(
      tracePath,
      JSON.stringify({
        version: 1,
        flowName: "f",
        platform: "web",
        startedAtIso: "2026-01-01T00:00:00Z",
        durationMs: 10,
        frames: [{ timestampMs: 0, dataBase64: 'AA==" onerror="alert(1)', mimeType: "image/png" }],
        steps: [],
      }),
    );
    createHtmlReporter(outputDir).onRunComplete({
      total: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      flaky: 0,
      durationMs: 10,
      platforms: ["web"],
      results: [
        {
          name: "f",
          platform: "web",
          status: "passed",
          durationMs: 10,
          attachments: [{ name: "playback", contentType: "application/json", path: tracePath }],
        },
      ],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).not.toContain('AA==" onerror="alert(1)');
    expect(html).toContain("AA==&quot; onerror=&quot;alert(1)");
  });

  test("omits screenshot sections when files are missing", () => {
    const outputDir = createTempDir();
    const reporter = createHtmlReporter(outputDir);

    reporter.onRunComplete({
      total: 2,
      passed: 1,
      failed: 0,
      skipped: 1,
      flaky: 0,
      durationMs: 500,
      platforms: ["android", "ios"],
      results: [
        {
          name: "Android smoke",
          platform: "android",
          status: "passed",
          durationMs: 100,
          attachments: [
            {
              name: "failed-screenshot",
              contentType: "image/png",
              path: join(outputDir, "missing.png"),
            },
          ],
        },
        {
          name: "iOS skip",
          platform: "ios",
          status: "skipped",
          durationMs: 50,
        },
      ],
    });

    const html = readFileSync(join(outputDir, "report.html"), "utf8");
    expect(html).toContain("<title>spana &mdash; 2 flows</title>");
    expect(html).not.toContain("Final state");
    expect(html).not.toContain("Step screenshots");
  });
});
