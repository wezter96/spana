import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectWatchRoots,
  diffWatchSnapshots,
  pollWatchSnapshots,
  snapshotWatchRoots,
} from "./watch-mode.js";

const tempRoot = mkdtempSync(join(tmpdir(), "spana-watch-mode-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function fixture(name: string): string {
  const dir = join(tempRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(path: string, content = "x"): void {
  writeFileSync(path, content, "utf8");
}

describe("watch mode filesystem snapshots", () => {
  test("watch roots are absolute and deduplicated", () => {
    const flowDir = fixture("roots");
    expect(collectWatchRoots(flowDir, join(flowDir, "spana.config.ts"))).toEqual([flowDir]);
    expect(collectWatchRoots(flowDir, join(tempRoot, "spana.config.ts"))).toEqual([
      flowDir,
      tempRoot,
    ]);
    expect(collectWatchRoots(flowDir)).toEqual([flowDir]);
  });

  test("snapshots include nested watchable files and exclude ignored directories and extensions", async () => {
    const root = fixture("snapshot");
    mkdirSync(join(root, "nested"), { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    write(join(root, "app.flow.ts"));
    write(join(root, "nested", "steps.feature"));
    write(join(root, "nested", "notes.txt"));
    write(join(root, "node_modules", "dependency.ts"));

    const snapshot = await snapshotWatchRoots([root]);
    expect(snapshot.map((entry) => entry.path).toSorted()).toEqual([
      join(root, "app.flow.ts"),
      join(root, "nested", "steps.feature"),
    ]);
    for (const entry of snapshot) {
      expect(entry.size).toBe(1);
      expect(Number.isFinite(entry.mtime)).toBe(true);
    }
  });

  test("every watched extension is included", async () => {
    const root = fixture("extensions");
    for (const extension of [".ts", ".tsx", ".js", ".jsx", ".json", ".feature"]) {
      write(join(root, `case${extension}`));
    }
    const snapshot = await snapshotWatchRoots([root]);
    expect(snapshot.map((entry) => entry.path).toSorted()).toEqual(
      [".js", ".json", ".jsx", ".ts", ".tsx", ".feature"]
        .map((extension) => join(root, `case${extension}`))
        .toSorted(),
    );
  });

  test("every ignored directory is excluded", async () => {
    const root = fixture("ignored");
    const ignored = [".git", "node_modules", "spana-output", "dist", "coverage"];
    for (const directory of ignored) {
      mkdirSync(join(root, directory), { recursive: true });
      write(join(root, directory, "ignored.ts"));
    }
    write(join(root, "visible.ts"));
    const snapshot = await snapshotWatchRoots([root]);
    expect(snapshot.map((entry) => entry.path)).toEqual([join(root, "visible.ts")]);
  });

  test("missing roots snapshot as empty instead of throwing", async () => {
    expect(await snapshotWatchRoots([join(tempRoot, "missing")])).toEqual([]);
  });

  test("diff reports created, modified, and deleted files exactly", () => {
    const before = [
      { path: "/flows/same.ts", mtime: 1, size: 1 },
      { path: "/flows/changed.ts", mtime: 1, size: 1 },
      { path: "/flows/deleted.ts", mtime: 1, size: 1 },
    ];
    const after = [
      { path: "/flows/same.ts", mtime: 1, size: 1 },
      { path: "/flows/changed.ts", mtime: 2, size: 1 },
      { path: "/flows/created.ts", mtime: 2, size: 1 },
    ];
    expect(diffWatchSnapshots(before, after)).toEqual([
      "/flows/changed.ts",
      "/flows/created.ts",
      "/flows/deleted.ts",
    ]);
  });

  test("one polling pass reports the next snapshot and changed paths", async () => {
    const root = fixture("poll");
    const target = join(root, "flow.ts");
    write(target);
    const before = await snapshotWatchRoots([root]);
    write(target, "longer");
    const poll = await pollWatchSnapshots([root], before);
    expect(poll.changed).toEqual([target]);
    expect(poll.next).toHaveLength(1);
    expect(poll.next[0]?.size).toBe(6);
  });

  test("filesystem diff observes a deleted nested flow", async () => {
    const root = fixture("delete");
    mkdirSync(join(root, "nested"), { recursive: true });
    const target = join(root, "nested", "gone.flow.ts");
    write(target);
    const before = await snapshotWatchRoots([root]);
    rmSync(target);
    const after = await snapshotWatchRoots([root]);
    expect(diffWatchSnapshots(before, after)).toEqual([target]);
  });
});
