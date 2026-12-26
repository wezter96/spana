import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";
import { formatError } from "../errors.js";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";

// uts-one (424 flows, 7 apps, 8 shards x 4 workers) after 0.30.0:
// 1. exclusive flows and resource locks scheduled by spana (in-process and across processes),
// 2. ordered phases that do not depend on success (`runAfter`) with workers per project,
// 3. a per-worker setup hook with the worker index.

let server: http.Server;
let base = "";
let root = "";
const spanaEntry = join(import.meta.dir, "..", "index.ts");

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>sched</title><p>ok</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP AddressInfo");
  base = `http://127.0.0.1:${addr.port}`;
  root = mkdtempSync(join(tmpdir(), "spana-sched-"));
});

afterAll(() => {
  server?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Span {
  name: string;
  start: number;
  end: number;
  workerIndex: number;
  env?: string | undefined;
}

/** A suite dir whose flows log `{name, start, end, workerIndex}` to `log.jsonl`. */
function suite(
  name: string,
  flows: Array<{ file: string; name: string; config?: object; ms?: number; fail?: boolean }>,
  config: string,
) {
  const dir = join(root, name);
  mkdirSync(join(dir, "flows"), { recursive: true });
  const log = join(dir, "log.jsonl");
  writeFileSync(log, "");
  for (const f of flows) {
    writeFileSync(
      join(dir, "flows", f.file),
      `import { appendFileSync } from "node:fs";
import { flow } from ${JSON.stringify(spanaEntry)};
export default flow(${JSON.stringify(f.name)}, ${JSON.stringify(f.config ?? {})}, async ({ workerIndex }) => {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, ${f.ms ?? 150}));
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(f.name)}, start, end: Date.now(), workerIndex, env: process.env.SPANA_WORKER_INDEX }) + "\\n");
  ${f.fail ? `throw new Error("planned failure");` : ""}
});\n`,
    );
  }
  writeFileSync(
    join(dir, "spana.config.ts"),
    `import { appendFileSync } from "node:fs";
const hookLog = ${JSON.stringify(join(dir, "hooks.jsonl"))};
export default {
  flowDir: "./flows",
  platforms: ["web"],
  apps: { web: { url: ${JSON.stringify(base)} } },
  execution: { web: { engine: "cdp", headless: true } },
  ${config}
};\n`,
  );
  const spans = (): Span[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const parsed: unknown = JSON.parse(l);
        if (!isRecord(parsed)) throw new Error(`Invalid span line: ${l}`);
        return {
          name: asOptString(parsed["name"]) ?? "",
          start: asOptNumber(parsed["start"]) ?? 0,
          end: asOptNumber(parsed["end"]) ?? 0,
          workerIndex: asOptNumber(parsed["workerIndex"]) ?? -1,
          env: asOptString(parsed["env"]),
        };
      });
  const hooks = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(join(dir, "hooks.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const parsed: unknown = JSON.parse(l);
          return isRecord(parsed) ? parsed : {};
        });
    } catch {
      return [];
    }
  };
  return { dir, spans, hooks };
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

function expectNoOverlap(group: Span[], all: Span[] = group) {
  const pairs = group.flatMap((a) =>
    all.filter((b) => a !== b && overlaps(a, b)).map((b) => `${a.name}|${b.name}`),
  );
  expect(pairs).toEqual([]);
}

const run = (cwd: string, extra: Record<string, unknown> = {}) =>
  runTestCommandWithResult({ platforms: [], cwd, quiet: true, reporter: "json", ...extra });

