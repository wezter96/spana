import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../core/type-guards.js";

// The real CLI with `--processes 2`: one worker and one browser per process.
const FLOWS = 12;
const cli = resolve(import.meta.dir, "index.ts");
const api = JSON.stringify(resolve(import.meta.dir, "../index.ts"));

let dir: string;
let server: Server;
let baseUrl: string;
/** Resolves when two pages of the run have loaded, so both of its browsers are up. */
const pagesLoaded = new Map<string, { count: number; both: PromiseWithResolvers<void> }>();

/** Each run's own temporary folder, short enough for Chromium's socket path on Linux. */
const tempDirOf = (run: string) => join(dir, run);

function startCli(run: string, flags: string[]) {
  const child = spawn(
    process.execPath,
    [cli, "test", "--workers", "2", "--processes", "2", "--reporter", "json", ...flags],
    {
      cwd: dir,
      // Outside CI a browser stays warm for the next run by default.
      env: {
        ...process.env,
        CI: "",
        NODE_ENV: "",
        TMPDIR: tempDirOf(run),
        RUN: run,
        BASE_URL: baseUrl,
      },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const exitCode = new Promise<number | null>((done) => child.once("close", done));
  return { child, exitCode, output: () => output };
}

/** Connect to every browser of the run; each connection closes only when its browser ends. */
async function connectToBrowsers(run: string): Promise<Socket[]> {
  const profiles = readdirSync(tempDirOf(run)).filter((name) => name.startsWith("spana-cdp-"));
  return Promise.all(
    profiles.map(async (profile) => {
      const file = join(tempDirOf(run), profile, "DevToolsActivePort");
      const socket = connect(Number(readFileSync(file, "utf8").split("\n")[0]), "127.0.0.1");
      await once(socket, "connect");
      return socket;
    }),
  );
}

interface CancelledRun {
  exitCode: number | null;
  browsersEnded: Array<Promise<void>>;
}

async function cancelRun(signal: "SIGTERM" | "SIGINT"): Promise<CancelledRun> {
  const both = Promise.withResolvers<void>();
  pagesLoaded.set(signal, { count: 0, both });
  const run = startCli(signal, []);
  await both.promise;
  const browsers = await connectToBrowsers(signal);
  const browsersEnded = browsers.map(
    (socket) =>
      new Promise<void>((ended) => {
        socket.on("error", () => {}); // A killed browser may reset the connection.
        socket.once("close", () => ended());
      }),
  );
  run.child.kill(signal);
  return { exitCode: await run.exitCode, browsersEnded };
}

let bailedExit: number | null;
let bailedOutput: string;
const cancelled = new Map<string, CancelledRun>();

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>page</h1>");
    const run = pagesLoaded.get(new URL(req.url ?? "/", baseUrl).searchParams.get("run") ?? "");
    if (run && ++run.count === 2) run.both.resolve();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  dir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "spana-wp-"));
  for (const run of ["bail", "SIGTERM", "SIGINT"]) mkdirSync(tempDirOf(run));
  mkdirSync(join(dir, "flows"));
  writeFileSync(
    join(dir, "spana.config.ts"),
    `import { defineConfig } from ${api};
export default defineConfig({
  apps: { web: { url: process.env.BASE_URL + "/?run=" + process.env.RUN } },
  platforms: ["web"], flowDir: "./flows",
  artifacts: { outputDir: "./out-" + process.env.RUN },
  execution: { web: { engine: "cdp", headless: true } },
});`,
  );
  for (let i = 0; i < FLOWS; i++) {
    writeFileSync(
      join(dir, "flows", `f${i}.flow.ts`),
      `import { flow } from ${api};
export default flow("flow ${i}", async () => {
  if (process.env.RUN === "bail") throw new Error("boom");
  await new Promise(() => {});
});`,
    );
  }

  const bail = startCli("bail", ["--bail", "2"]);
  const [exitCode] = await Promise.all([
    bail.exitCode,
    ...(["SIGTERM", "SIGINT"] as const).map(async (signal) => {
      cancelled.set(signal, await cancelRun(signal));
    }),
  ]);
  bailedExit = exitCode;
  bailedOutput = bail.output();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe("worker processes", () => {
  test("--bail counts the failures of all processes and skips the rest", () => {
    // The worker processes print their own summaries first; the run's is the last.
    const summary = bailedOutput
      .split("\n")
      .findLast((line) => line.startsWith('{"event":"runComplete"'));
    const report: unknown = JSON.parse(summary ?? "{}");
    expect(bailedExit).toBe(1);
    expect(report).toMatchObject({ total: FLOWS, bailedOut: true, bailLimit: 2 });
    const results = isRecord(report) && Array.isArray(report["results"]) ? report["results"] : [];
    const count = (status: string) =>
      results.filter((r: unknown) => isRecord(r) && r["status"] === status).length;
    // Two failures reach the limit; the other worker may have been in the middle of a third.
    expect([2, 3]).toContain(count("failed"));
    expect(count("skipped")).toBe(FLOWS - count("failed"));
  });

  test.each(["SIGTERM", "SIGINT"])("%s to the parent also ends every browser", async (signal) => {
    const run = cancelled.get(signal);
    expect(run?.exitCode).toBe(1);
    expect(run?.browsersEnded).toHaveLength(2);
    await Promise.all(run?.browsersEnded ?? []);
    // Nor do their profiles or the workers' report folders stay behind.
    expect(readdirSync(tempDirOf(signal)).filter((n) => /^spana-(cdp|mp)-/.test(n))).toEqual([]);
  });
});
