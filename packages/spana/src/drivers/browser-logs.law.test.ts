import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { createBrowserLogs } from "./browser-logs.js";

describe("browser log retention laws", () => {
  test("noisy watches contain exactly the non-evicted suffix after their checkpoint", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 520 }),
        fc.integer({ min: 0, max: 520 }),
        (beforeCheckpoint, afterCheckpoint) => {
          const logs = createBrowserLogs();
          for (let i = 0; i < beforeCheckpoint; i++) logs.log({ type: "debug", text: String(i) });
          const watch = logs.driver.watch();
          for (let i = 0; i < afterCheckpoint; i++) {
            logs.log({ type: "debug", text: String(beforeCheckpoint + i) });
          }
          const total = beforeCheckpoint + afterCheckpoint;
          const firstRetainedIndex = Math.max(beforeCheckpoint, total - 500);
          expect(watch.getConsoleLogs().map((log) => log.text)).toEqual(
            Array.from({ length: total - firstRetainedIndex }, (_, i) =>
              String(firstRetainedIndex + i),
            ),
          );
        },
      ),
    );
  });
});
