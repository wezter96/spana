import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asOptNumber, isRecord } from "../core/type-guards.js";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";

// Found while building 0.31 scheduling: in a run without projects, `defaults.workers: 4` (no
// `--workers`) ran one flow at a time; only `--workers` made the in-process pool parallel.
// One resolved worker count (`--workers`, else `defaults.workers`, else half the CPUs on a
// headless local web run) must drive every runner path: no projects, projects, worker
// processes and `--shard`.

let server: http.Server;
let base = "";
let root = "";
const spanaEntry = join(import.meta.dir, "..", "index.ts");
const halfCpus = Math.floor(availableParallelism() / 2);
const FLOWS = 8;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>workers</title><p>ok</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  base = `http://127.0.0.1:${addr.port}`;
  root = mkdtempSync(join(tmpdir(), "spana-workers-"));
});

afterAll(() => {
  server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Span {
  start: number;
  end: number;
}

function suite(name: string, config: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "flows"), { recursive: true });
  const log = join(dir, "log.jsonl");
  const hookLog = join(dir, "hooks.jsonl");
  writeFileSync(log, "");
  writeFileSync(hookLog, "");
  for (let i = 1; i <= FLOWS; i++) {
    writeFileSync(
      join(dir, "flows", `f${i}.flow.ts`),
      `import { appendFileSync } from "node:fs";
import { flow } from ${JSON.stringify(spanaEntry)};
export default flow("f${i}", async () => {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, 400));
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ start, end: Date.now() }) + "\\n");
});\n`,
    );
  }
  writeFileSync(
    join(dir, "spana.config.ts"),
    `import { appendFileSync } from "node:fs";
export default {
  flowDir: "./flows",
  platforms: ["web"],
  apps: { web: { url: ${JSON.stringify(base)} } },
  execution: { web: { engine: "cdp", headless: true } },
  hooks: {
    beforeWorker: (ctx) => { appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(ctx) + "\\n"); },
  },
  ${config}
};\n`,
  );
  const readLines = (file: string): unknown[] =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l): unknown => JSON.parse(l));
  return {
    dir,
    /** Most flows that ran at the same moment. */
    maxConcurrent: () => {
      const spans: Span[] = [];
      for (const item of readLines(log)) {
        if (!isRecord(item)) continue;
        const start = asOptNumber(item["start"]);
        const end = asOptNumber(item["end"]);
        if (start !== undefined && end !== undefined) spans.push({ start, end });
      }
      return Math.max(
        ...spans.map((s) => spans.filter((o) => o.start <= s.start && s.start < o.end).length),
      );
    },
    workerCounts: () => {
      const counts: number[] = [];
      for (const item of readLines(hookLog)) {
        if (!isRecord(item)) continue;
        const wc = asOptNumber(item["workerCount"]);
        if (wc !== undefined) counts.push(wc);
      }
      return [...new Set(counts)];
    },
  };
}

const run = async (cwd: string, extra: Record<string, unknown> = {}) => {
  const result = await runTestCommandWithResult({
    platforms: [],
    cwd,
    quiet: true,
    reporter: "json",
    ...extra,
  });
  expect(result.success).toBe(true);
  return result;
};

describe("0.31: defaults.workers drives the pool", () => {
  test("no projects: defaults.workers 4 (no --workers) runs 4 flows at once", async () => {
    const s = suite("cfg4", `defaults: { workers: 4 },`);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(4);
    expect(s.workerCounts()).toEqual([4]);
  });

  test("no projects + --shard: defaults.workers 4 runs 4 flows at once", async () => {
    const s = suite("cfg4shard", `defaults: { workers: 4 },`);
    await run(s.dir, { shard: { current: 1, total: 1 } });
    expect(s.maxConcurrent()).toBe(4);
  });

  test("projects: defaults.workers 4 runs 4 flows at once", async () => {
    const s = suite("cfg4proj", `defaults: { workers: 4 }, projects: [{ name: "main" }],`);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(4);
  });

  test("defaults.workers 1 stays serial", async () => {
    const s = suite("cfg1", `defaults: { workers: 1 },`);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(1);
  });
});

describe.skipIf(halfCpus < 2)("0.29 default: unset workers is half the CPUs", () => {
  const expected = Math.min(FLOWS, halfCpus);

  test("no projects (worker processes above maxWorkersPerProcess)", async () => {
    const s = suite("auto", ``);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(expected);
    expect(s.workerCounts()).toEqual([halfCpus]);
  });

  test("no projects, in one process", async () => {
    const s = suite("auto1p", `defaults: { maxWorkersPerProcess: 64 },`);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(expected);
  });

  test("no projects + --shard", async () => {
    const s = suite("autoshard", ``);
    await run(s.dir, { shard: { current: 1, total: 1 } });
    expect(s.maxConcurrent()).toBe(expected);
  });

  test("projects", async () => {
    const s = suite("autoproj", `projects: [{ name: "main" }],`);
    await run(s.dir);
    expect(s.maxConcurrent()).toBe(expected);
  });

  test("projects + --shard", async () => {
    const s = suite("autoprojshard", `projects: [{ name: "main" }],`);
    await run(s.dir, { shard: { current: 1, total: 1 } });
    expect(s.maxConcurrent()).toBe(expected);
  });
});
