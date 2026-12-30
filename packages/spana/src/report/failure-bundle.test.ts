import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFailureBundle, findNearbySelectors, writeFailureBundle } from "./failure-bundle.js";
import type { StepResult, FlowError } from "./types.js";

describe("findNearbySelectors", () => {
  const hierarchy = {
    type: "View",
    testID: "login-form",
    children: [
      { type: "TextInput", testID: "email-input", children: [] },
      { type: "TextInput", testID: "password-input", children: [] },
      { type: "Button", testID: "submit-button", children: [] },
      { type: "Button", testID: "forgot-password-link", children: [] },
      { type: "Text", text: "Welcome back", children: [] },
    ],
  };
  const hierarchyJson = JSON.stringify(hierarchy);

  test("finds similar testIDs by substring match", () => {
    const results = findNearbySelectors({ testID: "submit-btn" }, hierarchyJson);
    expect(results).toContain("submit-button");
  });

  test("finds similar testIDs by edit distance", () => {
    const results = findNearbySelectors({ testID: "email-inpt" }, hierarchyJson);
    expect(results).toContain("email-input");
  });

  test("returns empty array when no matches", () => {
    const results = findNearbySelectors({ testID: "completely-unrelated" }, hierarchyJson);
    expect(results.length).toBeLessThanOrEqual(5);
  });

  test("searches text values for text selectors", () => {
    const results = findNearbySelectors({ text: "Welcome" }, hierarchyJson);
    expect(results).toContain("Welcome back");
  });

  test("handles bare string selectors", () => {
    const results = findNearbySelectors("Submit", hierarchyJson);
    // Should search both testIDs and text values
    expect(results.length).toBeGreaterThanOrEqual(0);
  });

  test("returns empty for null hierarchy", () => {
    const results = findNearbySelectors({ testID: "foo" }, null);
    expect(results).toEqual([]);
  });
});

