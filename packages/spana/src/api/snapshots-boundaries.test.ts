import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDataSnapshot, matchDataSnapshot } from "./snapshots.js";

function withSnapshotsDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "spana-snap-boundary-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("snapshot name sanitization boundaries", () => {
  test("empty and whitespace-only names fall back to snapshot", () => {
    withSnapshotsDir((dir) => {
      for (const name of ["", "   ", "\t\n"]) {
        const result = matchDataSnapshot("v", name, { snapshotsDir: dir });
        expect(result.snapshotPath.endsWith(join("snapshot.txt"))).toBe(true);
      }
    });
  });

  test("names made only of special characters fall back to snapshot", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "!!!$$$%%%", { snapshotsDir: dir });
      expect(result.snapshotPath.endsWith(join("snapshot.txt"))).toBe(true);
    });
  });

  test("collapses runs of dashes and strips leading and trailing dashes", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "--a   b--", { snapshotsDir: dir });
      expect(result.snapshotPath.endsWith(join("a-b.txt"))).toBe(true);
    });
  });

  test("keeps dots, underscores and digits", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "v1.2_final", { snapshotsDir: dir });
      expect(result.snapshotPath.endsWith(join("v1.2_final"))).toBe(true);
    });
  });
});

describe("snapshot extension boundaries", () => {
  test("names containing a dot get no automatic extension", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "custom.ext", { snapshotsDir: dir });
      expect(result.snapshotPath.endsWith(join("custom.ext"))).toBe(true);
    });
  });

  test("explicit extension overrides even dotted names", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "custom.ext", {
        snapshotsDir: dir,
        extension: ".snap",
      });
      expect(result.snapshotPath.endsWith(join("custom.ext.snap"))).toBe(true);
    });
  });
});

describe("snapshot serialization boundaries", () => {
  test("json values are written with two-space indent and trailing newline", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot({ b: [1, 2], a: "x" }, "obj", { snapshotsDir: dir });
      const written = readFileSync(result.snapshotPath, "utf8");
      expect(written).toBe(`${JSON.stringify({ b: [1, 2], a: "x" }, null, 2)}\n`);
      expect(written.endsWith("}\n")).toBe(true);
    });
  });

  test("crlf in string actuals is normalized before writing", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("a\r\nb\r\nc", "lines", { snapshotsDir: dir });
      expect(readFileSync(result.snapshotPath, "utf8")).toBe("a\nb\nc");
      expect(result.actual).toBe("a\nb\nc");
    });
  });

  test("crlf baselines match lf actuals", () => {
    withSnapshotsDir((dir) => {
      const first = matchDataSnapshot("a\nb", "lines", { snapshotsDir: dir });
      writeFileSync(first.snapshotPath, "a\r\nb", "utf8");
      const second = matchDataSnapshot("a\nb", "lines", { snapshotsDir: dir });
      expect(second.matched).toBe(true);
      expect(second.created).toBe(false);
      expect(second.updated).toBe(false);
      expect(second.expected).toBe("a\nb");
    });
  });

  test("lone carriage returns are preserved exactly", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("a\rb", "lone", { snapshotsDir: dir });
      expect(readFileSync(result.snapshotPath, "utf8")).toBe("a\rb");
    });
  });
});

