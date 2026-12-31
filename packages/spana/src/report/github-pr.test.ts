import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PNG } from "pngjs";
import { createGitHubPrReporter, formatGitHubPrMarkdown } from "./github-pr.js";
import { createFailureBundle } from "./failure-bundle.js";
import { compareScreenshots } from "../core/screenshot-compare.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = r;
    png.data[i * 4 + 1] = g;
    png.data[i * 4 + 2] = b;
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

describe("GitHub PR reporter, inline failure diagnostics, and layout-tolerant screenshot diff", () => {
  test("formatGitHubPrMarkdown & createGitHubPrReporter emit PR summary with filter savings and failure details", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-gh-pr-"));
    tempDirs.push(dir);

    const summary = {
      total: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 2450,
      platforms: ["web" as const, "ios" as const],
      results: [
        {
          name: "sign-in",
          platform: "web" as const,
          status: "passed" as const,
          durationMs: 450,
          steps: [],
        },
        {
          name: "checkout",
          platform: "ios" as const,
          status: "failed" as const,
          durationMs: 2000,
          steps: [],
          error: {
            message: "Element not found: pay-btn",
            category: "element-not-found" as const,
            suggestion: "Add data-testid='pay-btn'",
          },
        },
      ],
    };

    const md = formatGitHubPrMarkdown(summary, ["decision kept 2 of 20 flows, left out 18"]);
    expect(md).toContain("Spana E2E — 1 flow(s) failed");
    expect(md).toContain("decision kept 2 of 20 flows&#44; left out 18");
    expect(md).toContain("Element not found: pay-btn");

    const reporter = createGitHubPrReporter({
      outputDir: dir,
      filterSummaries: ["decision kept 2 of 20 flows, left out 18"],
      writeStepSummary: false,
    });
    reporter.onRunComplete(summary);
    const writtenPath = join(dir, "github-pr-summary.md");
    expect(existsSync(writtenPath)).toBe(true);
    expect(readFileSync(writtenPath, "utf-8")).toContain("Platform Breakdown");
  });

  test("neutralizes markdown and HTML control boundaries in failure details", () => {
    const md = formatGitHubPrMarkdown({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 1,
      platforms: ["web" as const],
      results: [
        {
          name: "checkout </summary><img src=x onerror=alert(1)>",
          platform: "web" as const,
          status: "failed" as const,
          durationMs: 1,
          steps: [],
          error: {
            message: ["before", "```", "<script>alert(1)</script>", "after\u001b[31m"].join("\n"),
            category: "unknown" as const,
            suggestion: 'Use "quotes" & <img src=x onerror=alert(2)>',
          },
        },
      ],
    });

    expect(md).toContain(
      "checkout &#60;&#47;summary&#62;&#60;img src&#61;x onerror&#61;alert&#40;1&#41;&#62;",
    );
    expect(md).toContain(
      ["````", "before", "```", "<script>alert(1)</script>", "after", "````"].join("\n"),
    );
    expect(md).toContain(
      "**Suggestion:** Use &#34;quotes&#34; &#38; &#60;img src&#61;x onerror&#61;alert&#40;2&#41;&#62;",
    );
    expect(md).not.toContain("\u001b");
    expect(md).not.toContain("Stryker was here");

    const ansiMd = formatGitHubPrMarkdown({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 1,
      platforms: ["web" as const],
      results: [
        {
          name: "ansi",
          platform: "web" as const,
          status: "failed" as const,
          durationMs: 1,
          steps: [],
          error: {
            message: "hide\u001b[?25l cursor\u001b[1;31m red\u0007 shape\u001b[2 q",
            category: "unknown" as const,
          },
        },
      ],
    });
    expect(ansiMd).toContain("hide cursor red shape");
    expect(ansiMd).not.toContain("Stryker was here");
    expect(ansiMd).not.toContain("\u001b");
    expect(ansiMd).not.toContain("\u0007");
  });

  test("encodes markdown punctuation in contributor text without corrupting snippets", () => {
    const md = formatGitHubPrMarkdown(
      {
        total: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        flaky: 0,
        durationMs: 1,
        platforms: ["web" as const],
        results: [
          {
            name: "snippet",
            platform: "web" as const,
            status: "failed" as const,
            durationMs: 1,
            steps: [],
            error: {
              message: "boom",
              category: "unknown" as const,
              suggestion: 'Use `{ direction: "up" }`.',
            },
          },
        ],
      },
      ["[opening](https://evil.example)"],
    );

    expect(md).not.toContain("[opening](");
    expect(md).toContain("&#91;opening&#93;");
    expect(md).toContain("Use &#96;&#123; direction&#58; &#34;up&#34; &#125;&#96;&#46;");
    expect(md).not.toContain("&quot;");
  });

  test("strips ANSI escape and control character boundaries exactly", () => {
    const escapeCases: Array<readonly [string, string]> = [
      ["a\u001b@b", "ab"],
      ["c\u001bZb", "cb"],
      ["d\u001b\\b", "db"],
      ["e\u001b]b", "eb"],
      ["f\u001b^b", "fb"],
      ["g\u001b_b", "gb"],
      ["h\u001b!b", "h!b"],
      ["i\u001b[1@j", "ij"],
      ["k\u001b[1~l", "kl"],
    ];
    const controlCodes = [
      ...Array.from({ length: 9 }, (_v, code) => code),
      11,
      12,
      ...Array.from({ length: 13 }, (_v, index) => index + 14),
      ...Array.from({ length: 4 }, (_v, index) => index + 28),
      127,
    ];
    const controlNoise = controlCodes
      .map((code, index) => `${String.fromCharCode(code)}${index}`)
      .join("");
    const expectedNoise = controlCodes.map((_code, index) => `${index}`).join("");
    const md = formatGitHubPrMarkdown({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 1,
      platforms: ["web" as const],
      results: [
        {
          name: "controls",
          platform: "web" as const,
          status: "failed" as const,
          durationMs: 1,
          steps: [],
          error: {
            message: `${escapeCases.map(([input]) => input).join("\n")}\n${controlNoise}`,
            category: "unknown" as const,
          },
        },
      ],
    });

    expect(md).toContain(
      [...escapeCases.map(([_input, output]) => output), expectedNoise].join("\n"),
    );
  });

  test("formats successful, empty, skipped, and unknown-error boundaries exactly", () => {
    expect(
      formatGitHubPrMarkdown({
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        flaky: 0,
        durationMs: 0,
        platforms: [],
        results: [],
      }),
    ).toBe(
      [
        "## ✅ Spana E2E — All flows passed",
        "",
        "| Passed | Failed | Skipped | Duration |",
        "| ---: | ---: | ---: | ---: |",
        "| 0 | 0 | 0 | 0.00s |",
        "",
      ].join("\n"),
    );

    const md = formatGitHubPrMarkdown({
      total: 2,
      passed: 0,
      failed: 1,
      skipped: 1,
      flaky: 0,
      durationMs: 1234,
      platforms: ["web" as const],
      results: [
        {
          name: "skipped-flow",
          platform: "web" as const,
          status: "skipped" as const,
          durationMs: 0,
          steps: [],
        },
        {
          name: "unknown",
          platform: "web" as const,
          status: "failed" as const,
          durationMs: 1234,
          steps: [],
        },
      ],
    });
    expect(md).toContain("| 0 | 1 | 1 | 1.23s |");
    expect(md).toContain("| <code>web</code> | 0 | 1 | 1 |");
    expect(md).toContain("Unknown failure");
    expect(md).not.toContain("skipped-flow (0ms)");
    expect(md).toBe(
      [
        "## ❌ Spana E2E — 1 flow(s) failed",
        "",
        "| Passed | Failed | Skipped | Duration |",
        "| ---: | ---: | ---: | ---: |",
        "| 0 | 1 | 1 | 1.23s |",
        "",
        "### Platform Breakdown",
        "",
        "| Platform | Passed | Failed | Skipped |",
        "| --- | ---: | ---: | ---: |",
        "| <code>web</code> | 0 | 1 | 1 |",
        "",
        "### Failures",
        "",
        "<details>",
        "<summary>❌ <code>web</code> — unknown (1234ms)</summary>",
        "",
        "```",
        "Unknown failure",
        "```",
        "</details>",
        "",
      ].join("\n"),
    );
  });

  test("appends markdown to GITHUB_STEP_SUMMARY when enabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-gh-step-"));
    tempDirs.push(dir);
    const stepPath = join(dir, "step-summary.md");
    writeFileSync(stepPath, "existing", "utf-8");
    const prior = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = stepPath;
    try {
      createGitHubPrReporter({ outputDir: dir }).onRunComplete({
        total: 1,
        passed: 1,
        failed: 0,
        skipped: 0,
        flaky: 0,
        durationMs: 10,
        platforms: ["web" as const],
        results: [],
      });
    } finally {
      if (prior === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = prior;
    }

    expect(readFileSync(stepPath, "utf-8")).toContain("existing\n## ✅ Spana E2E");
  });

  test("createFailureBundle inlines runtimeDiagnostics from console-logs.json and js-errors.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-bundle-diag-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "console-logs.json"),
      JSON.stringify([
        { type: "warning", text: "deprecated prop" },
        { type: "error", text: "POST /api/orders 500" },
      ]),
    );
    writeFileSync(
      join(dir, "js-errors.json"),
      JSON.stringify([{ message: "ReferenceError: cart is not defined" }]),
    );

    const bundle = createFailureBundle(
      "checkout",
      "web",
      [
        {
          command: "tap",
          selector: { testID: "pay" },
          status: "failed",
          durationMs: 50,
          error: "missing",
        },
      ],
      { message: "missing", category: "element-not-found" },
      dir,
    );

    expect(bundle.runtimeDiagnostics).toEqual({
      consoleErrorCount: 1,
      consoleWarnCount: 1,
      recentConsoleErrors: ["POST /api/orders 500"],
      jsErrorCount: 1,
      recentJsErrors: ["ReferenceError: cart is not defined"],
    });
  });

  test("compareScreenshots layout-tolerant mode ignores subtle subpixel shifts but catches real layout diffs", () => {
    const base = makeSolidPng(16, 16, 200, 200, 200);
    const slightShift = makeSolidPng(16, 16, 205, 205, 205);
    const bigChange = makeSolidPng(16, 16, 40, 40, 40);

    const tolerantPass = compareScreenshots(base, slightShift, { mode: "layout-tolerant" });
    expect(tolerantPass.match).toBe(true);
    expect(tolerantPass.mode).toBe("layout-tolerant");

    const tolerantFail = compareScreenshots(base, bigChange, { mode: "layout-tolerant" });
    expect(tolerantFail.match).toBe(false);
    expect(tolerantFail.diffImage).toBeDefined();
  });
});