describe("0.31: runAfter phases", () => {
  test("a failure in main does not skip the runAfter phase; workers: 1 runs it one at a time; the run fails", async () => {
    const s = suite(
      "phases",
      [
        { file: "main-1.flow.ts", name: "main-1", fail: true, ms: 50 },
        { file: "main-2.flow.ts", name: "main-2", ms: 50 },
        { file: "excl-1.flow.ts", name: "excl-1", config: { tags: ["exclusive"] } },
        { file: "excl-2.flow.ts", name: "excl-2", config: { tags: ["exclusive"] } },
        { file: "excl-3.flow.ts", name: "excl-3", config: { tags: ["exclusive"] } },
        { file: "dep-1.flow.ts", name: "dep-1", ms: 20 },
      ],
      `defaults: { workers: 3 },
  projects: [
    { name: "main", testMatch: ["main-*.flow.ts"] },
    { name: "exclusive", testMatch: ["excl-*.flow.ts"], runAfter: ["main"], workers: 1 },
    { name: "needs-main", testMatch: ["dep-*.flow.ts"], dependencies: ["main"] },
  ],`,
    );
    const result = await run(s.dir);
    expect(result.success).toBe(false);
    const names = result.results.map((r) => r.name).toSorted();
    expect(names).toEqual(["excl-1", "excl-2", "excl-3", "main-1", "main-2"]);
    const spans = s.spans();
    const excl = spans.filter((x) => x.name.startsWith("excl-"));
    const main = spans.filter((x) => x.name.startsWith("main-"));
    expectNoOverlap(excl);
    // Ordered: the phase starts after main finished.
    const mainEnd = Math.max(...main.map((x) => x.end));
    for (const e of excl) expect(e.start).toBeGreaterThanOrEqual(mainEnd);
  });
});

