import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { matchDataSnapshot } from "./snapshots.js";

function withSnapshotsDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "spana-snap-law-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("snapshot laws", () => {
  test("create-then-match roundtrip holds for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (value) => {
        withSnapshotsDir((dir) => {
          const first = matchDataSnapshot(value, "law-roundtrip", { snapshotsDir: dir });
          expect(first.created).toBe(true);
          expect(first.matched).toBe(true);
          const second = matchDataSnapshot(value, "law-roundtrip", { snapshotsDir: dir });
          expect(second.matched).toBe(true);
          expect(second.created).toBe(false);
        });
      }),
      { numRuns: 40 },
    );
  });

  test("create-then-match roundtrip holds for arbitrary json values", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          { depthSize: "small" },
          fc.integer(),
          fc.boolean(),
          fc.constant(null),
          fc.string({ maxLength: 30 }),
          fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 5 }),
          fc.dictionary(fc.string({ maxLength: 8 }), fc.integer(), { maxKeys: 4 }),
        ),
        (value) => {
          withSnapshotsDir((dir) => {
            const first = matchDataSnapshot(value, "law-json", { snapshotsDir: dir });
            expect(first.created).toBe(true);
            const second = matchDataSnapshot(value, "law-json", { snapshotsDir: dir });
            expect(second.matched).toBe(true);
          });
        },
      ),
      { numRuns: 40 },
    );
  });

  test("line-ending style never affects matching for the same logical content", () => {
    const linesArb = fc.array(fc.string({ maxLength: 12 }), { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(linesArb, fc.boolean(), (lines, crlf) => {
        const separator = crlf ? "\r\n" : "\n";
        const value = lines.join(separator);
        withSnapshotsDir((dir) => {
          const first = matchDataSnapshot(value, "law-endings", { snapshotsDir: dir });
          expect(first.created).toBe(true);
          const flipped = lines.join(crlf ? "\n" : "\r\n");
          const second = matchDataSnapshot(flipped, "law-endings", { snapshotsDir: dir });
          expect(second.matched).toBe(true);
        });
      }),
      { numRuns: 40 },
    );
  });

  test("written snapshot bytes never contain carriage-return newline pairs for string values", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (value) => {
        withSnapshotsDir((dir) => {
          const result = matchDataSnapshot(value, "law-bytes", { snapshotsDir: dir });
          expect(readFileSync(result.snapshotPath, "utf8").includes("\r\n")).toBe(false);
        });
      }),
      { numRuns: 30 },
    );
  });

  test("sanitized names always produce a file inside the snapshots directory", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (name) => {
        withSnapshotsDir((dir) => {
          let outcome: string;
          try {
            outcome = matchDataSnapshot("v", name, { snapshotsDir: dir }).snapshotPath;
          } catch {
            outcome = "escaped";
          }
          expect(outcome === "escaped" || outcome.startsWith(dir)).toBe(true);
        });
      }),
      { numRuns: 60 },
    );
  });
});
