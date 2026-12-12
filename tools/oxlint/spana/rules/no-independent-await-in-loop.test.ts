import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import spanaPlugin from "../index.ts";

interface OxlintDiagnostic {
  readonly message: string;
  readonly code: string;
  readonly filename: string;
  readonly labels?: readonly {
    readonly span?: { readonly line?: number; readonly column?: number };
  }[];
}

interface FixtureCase {
  readonly relPath: string;
  readonly code: string;
}

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const OXLINT_BIN = join(REPO_ROOT, "node_modules/.bin/oxlint");
const PLUGIN_PATH = join(REPO_ROOT, "tools/oxlint/spana/index.ts");

const FIXTURES: Record<string, FixtureCase> = {
  // --- True positives ---
  bareFsReadFileForOf: {
    relPath: "src/tp-bare-fs-for-of.ts",
    code: `
import { readFile, writeFile, stat, unlink, rm, mkdir, readdir, copyFile, rename, access, chmod, realpath, utimes, appendFile, lstat } from "node:fs/promises";
export async function run(paths: string[]) {
  for (const p of paths) {
    await readFile(p, "utf8");
    await writeFile(p, "x");
    await appendFile(p, "y");
    await stat(p);
    await lstat(p);
    await unlink(p);
    await rm(p);
    await mkdir(p);
    await readdir(p);
    await copyFile(p, p + ".bak");
    await rename(p, p + ".old");
    await access(p);
    await chmod(p, 0o644);
    await realpath(p);
    await utimes(p, 0, 0);
  }
}
`,
  },
  memberFsCalls: {
    relPath: "src/tp-member-fs.ts",
    code: `
import * as customFs from "node:fs/promises";
import * as nodeFs from "node:fs";
export async function run(paths: string[], fs: any, fsp: any, fsPromises: any) {
  for (let i = 0; i < paths.length; i++) {
    await fs.readFile(paths[i], "utf8");
    await fsp.stat(paths[i]);
    await fsPromises.unlink(paths[i]);
    await customFs.readdir(paths[i]);
    await nodeFs.promises.writeFile(paths[i], "ok");
  }
}
`,
  },
  aliasedDynamicFsImport: {
    relPath: "src/tp-dynamic-fs.ts",
    code: `
export async function mergeShards(shardDirs: string[]) {
  const { readdir: readdirFs, rm: rmFs } = await import("node:fs/promises");
  for (const dir of shardDirs) {
    try {
      const entries = await readdirFs(dir);
      void entries;
    } finally {
      await rmFs(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
`,
  },
  bunFsApis: {
    relPath: "src/tp-bun-fs.ts",
    code: `
export async function run(paths: string[]) {
  for (const p of paths) {
    await Bun.write(p, "data");
    await Bun.file(p).text();
    await Bun.file(p).json();
    await Bun.file(p).bytes();
    await Bun.file(p).arrayBuffer();
    await Bun.file(p).exists();
    const handle = Bun.file(p);
    await handle.text();
  }
}
`,
  },
  independentFetch: {
    relPath: "src/tp-fetch.ts",
    code: `
export async function fetchAll(urls: string[]) {
  const out: unknown[] = [];
  for (const url of urls) {
    const res = await fetch(url);
    out.push(res.status);
  }
  for (let i = 0; i < urls.length; i++) {
    out.push(await globalThis.fetch(urls[i]!).then((r) => r.text()));
  }
  return out;
}
`,
  },
  tryWithoutContinueOrSleep: {
    relPath: "src/tp-try-plain.ts",
    code: `
import { readFile } from "node:fs/promises";
export async function readAll(files: string[]) {
  const results: string[] = [];
  for (const file of files) {
    try {
      results.push(await readFile(file, "utf8"));
    } catch {
      // ignore malformed file
    }
  }
  return results;
}
`,
  },
  lifecycleCleanupFanout: {
    relPath: "src/tp-cleanup.ts",
    code: `
interface Handle {
  close(): Promise<void>;
  dispose(): Promise<void>;
  destroy(): Promise<void>;
  shutdown(): Promise<void>;
  disconnect(): Promise<void>;
  terminate(): Promise<void>;
  nested: { close(): Promise<void> };
}
export async function cleanup(handles: Handle[], map: Map<string, Handle>) {
  for (const server of handles) {
    await server.close();
    await server.dispose();
    await server.destroy();
    await server.shutdown();
    await server.disconnect();
    await server.terminate();
    await server?.close().catch(() => {});
    await server.nested.close();
  }
  for (const [, client] of map) {
    await client.disconnect();
  }
  for (let i = 0; i < handles.length; i++) {
    await handles[i]!.close();
    const item = handles[i]!;
    await item.shutdown();
  }
}
`,
  },
  filterContinueAndSwitchBreak: {
    relPath: "src/tp-filter-continue-switch-break.ts",
    code: `
import { readFile, stat } from "node:fs/promises";
export async function scan(entries: Array<{ name: string; kind: string }>) {
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    let label = "";
    switch (entry.kind) {
      case "a":
        label = "A";
        break;
      default:
        label = "B";
        break;
    }
    const info = await stat(entry.name);
    const body = await readFile(entry.name + label, "utf8");
    void info;
    void body;
  }
}
`,
  },
  itemPropertyMutation: {
    relPath: "src/tp-item-prop-mutation.ts",
    code: `
import { readFile } from "node:fs/promises";
export async function hydrate(items: Array<{ path: string; text?: string }>) {
  for (const item of items) {
    item.text = await readFile(item.path, "utf8");
  }
}
`,
  },
  nestedLoopReportsOncePerInner: {
    relPath: "src/tp-nested-loop.ts",
    code: `
import { readFile } from "node:fs/promises";
export async function nested(groups: string[][]) {
  for (const group of groups) {
    for (const file of group) {
      await readFile(file, "utf8");
    }
  }
}
`,
  },

  // --- True negatives: skipped filenames ---
  skipTestFile: {
    relPath: "src/ignored.test.ts",
    code: `import { readFile } from "node:fs/promises"; export async function f(xs: string[]) { for (const x of xs) await readFile(x); }`,
  },
  skipSpecFile: {
    relPath: "src/ignored.spec.ts",
    code: `import { readFile } from "node:fs/promises"; export async function f(xs: string[]) { for (const x of xs) await readFile(x); }`,
  },
  skipFlowFile: {
    relPath: "src/login.flow.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipGenFile: {
    relPath: "src/routeTree.gen.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipBenchmarksDir: {
    relPath: "benchmarks/run.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipMicroPrefix: {
    relPath: "scripts/micro-perf.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipBenchmarkPrefix: {
    relPath: "scripts/benchmark-mcp-agent.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipExamplesDir: {
    relPath: "docs/examples/demo.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },
  skipToolsOxlintDir: {
    relPath: "tools/oxlint/custom/check.ts",
    code: `export async function f(xs: string[]) { for (const x of xs) await fetch(x); }`,
  },

  // --- True negatives: loop shapes & semantics ---
  whileAndDoWhileAndForAwait: {
    relPath: "src/tn-while-for-await.ts",
    code: `
import { readFile, writeFile } from "node:fs/promises";
export async function run(queue: string[], stream: AsyncIterable<string>) {
  while (queue.length > 0) {
    await fetch(queue.shift()!);
  }
  let n = 0;
  do {
    await readFile("a.txt");
    n++;
  } while (n < 2);
  for await (const chunk of stream) {
    await writeFile("out.txt", chunk);
  }
}
`,
  },
  earlyExitBreakAndReturn: {
    relPath: "src/tn-early-exit.ts",
    code: `
export async function probe(urls: string[]) {
  for (const url of urls) {
    const res = await fetch(url);
    if (res.ok) return res;
  }
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(urls[0]!);
    if (res.status !== 302) break;
  }
  outer: for (const url of urls) {
    const res = await fetch(url);
    switch (res.status) {
      case 200:
        break outer;
      default:
        break;
    }
  }
  return null;
}
`,
  },
  retryTryContinueAndBackoff: {
    relPath: "src/tn-retry-try.ts",
    code: `
declare function sleep(ms: number): Promise<void>;
declare function delay(ms: number): Promise<void>;
export async function retryLoops(url: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fetch(url);
    } catch {
      continue;
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fetch(url);
    } catch {
      await sleep(100);
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fetch(url);
    } catch {
      setTimeout(() => {}, 100);
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fetch(url);
    } catch {
      await delay(50);
    }
  }
}
`,
  },
  pollAndWaitHelpers: {
    relPath: "src/tn-wait-poll.ts",
    code: `
declare function sleep(ms: number): Promise<void>;
declare function wait(ms: number): Promise<void>;
declare function waitForReady(): Promise<void>;
declare function pollStatus(): Promise<void>;
export async function polling(urls: string[], driver: { waitForSelector(s: string): Promise<void> }) {
  for (const url of urls) {
    await fetch(url);
    await sleep(50);
  }
  for (const url of urls) {
    await fetch(url);
    await wait(50);
  }
  for (const url of urls) {
    await fetch(url);
    await waitForReady();
  }
  for (const url of urls) {
    await fetch(url);
    await pollStatus();
  }
  for (const url of urls) {
    await fetch(url);
    await driver.waitForSelector("#ready");
  }
  for (const url of urls) {
    await fetch(url);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
`,
  },
  sequentialUiAndDriverAutomation: {
    relPath: "src/tn-sequential-ui.ts",
    code: `
interface Driver {
  tap(selector: string): Promise<void>;
  fill(selector: string, text: string): Promise<void>;
  sendCommand(method: string, params: Record<string, unknown>): Promise<void>;
}
export async function runFlow(driver: Driver, steps: Array<{ sel: string; val: string }>) {
  for (const step of steps) {
    await driver.tap(step.sel);
    await driver.fill(step.sel, step.val);
    await driver.sendCommand("Input.dispatchKeyEvent", { text: step.val });
  }
}
`,
  },
  loopCarriedAccumulators: {
    relPath: "src/tn-accumulator.ts",
    code: `
import { mkdir, readFile } from "node:fs/promises";
export async function chained(items: string[], baseDir: string, startUrl: string) {
  let prev = "seed";
  for (const item of items) {
    prev = await readFile(prev + item, "utf8");
  }
  let cursor = startUrl;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(cursor);
    cursor = res.headers.get("x-next") ?? "";
  }
  let dir = baseDir;
  for (const segment of items) {
    dir = dir + "/" + segment;
    await mkdir(dir);
  }
  let token = "a";
  for (const id of items) {
    const f = Bun.file(token + id);
    token = await f.text();
  }
  return prev + cursor + dir + token;
}
`,
  },
  cleanupNotOnLoopVar: {
    relPath: "src/tn-cleanup-non-loop-var.ts",
    code: `
interface Server {
  close(): Promise<void>;
  disconnect(): Promise<void>;
}
export async function run(items: string[], shared: Server) {
  for (const item of items) {
    void item;
    await shared.close();
  }
  for (let i = 0; i < items.length; i++) {
    await shared.disconnect();
  }
}
`,
  },
  nestedFunctionsAndClassesAndWhile: {
    relPath: "src/tn-nested-scopes.ts",
    code: `
import { readFile } from "node:fs/promises";
export async function run(items: string[]) {
  const tasks: Array<() => Promise<unknown>> = [];
  for (const item of items) {
    tasks.push(async () => await readFile(item, "utf8"));
    const fn = async function () {
      return await fetch(item);
    };
    class Loader {
      async load() {
        return await readFile(item, "utf8");
      }
    }
    let more = true;
    while (more) {
      await fetch(item);
      more = false;
    }
    void fn;
    void Loader;
  }
  return tasks;
}
`,
  },
};

let tempRoot = "";
let diagnosticsByRelPath = new Map<string, OxlintDiagnostic[]>();

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "spana-oxlint-test-"));
  for (const fixture of Object.values(FIXTURES)) {
    const fullPath = join(tempRoot, fixture.relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, fixture.code, "utf8");
  }
  const configPath = join(tempRoot, ".oxlintrc.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        jsPlugins: [{ name: "spana", specifier: PLUGIN_PATH }],
        categories: {
          correctness: "off",
          suspicious: "off",
          pedantic: "off",
          perf: "off",
          style: "off",
          restriction: "off",
          nursery: "off",
        },
        rules: {
          "spana/no-independent-await-in-loop": "error",
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const result = spawnSync(OXLINT_BIN, ["-c", configPath, "--format", "json", tempRoot], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  const rawParsed: unknown = JSON.parse(result.stdout);
  const rawDiagField: unknown =
    typeof rawParsed === "object" && rawParsed !== null
      ? Reflect.get(rawParsed, "diagnostics")
      : undefined;
  const rawDiagnostics: readonly unknown[] = Array.isArray(rawDiagField) ? rawDiagField : [];
  diagnosticsByRelPath = new Map();
  for (const item of rawDiagnostics) {
    if (typeof item !== "object" || item === null) continue;
    const code = Reflect.get(item, "code");
    const message = Reflect.get(item, "message");
    const filename = Reflect.get(item, "filename");
    if (typeof code !== "string" || typeof message !== "string" || typeof filename !== "string") {
      continue;
    }
    const rawLabels = Reflect.get(item, "labels");
    const labels: Array<{ readonly span?: { readonly line?: number; readonly column?: number } }> =
      [];
    if (Array.isArray(rawLabels)) {
      for (const lbl of rawLabels) {
        if (typeof lbl !== "object" || lbl === null) continue;
        const span = Reflect.get(lbl, "span");
        if (typeof span === "object" && span !== null) {
          const line = Reflect.get(span, "line");
          const column = Reflect.get(span, "column");
          labels.push({
            span: {
              line: typeof line === "number" ? line : undefined,
              column: typeof column === "number" ? column : undefined,
            },
          });
        }
      }
    }
    const diag: OxlintDiagnostic = { code, message, filename, labels };
    const normalizedFile = diag.filename.replaceAll("\\", "/");
    const normalizedRoot = tempRoot.replaceAll("\\", "/");
    const rel = normalizedFile.startsWith(`${normalizedRoot}/`)
      ? normalizedFile.slice(normalizedRoot.length + 1)
      : normalizedFile;
    const list = diagnosticsByRelPath.get(rel) ?? [];
    list.push(diag);
    diagnosticsByRelPath.set(rel, list);
  }
});

afterAll(() => {
  if (tempRoot !== "") {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function diagnosticsFor(key: keyof typeof FIXTURES): readonly OxlintDiagnostic[] {
  const fixture = FIXTURES[key];
  if (fixture === undefined) throw new Error(`Unknown fixture key: ${key}`);
  return diagnosticsByRelPath.get(fixture.relPath) ?? [];
}

describe("spana native Oxlint plugin", () => {
  test("exports native definePlugin metadata and rule", () => {
    expect(spanaPlugin.meta?.name).toBe("spana");
    expect(spanaPlugin.rules["no-independent-await-in-loop"]).toBeDefined();
  });

  describe("true positives", () => {
    test("flags all 15 bare fs/promises async methods in for..of", () => {
      const diags = diagnosticsFor("bareFsReadFileForOf");
      expect(diags).toHaveLength(15);
      expect(diags.every((d) => d.code === "spana(no-independent-await-in-loop)")).toBe(true);
      expect(diags[0]?.message).toContain("Promise.all");
    });

    test("flags member fs calls (fs, fsp, fsPromises, namespace import, fs.promises)", () => {
      const diags = diagnosticsFor("memberFsCalls");
      expect(diags).toHaveLength(5);
    });

    test("flags aliased dynamic node:fs/promises imports and chained .catch()", () => {
      const diags = diagnosticsFor("aliasedDynamicFsImport");
      expect(diags).toHaveLength(2);
      expect(diags.map((d) => d.message)).toEqual([
        expect.stringContaining("readdir()"),
        expect.stringContaining("rm()"),
      ]);
    });

    test("flags Bun.write() and Bun.file() read methods (inline and aliased)", () => {
      const diags = diagnosticsFor("bunFsApis");
      expect(diags).toHaveLength(7);
      expect(diags[0]?.message).toContain("Bun.write()");
      expect(diags[1]?.message).toContain("Bun.file().text()");
    });

    test("flags independent fetch() and globalThis.fetch() in loops", () => {
      const diags = diagnosticsFor("independentFetch");
      expect(diags).toHaveLength(2);
    });

    test("flags independent readFile inside plain try/catch without continue or retry delay", () => {
      const diags = diagnosticsFor("tryWithoutContinueOrSleep");
      expect(diags).toHaveLength(1);
    });

    test("flags independent lifecycle/cleanup fan-out on loop variable and indexed elements", () => {
      const diags = diagnosticsFor("lifecycleCleanupFanout");
      expect(diags).toHaveLength(11);
      expect(diags.every((d) => d.message.includes("Promise.allSettled"))).toBe(true);
    });

    test("flags awaits in loops with top-level filter continue and switch break", () => {
      const diags = diagnosticsFor("filterContinueAndSwitchBreak");
      expect(diags).toHaveLength(2);
    });

    test("flags awaits mutating a property of the loop variable", () => {
      const diags = diagnosticsFor("itemPropertyMutation");
      expect(diags).toHaveLength(1);
    });

    test("flags nested loop await exactly once on the inner loop", () => {
      const diags = diagnosticsFor("nestedLoopReportsOncePerInner");
      expect(diags).toHaveLength(1);
    });
  });

  describe("true negatives", () => {
    test("skips test, spec, flow, gen, benchmarks, micro-, benchmark-, examples, and tools/oxlint files", () => {
      expect(diagnosticsFor("skipTestFile")).toHaveLength(0);
      expect(diagnosticsFor("skipSpecFile")).toHaveLength(0);
      expect(diagnosticsFor("skipFlowFile")).toHaveLength(0);
      expect(diagnosticsFor("skipGenFile")).toHaveLength(0);
      expect(diagnosticsFor("skipBenchmarksDir")).toHaveLength(0);
      expect(diagnosticsFor("skipMicroPrefix")).toHaveLength(0);
      expect(diagnosticsFor("skipBenchmarkPrefix")).toHaveLength(0);
      expect(diagnosticsFor("skipExamplesDir")).toHaveLength(0);
      expect(diagnosticsFor("skipToolsOxlintDir")).toHaveLength(0);
    });

    test("ignores while, do..while, and for-await loops", () => {
      expect(diagnosticsFor("whileAndDoWhileAndForAwait")).toHaveLength(0);
    });

    test("ignores loops with early-exit return, loop break, or labeled break", () => {
      expect(diagnosticsFor("earlyExitBreakAndReturn")).toHaveLength(0);
    });

    test("ignores retry loops with try + continue or sleep/delay/setTimeout backoff", () => {
      expect(diagnosticsFor("retryTryContinueAndBackoff")).toHaveLength(0);
    });

    test("ignores polling/waiting loops awaiting sleep, wait, waitFor*, poll*, or Promise+setTimeout", () => {
      expect(diagnosticsFor("pollAndWaitHelpers")).toHaveLength(0);
    });

    test("ignores sequential UI and driver automation awaits", () => {
      expect(diagnosticsFor("sequentialUiAndDriverAutomation")).toHaveLength(0);
    });

    test("ignores loop-carried accumulator and sequential cursor/path dependencies", () => {
      expect(diagnosticsFor("loopCarriedAccumulators")).toHaveLength(0);
    });

    test("ignores cleanup calls not targeting the loop variable or indexed element", () => {
      expect(diagnosticsFor("cleanupNotOnLoopVar")).toHaveLength(0);
    });

    test("does not descend into nested functions, classes, or inner while loops", () => {
      expect(diagnosticsFor("nestedFunctionsAndClassesAndWhile")).toHaveLength(0);
    });
  });
});
