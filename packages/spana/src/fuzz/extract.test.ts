import { describe, expect, test } from "bun:test";
import { createExtractorContext, extract } from "./extract.js";

const state = (step: number) => ({
  step,
  elapsedMs: step,
  url: "http://x.test/",
  title: "x",
  platform: "web",
  consoleErrors: [],
  pageErrors: [],
  failedResponses: [],
  brokenImages: 0,
  domTextLength: 0,
  interactiveCount: 0,
  custom: {},
});

describe("fuzz extractors", () => {
  test("reject invalid history limits instead of corrupting bounded history", () => {
    for (const limit of [Number.NaN, Infinity, 0, -1, 1.5]) {
      expect(() => extract("step", (s: { step: number }) => s.step, limit)).toThrow(
        "positive integer",
      );
    }
  });

  test("nested runWith scopes restore the outer extractor binding", () => {
    const cell = extract("step", (s: { step: number }) => s.step);
    const ctx = createExtractorContext([cell]);
    ctx.update(state(1));
    ctx.runWith(() => {
      ctx.runWith(() => {
        expect(cell.current).toBe(1);
      });
      expect(cell.current).toBe(1);
    });
  });
});
