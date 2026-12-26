import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTestCommandWithResult } from "../cli/test-command.js";
import { allocateFreePort } from "../core/port-allocator.js";
import { isTcpPortOpen } from "../runtime/web-server.js";

const spanaEntry = join(import.meta.dir, "..", "index.ts");
const cliEntry = join(import.meta.dir, "..", "cli", "index.ts");
let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "spana-worker-servers-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Flows that check the server they reach is their own worker's. The server logs each start and stop. */
async function suite(name: string, config: string, opts: { flows?: number; ms?: number } = {}) {
  const dir = join(root, name);
  mkdirSync(join(dir, "flows"), { recursive: true });
  const log = join(dir, "log.txt");
  writeFileSync(log, "");
  const base = await allocateFreePort(20_000 + Math.floor(Math.random() * 8_000));
  writeFileSync(
    join(dir, "server.ts"),
    `import { appendFileSync } from "node:fs";
const [port, id] = process.argv.slice(2);
Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch: () => new Response("<!doctype html><title>s</title><p>server " + id + "</p>", { headers: { "content-type": "text/html" } }) });
appendFileSync(${JSON.stringify(log)}, "server-up " + id + "\\n");
process.on("SIGTERM", () => { appendFileSync(${JSON.stringify(log)}, "server-down " + id + "\\n"); process.exit(0); });
`,
  );
  for (let i = 0; i < (opts.flows ?? 6); i++) {
    writeFileSync(
      join(dir, "flows", `f${i}.flow.ts`),
      `import { appendFileSync } from "node:fs";
import { flow } from ${JSON.stringify(spanaEntry)};
export default flow("f${i}", async ({ app, expect, workerIndex }) => {
  appendFileSync(${JSON.stringify(log)}, "flow f${i}\\n");
  await app.openLink("/");
  await expect({ text: "server " + (process.env.SHARED ?? workerIndex) }).toBeVisible();
  await new Promise((r) => setTimeout(r, ${opts.ms ?? 150}));
});
`,
    );
  }
  writeFileSync(
    join(dir, "spana.config.ts"),
    `import { appendFileSync } from "node:fs";
const log = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n");
const base = ${base};
const serve = (port, id) => ({ command: ${JSON.stringify(process.execPath)} + " server.ts " + port + " " + id, url: "http://127.0.0.1:" + port, reuseExistingServer: false });
const perWorker = {
  apps: { web: { url: ({ workerIndex }) => "http://127.0.0.1:" + (base + workerIndex) } },
  webServer: ({ workerIndex }) => { const { reuseExistingServer, ...server } = serve(base + workerIndex, workerIndex); return server; },
  hooks: { beforeWorker: ({ workerIndex }) => log("before " + workerIndex), afterWorker: ({ workerIndex }) => log("after " + workerIndex) },
};
export default { platforms: ["web"], flowDir: "./flows", execution: { web: { headless: true, engine: "cdp" } }, ${config} };
`,
  );
  return { dir, base, lines: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

const run = (dir: string, opts: { timingsFile?: string } = {}) =>
  runTestCommandWithResult({ cwd: dir, platforms: [], reporter: "json", quiet: true, ...opts });

function expectOwnServers(lines: string[], workers: number) {
  const up = lines.filter((l) => l.startsWith("server-up"));
  expect(new Set(up).size).toBe(workers);
  expect(up).toHaveLength(workers);
  expect(lines.filter((l) => l.startsWith("server-down"))).toHaveLength(workers);
}

describe("webServer per worker", () => {
  test("each worker gets its own server between beforeWorker and afterWorker", async () => {
    const s = await suite("inproc", `...perWorker, defaults: { workers: 3 }`);
    const result = await run(s.dir);
    expect(result.success).toBe(true);
    const lines = s.lines();
    expectOwnServers(lines, 3);
    expect(lines.filter((l) => l.endsWith(" 0"))).toEqual([
      "before 0",
      "server-up 0",
      "server-down 0",
      "after 0",
    ]);
  });

  test("a single worker gets one too", async () => {
    const s = await suite("single", `...perWorker, defaults: { workers: 1 }`, { flows: 2 });
    expect((await run(s.dir)).success).toBe(true);
    expectOwnServers(s.lines(), 1);
  });

  test("projects that run at the same time share their worker's server", async () => {
    const s = await suite(
      "projects",
      `...perWorker, defaults: { workers: 2 }, projects: [{ name: "a", testMatch: ["**/f0.flow.ts", "**/f1.flow.ts", "**/f2.flow.ts"] }, { name: "b", testMatch: ["**/f3.flow.ts", "**/f4.flow.ts", "**/f5.flow.ts"] }]`,
    );
    const result = await run(s.dir);
    expect(result.results).toHaveLength(6);
    expect(result.success).toBe(true);
    expectOwnServers(s.lines(), 2);
  });

  test("works across worker processes", async () => {
    const s = await suite("procs", `...perWorker, defaults: { workers: 4, processes: 2 }`, {
      flows: 8,
      ms: 400,
    });
    expect((await run(s.dir)).success).toBe(true);
    expectOwnServers(s.lines(), 4);
  });

  test("a port that already answers fails the run instead of testing someone else's server", async () => {
    const s = await suite("busy", `...perWorker, defaults: { workers: 1 }`, { flows: 1 });
    const other = createServer((_req, res) => res.end("server 0"));
    await new Promise<void>((r) => other.listen(s.base, "127.0.0.1", () => r()));
    try {
      const result = await run(s.dir);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.results)).toContain("is already in use");
    } finally {
      other.close();
    }
  });

  test("a shared webServer is started for --processes runs without projects", async () => {
    const s = await suite(
      "shared",
      `apps: { web: { url: "http://127.0.0.1:" + base } }, webServer: { ...serve(base, "shared"), env: {} }, defaults: { workers: 2, processes: 2 }`,
      { flows: 4 },
    );
    process.env.SHARED = "shared";
    try {
      expect((await run(s.dir)).success).toBe(true);
    } finally {
      delete process.env.SHARED;
    }
    expectOwnServers(s.lines(), 1);
  });

  test.each([1, 2])(
    "one project starts its slowest flow first (%i processes)",
    async (processes) => {
      const s = await suite(
        `timings-${processes}`,
        `...perWorker, defaults: { workers: 2, processes: ${processes} }, projects: [{ name: "a" }]`,
      );
      const timingsFile = join(s.dir, "timings.json");
      writeFileSync(timingsFile, JSON.stringify({ f5: 9000, f0: 10 }));
      expect((await run(s.dir, { timingsFile })).success).toBe(true);
      const flows = s.lines().filter((l) => l.startsWith("flow"));
      expect(flows.slice(0, 2)).toContain("flow f5");
    },
  );
});