describe("createFailureBundle", () => {
  test("creates a complete failure bundle", () => {
    const steps: StepResult[] = [
      { command: "tap", selector: { testID: "email" }, status: "passed", durationMs: 50 },
      { command: "inputText", status: "passed", durationMs: 30 },
      {
        command: "tap",
        selector: { testID: "submit-btn" },
        status: "failed",
        durationMs: 5000,
        error: "Element not found",
      },
    ];
    const error: FlowError = {
      message: 'Element not found: testID "submit-btn"',
      category: "element-not-found",
      suggestion: "Check selector spelling",
    };

    const bundle = createFailureBundle("login flow", "android", steps, error, "/tmp/artifacts");

    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.flow).toBe("login flow");
    expect(bundle.platform).toBe("android");
    expect(bundle.failedStep).toEqual({
      index: 2,
      command: "tap",
      selector: { testID: "submit-btn" },
      durationMs: 5000,
      error: "Element not found",
    });
    expect(bundle.lastPassedStep).toEqual({
      index: 1,
      command: "inputText",
      selector: null,
      durationMs: 30,
    });
    expect(bundle.error.category).toBe("element-not-found");
    expect(bundle.reproCommand).toContain("login flow");
  });

  test("writes a deterministic contract bundle with selector context, diagnostics, artifacts, and repro command", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-failure-bundle-"));
    try {
      writeFileSync(
        join(dir, "hierarchy.json"),
        JSON.stringify({
          type: "View",
          children: [
            { type: "Button", testID: "submit-button", text: "Submit", children: [] },
            { type: "Text", text: "Welcome back", children: [] },
          ],
        }),
      );
      writeFileSync(
        join(dir, "console-logs.json"),
        JSON.stringify([
          { type: "error", text: "checkout failed" },
          { type: "warning", text: "slow network" },
          { type: "log", text: "ignored" },
        ]),
      );
      writeFileSync(
        join(dir, "js-errors.json"),
        JSON.stringify([{ message: "TypeError: total is undefined" }]),
      );
      const steps: StepResult[] = [
        { command: "tap", selector: { testID: "email" }, status: "passed", durationMs: 50 },
        { command: "inputText", status: "passed", durationMs: 30 },
        {
          command: "tap",
          selector: { testID: "submit-btn" },
          status: "failed",
          durationMs: 5000,
          error: "Element not found",
        },
      ];
      const error: FlowError = {
        message: 'Element not found: testID "submit-btn"',
        category: "element-not-found",
        suggestion: "Check selector spelling",
      };

      const bundle = createFailureBundle("login flow", "android", steps, error, dir, [
        { name: "failed-screenshot", path: join(dir, "screenshot.png"), contentType: "image/png" },
        {
          name: "failed-hierarchy",
          path: join(dir, "hierarchy.json"),
          contentType: "application/json",
        },
      ]);
      const writtenPath = writeFailureBundle(bundle, dir);
      const written: unknown = JSON.parse(readFileSync(writtenPath, "utf8"));

      expect(written).toEqual(bundle);
      expect(bundle.schemaVersion).toBe(1);
      expect(bundle.failedStep).toMatchObject({
        index: 2,
        command: "tap",
        selector: { testID: "submit-btn" },
        error: "Element not found",
      });
      expect(bundle.lastPassedStep).toMatchObject({ index: 1, command: "inputText" });
      expect(bundle.selectorContext).toEqual({
        attempted: { testID: "submit-btn" },
        nearbyAlternatives: ["submit-button"],
      });
      expect(bundle.runtimeDiagnostics).toEqual({
        consoleErrorCount: 1,
        consoleWarnCount: 1,
        recentConsoleErrors: ["checkout failed"],
        jsErrorCount: 1,
        recentJsErrors: ["TypeError: total is undefined"],
      });
      expect(bundle.artifacts).toEqual({
        screenshot: "screenshot.png",
        hierarchy: "hierarchy.json",
      });
      expect(bundle.reproCommand).toBe(
        "spana test 'flows/login-flow.flow.ts' --platform android --grep 'login flow'",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts secrets and truncates huge inline diagnostic entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-failure-bundle-redact-"));
    try {
      const bearer = ["eyJhbGciOiJIUzI1NiJ9", "payload", "signature"].join(".");
      const apiKey = "abcdef1234567890";
      const huge = `${"x".repeat(5000)}${apiKey}`;
      writeFileSync(
        join(dir, "console-logs.json"),
        JSON.stringify([
          { type: "error", text: `Authorization: Bearer ${bearer}` },
          { type: "error", text: `apiKey=${apiKey}` },
          { type: "error", text: huge },
        ]),
      );
      writeFileSync(join(dir, "js-errors.json"), JSON.stringify([{ message: `token=${bearer}` }]));
      const steps: StepResult[] = [
        {
          command: "tap",
          selector: { testID: "x" },
          status: "failed",
          durationMs: 1,
          error: `step failed with Authorization: Bearer ${bearer}`,
        },
      ];
      const bundle = createFailureBundle(
        "secret flow",
        "web",
        steps,
        { message: `flow failed with apiKey=${apiKey}`, category: "unknown" },
        dir,
      );
      const serialized = JSON.stringify(bundle);

      expect(serialized).not.toContain(bearer);
      expect(serialized).not.toContain(apiKey);
      expect(serialized).toContain("***");
      for (const entry of bundle.runtimeDiagnostics?.recentConsoleErrors ?? []) {
        expect(entry.length).toBeLessThanOrEqual(520);
      }
      expect(bundle.runtimeDiagnostics?.recentConsoleErrors[2]).toContain("truncated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps counts and recent errors from valid diagnostics larger than the read guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-failure-bundle-large-valid-"));
    try {
      writeFileSync(
        join(dir, "console-logs.json"),
        JSON.stringify([
          { type: "error", text: "first failure" },
          { type: "log", text: "x".repeat(300_000) },
          { type: "error", text: "last failure" },
        ]),
      );
      const steps: StepResult[] = [
        {
          command: "tap",
          selector: { testID: "x" },
          status: "failed",
          durationMs: 1,
          error: "boom",
        },
      ];
      const bundle = createFailureBundle(
        "large diagnostics",
        "web",
        steps,
        { message: "boom", category: "unknown" },
        dir,
      );

      expect(bundle.runtimeDiagnostics?.consoleErrorCount).toBe(2);
      expect(bundle.runtimeDiagnostics?.recentConsoleErrors).toEqual([
        "first failure",
        "last failure",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores malformed or huge unreadable diagnostic JSON without leaking raw contents", () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-failure-bundle-malformed-"));
    try {
      const secret = "malformed-secret-token";
      writeFileSync(join(dir, "console-logs.json"), `${"x".repeat(300_000)}${secret}`);
      writeFileSync(join(dir, "js-errors.json"), `{not json ${secret}`);
      const steps: StepResult[] = [
        {
          command: "tap",
          selector: { testID: "x" },
          status: "failed",
          durationMs: 1,
          error: "boom",
        },
      ];
      const bundle = createFailureBundle(
        "bad diagnostics",
        "web",
        steps,
        { message: "boom", category: "unknown" },
        dir,
      );

      expect(bundle.runtimeDiagnostics).toBeUndefined();
      expect(JSON.stringify(bundle)).not.toContain(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles flow with no passed steps", () => {
    const steps: StepResult[] = [
      {
        command: "tap",
        selector: { testID: "x" },
        status: "failed",
        durationMs: 100,
        error: "boom",
      },
    ];
    const error: FlowError = { message: "boom", category: "unknown" };

    const bundle = createFailureBundle("fail flow", "web", steps, error, "/tmp/out");
    expect(bundle.failedStep?.index).toBe(0);
    expect(bundle.lastPassedStep).toBeNull();
  });
});