describe("0.31: projects running in one wave", () => {
  test("locks and exclusive hold across projects; workers caps a project's share; beforeWorker per worker per project", async () => {
    const s = suite(
      "wave",
      [
        { file: "a-x.flow.ts", name: "a-x", config: { exclusive: true } },
        ...[1, 2].map((i) => ({
          file: `a-l${i}.flow.ts`,
          name: `a-l${i}`,
          config: { locks: ["db"] },
        })),
        ...[1, 2, 3].map((i) => ({ file: `a-f${i}.flow.ts`, name: `a-f${i}` })),
        ...[1, 2].map((i) => ({
          file: `b-l${i}.flow.ts`,
          name: `b-l${i}`,
          config: { locks: ["db"] },
        })),
        ...[1, 2, 3].map((i) => ({ file: `b-s${i}.flow.ts`, name: `b-s${i}` })),
      ],
      `projects: [
    { name: "a", testMatch: ["a-*.flow.ts"] },
    { name: "b", testMatch: ["b-*.flow.ts"], workers: 1 },
  ],
  hooks: {
    beforeWorker: (ctx) => { appendFileSync(hookLog, JSON.stringify({ hook: "before", ...ctx }) + "\\n"); },
  },`,
    );
    const result = await run(s.dir, { workers: 3 });
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(11);
    const spans = s.spans();
    expectNoOverlap(
      spans.filter((x) => x.name === "a-x"),
      spans,
    );
    expectNoOverlap(spans.filter((x) => x.name.includes("-l")));
    expectNoOverlap(spans.filter((x) => x.name.startsWith("b-")));
    const before = s.hooks();
    const keys = before.map((h) => `${formatError(h.project)}:${formatError(h.workerIndex)}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const span of spans) {
      const project = span.name.split("-")[0];
      expect(keys).toContain(`${project}:${span.workerIndex}`);
    }
  });
});

describe("0.31: project workers across worker processes", () => {
  test("workers: 4 with maxWorkersPerProcess 2 gives 2 processes x 2 workers, not 4 each", async () => {
    const s = suite(
      "projproc",
      [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ file: `f${i}.flow.ts`, name: `f${i}`, ms: 200 })),
      `defaults: { maxWorkersPerProcess: 2 },
  projects: [{ name: "main", workers: 4 }],
  hooks: {
    beforeWorker: (ctx) => { appendFileSync(hookLog, JSON.stringify({ ...ctx, pid: process.pid }) + "\\n"); },
  },`,
    );
    const result = await run(s.dir, { workers: 1 });
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(8);
    const before = s.hooks();
    expect(new Set(before.map((h) => h.pid)).size).toBe(2);
    expect(before.length).toBeLessThanOrEqual(4);
    expect(
      before.every((h) => {
        const idx = asOptNumber(h["workerIndex"]);
        return idx !== undefined && idx < 4 && h["workerCount"] === 4;
      }),
    ).toBe(true);
  });
});

describe("0.31: exclusive flows and locks by tag", () => {
  test("in-process workers: exclusive flows run alone, locked ones one at a time", async () => {
    const s = suite(
      "tags",
      [
        { file: "x1.flow.ts", name: "x1", config: { tags: ["@exclusive"] } },
        { file: "x2.flow.ts", name: "x2", config: { tags: ["@exclusive"] } },
        ...[1, 2, 3].map((i) => ({
          file: `s${i}.flow.ts`,
          name: `s${i}`,
          config: { tags: ["@settings"] },
        })),
        ...[1, 2, 3, 4, 5, 6].map((i) => ({ file: `f${i}.flow.ts`, name: `f${i}` })),
      ],
      `scheduling: { exclusiveTags: ["@exclusive"], locks: { "@settings": ["instance"] } },`,
    );
    const result = await run(s.dir, { workers: 4 });
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(11);
    const spans = s.spans();
    expectNoOverlap(
      spans.filter((x) => x.name.startsWith("x")),
      spans,
    );
    expectNoOverlap(spans.filter((x) => x.name.startsWith("s")));
    // Free flows ran beside the locked ones (no idling behind the lock).
    const free = spans.filter((x) => x.name.startsWith("f"));
    const locked = spans.filter((x) => x.name.startsWith("s"));
    expect(free.some((f) => locked.some((l) => overlaps(f, l)))).toBe(true);
  });

  test("worker processes (--workers 4 --processes 2): locks and exclusive hold across processes; beforeWorker runs per worker", async () => {
    const s = suite(
      "multiproc",
      [
        { file: "x1.flow.ts", name: "x1", config: { exclusive: true } },
        ...[1, 2, 3].map((i) => ({
          file: `l${i}.flow.ts`,
          name: `l${i}`,
          config: { locks: ["instance:acme"] },
        })),
        ...[1, 2, 3, 4, 5, 6].map((i) => ({ file: `f${i}.flow.ts`, name: `f${i}` })),
      ],
      `defaults: { workers: 4, processes: 2 },
  hooks: {
    beforeWorker: (ctx) => { appendFileSync(hookLog, JSON.stringify({ hook: "before", ...ctx, pid: process.pid }) + "\\n"); },
    afterWorker: (ctx) => { appendFileSync(hookLog, JSON.stringify({ hook: "after", ...ctx, pid: process.pid }) + "\\n"); },
  },`,
    );
    const result = await run(s.dir);
    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(10);
    const spans = s.spans();
    expectNoOverlap(
      spans.filter((x) => x.name === "x1"),
      spans,
    );
    expectNoOverlap(spans.filter((x) => x.name.startsWith("l")));
    const hooks = s.hooks();
    const before = hooks.filter((h) => h.hook === "before");
    // Ran in the worker processes, once per worker that ran flows, with the run's worker count.
    expect(new Set(before.map((h) => h.pid)).size).toBe(2);
    expect(before.every((h) => h.workerCount === 4)).toBe(true);
    const indices = before.map((h) => asOptNumber(h["workerIndex"]) ?? -1);
    expect(new Set(indices).size).toBe(indices.length);
    expect(new Set(spans.map((x) => x.workerIndex))).toEqual(new Set(indices));
    expect(hooks.filter((h) => h.hook === "after").length).toBe(before.length);
  });

  test("one worker per process (--workers 2 --processes 2) sets SPANA_WORKER_INDEX", async () => {
    const s = suite(
      "env",
      [1, 2, 3, 4].map((i) => ({ file: `f${i}.flow.ts`, name: `f${i}`, ms: 60 })),
      `defaults: { workers: 2, processes: 2 },`,
    );
    const result = await run(s.dir);
    expect(result.success).toBe(true);
    for (const span of s.spans()) expect(span.env).toBe(String(span.workerIndex));
  });
});