/** Pids of the browsers a run in `dir` started. Reads /proc, so it finds none outside Linux. */
function browsersIn(dir: string): string[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) !== dir) return false;
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--remote-debugging-port=");
    } catch {
      return false; // ended meanwhile, or not ours
    }
  });
}

describe.each([
  ["one process", ""],
  ["projects", `projects: [{ name: "a" }]`],
  ["processes", "defaults: { workers: 2, processes: 2 }"],
  ["projects and processes", `defaults: { workers: 2, processes: 2 }, projects: [{ name: "a" }]`],
])("Ctrl-C during a run (%s)", (name, extra) => {
  let s: Awaited<ReturnType<typeof suite>>;
  let child: ChildProcess;
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await done()); i++) await Bun.sleep(50);
    expect(await done()).toBe(true);
  };

  beforeAll(async () => {
    s = await suite(
      `signal-${name.replaceAll(" ", "-")}`,
      `...perWorker, defaults: { workers: 2 }, ${extra}`,
      {
        flows: 2,
        ms: 20_000,
      },
    );
    child = spawn(process.execPath, [cliEntry, "test"], { cwd: s.dir, stdio: "ignore" });
    await until(() => s.lines().filter((l) => l.startsWith("server-up")).length === 2);
  });
  afterAll(() => child.kill("SIGKILL"));

  test("stops the servers and the browsers", async () => {
    if (process.platform === "linux") await until(() => browsersIn(s.dir).length > 0);
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGINT");
    await exited;
    await until(async () => !(await isTcpPortOpen(s.base)) && !(await isTcpPortOpen(s.base + 1)));
    await until(() => browsersIn(s.dir).length === 0);
  });
});
