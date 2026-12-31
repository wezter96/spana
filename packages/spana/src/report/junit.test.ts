import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJUnitReporter } from "./junit.js";
import type { FlowResult, RunSummary } from "./types.js";

const outputDir = mkdtempSync(join(tmpdir(), "spana-junit-"));

function flow(overrides: Partial<FlowResult>): FlowResult {
  return {
    name: "flow",
    platform: "web",
    status: "passed",
    durationMs: 0,
    ...overrides,
  };
}

function writeXml(
  fileName: string,
  results: FlowResult[],
  overrides: Partial<RunSummary> = {},
): string {
  const reportPath = join(outputDir, fileName);
  createJUnitReporter(reportPath).onRunComplete({
    total: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    failed: results.filter((result) => result.status === "failed").length,
    skipped: results.filter((result) => result.status === "skipped").length,
    flaky: 0,
    durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
    platforms: [...new Set(results.map((result) => result.platform))],
    results,
    ...overrides,
  });
  return readFileSync(reportPath, "utf8");
}

function hasXmlInvalidCharacter(xml: string): boolean {
  for (const char of xml) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (
      codePoint !== 0x09 &&
      codePoint !== 0x0a &&
      codePoint !== 0x0d &&
      (codePoint < 0x20 || (codePoint > 0xd7ff && codePoint < 0xe000) || codePoint > 0xfffd) &&
      codePoint < 0x10000
    ) {
      return true;
    }
  }
  return false;
}