describe("snapshot diff boundaries", () => {
  function mismatch(expected: string, actual: string) {
    return withSnapshotsDir((dir) => {
      const first = matchDataSnapshot(expected, "diff-case", { snapshotsDir: dir });
      expect(first.created).toBe(true);
      const result = matchDataSnapshot(actual, "diff-case", { snapshotsDir: dir });
      expect(result.created).toBe(false);
      expect(result.updated).toBe(false);
      return result;
    });
  }

  test("removed lines are prefixed with minus and added lines with plus", () => {
    const result = mismatch("keep\ngone\nend", "keep\nnew\nend");
    expect(result.matched).toBe(false);
    expect(result.diff).toBe("  keep\n- gone\n+ new\n  end");
    expect(result.diff).not.toContain("undefined");
  });

  test("diffs never leak undefined for one-sided line counts", () => {
    const result = mismatch("a\nb", "a\nb\nc\nd");
    expect(result.diff).not.toContain("undefined");
    expect(result.diff).toBe("  a\n  b\n+ c\n+ d");
  });

  test("context lines stop accumulating after forty entries", () => {
    const shared = Array.from({ length: 45 }, (_, i) => `same${i}`);
    const result = mismatch([...shared, "old"].join("\n"), [...shared, "new"].join("\n"));
    const lines = (result.diff ?? "").split("\n");
    const context = lines.filter((line) => line.startsWith("  "));
    expect(context).toHaveLength(40);
    expect(lines).toContain("- old");
    expect(lines).toContain("+ new");
  });

  test("missing trailing lines produce only minus entries", () => {
    const result = mismatch("a\nb\nc", "a");
    expect(result.diff).toContain("- b");
    expect(result.diff).toContain("- c");
    expect(result.diff).not.toContain("+ b");
  });

  test("extra trailing lines produce only plus entries", () => {
    const result = mismatch("a", "a\nb\nc");
    expect(result.diff).toContain("+ b");
    expect(result.diff).toContain("+ c");
    expect(result.diff).not.toContain("- b");
  });

  test("long diffs are truncated with an explicit marker", () => {
    const expected = Array.from({ length: 80 }, (_, i) => `e${i}`).join("\n");
    const actual = Array.from({ length: 80 }, (_, i) => `a${i}`).join("\n");
    const result = mismatch(expected, actual);
    expect(result.diff).toContain("... (diff truncated)");
    const lines = (result.diff ?? "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(61);
  });

  test("matching entries still include the expected content", () => {
    const result = mismatch("same", "same");
    expect(result.matched).toBe(true);
    expect(result.diff).toBeUndefined();
    expect(result.expected).toBe("same");
  });
});

describe("snapshot update and assertion boundaries", () => {
  test("update mode overwrites the baseline and reports updated", () => {
    withSnapshotsDir((dir) => {
      matchDataSnapshot("one", "upd", { snapshotsDir: dir });
      const updated = matchDataSnapshot("two", "upd", {
        snapshotsDir: dir,
        updateBaselines: true,
      });
      expect(updated.matched).toBe(true);
      expect(updated.updated).toBe(true);
      expect(updated.created).toBe(false);
      expect(updated.expected).toBe("one");
      expect(readFileSync(updated.snapshotPath, "utf8")).toBe("two");
    });
  });

  test("non-update mismatch leaves the baseline untouched", () => {
    withSnapshotsDir((dir) => {
      const first = matchDataSnapshot("one", "stable", { snapshotsDir: dir });
      matchDataSnapshot("two", "stable", { snapshotsDir: dir });
      expect(readFileSync(first.snapshotPath, "utf8")).toBe("one");
    });
  });

  test("assertDataSnapshot throws with the diff in the message", () => {
    withSnapshotsDir((dir) => {
      matchDataSnapshot("alpha", "thrower", { snapshotsDir: dir });
      let message = "";
      try {
        assertDataSnapshot("beta", "thrower", { snapshotsDir: dir });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('Snapshot "thrower" mismatch');
      expect(message).toContain("- alpha");
      expect(message).toContain("+ beta");
      expect(message).toContain("--update-baselines");
    });
  });
});

describe("snapshot path traversal boundaries", () => {
  test("dot-only traversal names throw rather than escape", () => {
    withSnapshotsDir((dir) => {
      let message = "";
      try {
        matchDataSnapshot("v", "..", { snapshotsDir: dir, extension: "" });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("escapes outside the snapshots directory");
    });
  });

  test("slashed names are sanitized into safe filenames instead of nesting", () => {
    withSnapshotsDir((dir) => {
      const result = matchDataSnapshot("v", "a/b/c", { snapshotsDir: dir });
      expect(result.snapshotPath).toBe(join(dir, "a-b-c.txt"));
    });
  });
});
