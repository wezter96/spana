import { describe, expect, test } from "bun:test";
import type { PromiseApp } from "../api/app.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runFuzzSession } from "./runner.js";

function appReturningSnapshot(snapshot: unknown): PromiseApp {
  return uncheckedCast<PromiseApp>({
    evaluate: async () => snapshot,
    getConsoleLogs: async () => [],
    getJSErrors: async () => [],
    scroll: async () => {},
  });
}

function snapshotWith(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    url: "https://example.test/",
    title: "example",
    brokenImages: 0,
    domTextLength: 10,
    failedResponses: [],
    controls: [],
    custom: {},
    ...fields,
  };
}

describe("runFuzzSession", () => {
  test("ignores malformed response statuses instead of fabricating server violations", async () => {
    const result = await runFuzzSession({
      app: appReturningSnapshot(
        snapshotWith({
          failedResponses: [{ url: "https://example.test/api", status: Number.NaN }],
        }),
      ),
      platform: "web",
      startUrl: "https://example.test/",
      seed: 1,
      maxSteps: 0,
    });

    expect(result.violations).toEqual([]);
    expect(result.endReason).toBe("max-steps");
  });

  test("clamps corrupt image and DOM counters before evaluating invariants", async () => {
    const result = await runFuzzSession({
      app: appReturningSnapshot(
        snapshotWith({ brokenImages: Number.NaN, domTextLength: -Infinity }),
      ),
      platform: "web",
      startUrl: "https://example.test/",
      seed: 1,
      maxSteps: 0,
    });

    expect(result.violations).toEqual([]);
    expect(result.uniqueStates).toBe(1);
  });
});