afterAll(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

describe("junit reporter", () => {
  test("writes escaped xml with attachments and step output", () => {
    const reporter = createJUnitReporter(outputDir);

    reporter.onRunComplete({
      total: 2,
      passed: 0,
      failed: 1,
      skipped: 1,
      flaky: 0,
      durationMs: 1500,
      platforms: ["web", "ios"],
      results: [
        {
          name: "broken <flow>",
          platform: "web",
          status: "failed",
          durationMs: 1000,
          error: { message: 'boom & "bust"', stack: "line <1>", category: "unknown" },
          attachments: [{ name: "shot", contentType: "image/png", path: "/tmp/shot.png" }],
          steps: [
            {
              command: "tap",
              status: "failed",
              durationMs: 50,
              selector: { testID: "login" },
              error: "missing",
            },
          ],
        },
        {
          name: "skipped",
          platform: "ios",
          status: "skipped",
          durationMs: 500,
        },
      ],
    });

    const reportPath = join(outputDir, "junit-report.xml");
    const xml = readFileSync(reportPath, "utf8");

    expect(xml).toContain('name="broken &lt;flow&gt;"');
    expect(xml).toContain('<failure message="boom &amp; &quot;bust&quot;">');
    expect(xml).toContain("<skipped/>");
    expect(xml).toContain("attachment shot (image/png): /tmp/shot.png");
    expect(xml).toContain("selector={&quot;testID&quot;:&quot;login&quot;}");
  });

  test("replaces XML-invalid control characters in interpolated payloads", () => {
    const reportPath = join(outputDir, "invalid-controls.xml");
    createJUnitReporter(reportPath).onRunComplete({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 1,
      platforms: ["web"],
      results: [
        {
          name: "bad\u0000flow",
          platform: "web",
          status: "failed",
          durationMs: 1,
          error: { message: "bad\u000bmessage", stack: "bad\u001fstack", category: "unknown" },
          tags: ["bad\u0007tag"],
          annotations: [{ type: "bad\u0001type", description: "bad\u0002description" }],
          attachments: [
            { name: "bad\u0003name", contentType: "text/plain", path: "bad\u0004path" },
          ],
          steps: [
            {
              command: "tap\u0005",
              status: "failed",
              durationMs: 1,
              error: "bad\u0006step",
            },
          ],
        },
      ],
    });

    const xml = readFileSync(reportPath, "utf8");
    expect(hasXmlInvalidCharacter(xml)).toBe(false);
    expect(xml).toContain("bad�flow");
    expect(xml).toContain("bad�message");
    expect(xml).toContain("bad�step");
  });

  test("a failed flow remains a junit failure even when its structured error is missing", () => {
    const reportPath = join(outputDir, "missing-error.xml");
    createJUnitReporter(reportPath).onRunComplete({
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      flaky: 0,
      durationMs: 0,
      platforms: ["web"],
      results: [{ name: "broken", platform: "web", status: "failed", durationMs: 0 }],
    });

    const xml = readFileSync(reportPath, "utf8");
    expect(xml).toContain("<failure");
    expect(xml).toContain('failures="1"');
  });
  test("preserves every XML boundary character and replaces every invalid boundary", () => {
    const valid = ["\t", "\n", "\r", " ", "\uD7FF", "\uE000", "\uFFFD", "\u{10000}", "😀"].join("");
    expect(writeXml("xml-valid-boundaries.xml", [flow({ name: valid })])).toContain(
      `name="${valid}"`,
    );

    const invalid = [
      "\u0008",
      "\u000b",
      "\u000c",
      "\u000e",
      "\u001f",
      "\uFFFE",
      "\uFFFF",
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdc00),
    ];
    const input = invalid.map((char, index) => `x${index}${char}`).join("");
    const expected = invalid.map((_, index) => `x${index}�`).join("");
    expect(writeXml("xml-invalid-boundaries.xml", [flow({ name: input })])).toContain(
      `name="${expected}"`,
    );
  });

  test("corrupt non-finite and negative durations become zero seconds", () => {
    const xml = writeXml(
      "corrupt-durations.xml",
      [flow({ durationMs: Number.NaN }), flow({ durationMs: Infinity }), flow({ durationMs: -1 })],
      { durationMs: -Infinity },
    );
    expect(xml).toContain('tests="3" failures="0" time="0.000"');
    expect(xml).toContain('testsuite name="web" tests="3" failures="0" skipped="0" time="0.000"');
    expect(xml.match(/time="0\.000"/g)).toHaveLength(5);
    expect(xml).not.toContain("NaN");
    expect(xml).not.toContain("Infinity");
  });
  test("writes the complete platform, outcome, property, step, and attachment contract", () => {
    const xml = writeXml("rich-contract.xml", [
      flow({
        name: "failed flow",
        status: "failed",
        durationMs: 1234,
        error: { message: 'boom & "bust"', stack: "line <1>", category: "unknown" },
        tags: ["fast", "regression"],
        annotations: [{ type: "issue", description: "Bug" }, { type: "empty" }],
        attachments: [{ name: "shot", contentType: "image/png", path: "/tmp/shot.png" }],
        scenarioSteps: [
          { keyword: "Given", text: "setup", status: "passed", durationMs: 0 },
          { keyword: "When", text: "act", status: "failed", durationMs: 25, error: "bad <act>" },
        ],
        steps: [
          { command: "tap", status: "passed", durationMs: 10, selector: { testID: "login" } },
          {
            command: "fill",
            status: "failed",
            durationMs: 20,
            error: "missing",
            attachments: [{ name: "step-shot", contentType: "image/png", path: "/tmp/step.png" }],
          },
        ],
      }),
      flow({ name: "passed flow" }),
      flow({
        name: "skipped flow",
        platform: "ios",
        status: "skipped",
        skipReason: "not supported",
      }),
      flow({ name: "fixme flow", platform: "ios", status: "skipped", modifier: "fixme" }),
    ]);
    const normalized = xml.replace(/timestamp="[^"]+"/, 'timestamp="<ts>"');

    expect(normalized).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<testsuites name="spana" tests="4" failures="1" time="1.234" timestamp="<ts>">',
        '  <testsuite name="web" tests="2" failures="1" skipped="0" time="1.234">',
        '    <testcase name="failed flow" classname="spana.web" time="1.234">',
        "      <properties>",
        '        <property name="tag" value="fast"/>',
        '        <property name="tag" value="regression"/>',
        '        <property name="issue" value="Bug"/>',
        '        <property name="empty" value=""/>',
        "      </properties>",
        '      <failure message="boom &amp; &quot;bust&quot;">',
        "line &lt;1&gt;",
        "      </failure>",
        "      <system-out>Given setup [passed]",
        "When act [failed] (25ms)",
        "  error: bad &lt;act&gt;",
        "attachment shot (image/png): /tmp/shot.png",
        "step 1 tap [passed] selector={&quot;testID&quot;:&quot;login&quot;}",
        "step 2 fill [failed] error=missing",
        "step 2 fill [failed] attachment step-shot (image/png): /tmp/step.png</system-out>",
        "    </testcase>",
        '    <testcase name="passed flow" classname="spana.web" time="0.000">',
        "    </testcase>",
        "  </testsuite>",
        '  <testsuite name="ios" tests="2" failures="0" skipped="2" time="0.000">',
        '    <testcase name="skipped flow" classname="spana.ios" time="0.000">',
        '      <skipped message="not supported"/>',
        "    </testcase>",
        '    <testcase name="fixme flow" classname="spana.ios" time="0.000">',
        '      <skipped message="fixme"/>',
        "    </testcase>",
        "  </testsuite>",
        "</testsuites>",
      ].join("\n"),
    );
  });
  test("status alone controls outcomes, stackless failures stay empty, and apostrophes escape", () => {
    const xml = writeXml("outcome-authority.xml", [
      flow({
        name: "passed 'diagnostic'",
        error: { message: "ignored", category: "unknown" },
      }),
      flow({
        name: "stackless",
        status: "failed",
        error: { message: "plain 'failure'", category: "unknown" },
      }),
    ]);

    expect(xml).toContain(
      '    <testcase name="passed &apos;diagnostic&apos;" classname="spana.web" time="0.000">\n    </testcase>',
    );
    expect(xml).toContain('<failure message="plain &apos;failure&apos;">\n      </failure>');
    expect(xml).not.toContain("ignored");
  });
});
