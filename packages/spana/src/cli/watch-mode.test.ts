import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { globalRegistry } from "../gherkin/registry.js";
import { discoverAndFilterFlows } from "./test-command-discovery.js";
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

  test("clearing registry and reloading step files drops deleted Gherkin hooks and keeps active steps", async () => {
    const root = fixture("gherkin-reload");
    const stepsDir = join(root, "steps");
    mkdirSync(stepsDir, { recursive: true });
    const gherkinMod = fileURLToPath(new URL("../gherkin/index.ts", import.meta.url));

    write(
      join(root, "smoke.feature"),
      ["Feature: Watch reload", "  Scenario: runs active step", "    Given an active step"].join(
        "\n",
      ),
    );
    const logPath = join(root, "events.log");
    const hookFile = join(stepsDir, "hook.steps.ts");
    const mainStepsFile = join(stepsDir, "main.steps.ts");
    write(
      hookFile,
      `import { appendFileSync } from "node:fs";
import { Before } from ${JSON.stringify(gherkinMod)};
Before(async () => { appendFileSync(${JSON.stringify(logPath)}, "before-hook\\n"); });
`,
    );
    write(
      mainStepsFile,
      `import { appendFileSync } from "node:fs";
import { Given } from ${JSON.stringify(gherkinMod)};
Given("an active step", async () => { appendFileSync(${JSON.stringify(logPath)}, "active-step\\n"); });
`,
    );

    const runDiscoveryAndFlow = async (reloadKey?: string) => {
      globalRegistry.clear();
      const found = await discoverAndFilterFlows({
        flowDir: root,
        platforms: ["web"],
        outputDir: join(root, "out"),
        ...(reloadKey !== undefined ? { stepReloadKey: reloadKey } : {}),
      });
      if (!found.ok) throw new Error("expected discovery to succeed");
      const flow = found.selectedFlows[0];
      if (!flow) throw new Error("expected one compiled feature scenario");
      await flow.fn(uncheckedCast({ platform: "web" }));
    };

    try {
      await runDiscoveryAndFlow();
      expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual([
        "before-hook",
        "active-step",
      ]);

      write(logPath, "");
      rmSync(hookFile);

      await runDiscoveryAndFlow("watch-1");
      expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual(["active-step"]);
    } finally {
      globalRegistry.clear();
    }
  });
});
