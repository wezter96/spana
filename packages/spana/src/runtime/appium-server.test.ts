import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { startLocalAppium } from "./appium-server.js";
import { rejectionOf } from "../testing/rejection-of.js";

/**
 * These tests simulate Appium with a tiny fake binary that:
 *   1. reads --port from argv
 *   2. starts an HTTP server on that port that returns {value:{ready:true}} from /status
 *   3. runs until killed
 *
 * This exercises the real spawn/wait/kill lifecycle without depending on a
 * globally-installed appium.
 */

const fakeDirs: string[] = [];
afterAll(() => {
  for (const dir of fakeDirs) rmSync(dir, { recursive: true, force: true });
});

function makeFakeAppium(behavior: "ready" | "slow" | "crash" | "port-busy-once"): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-fake-appium-"));
  fakeDirs.push(dir);
  const script = join(dir, "fake-appium");
  const source = `#!/usr/bin/env bun
const [, , ...args] = process.argv;
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 4723;

const fs = await import("node:fs");
const marker = ${JSON.stringify(join(dir, "started-once"))};
if (${JSON.stringify(behavior)} === "port-busy-once" && !fs.existsSync(marker)) {
  fs.writeFileSync(marker, "");
  console.error("error: Failed to start server. Is port " + port + " in use?");
  process.exit(1);
}

if (${JSON.stringify(behavior)} === "crash") {
  console.error("fake appium crash");
  process.exit(2);
}

const http = await import("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ value: { ready: true, build: { version: "fake" } } }));
    return;
  }
  res.writeHead(404);
  res.end();
});
const delay = ${JSON.stringify(behavior)} === "slow" ? 2000 : 50;
setTimeout(() => server.listen(port, "127.0.0.1"), delay);
process.on("SIGTERM", () => { server.close(); process.exit(0); });
process.on("SIGINT", () => { server.close(); process.exit(0); });
`;
  writeFileSync(script, source, "utf-8");
  chmodSync(script, 0o755);
  return script;
}

describe("startLocalAppium", () => {
  test("spawns server, waits for readiness, returns URL", async () => {
    const binary = makeFakeAppium("ready");
    const started = await startLocalAppium({ binary, readyTimeout: 5_000 });
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Verify we can actually hit /status through the returned URL
    const res = await fetch(`${started.url}/status`);
    expect(res.ok).toBe(true);
    const body: unknown = await res.json();
    const ready =
      typeof body === "object" &&
      body !== null &&
      "value" in body &&
      typeof body.value === "object" &&
      body.value !== null &&
      "ready" in body.value
        ? body.value.ready
        : undefined;
    expect(ready).toBe(true);

    await started.stop();

    // stop() resolves only after the child exits, so the port is closed now.
    await rejectionOf(fetch(`${started.url}/status`, { signal: AbortSignal.timeout(500) }));
  });

  test("tries a new port when another socket took the free port first", async () => {
    const started = await startLocalAppium({
      binary: makeFakeAppium("port-busy-once"),
      readyTimeout: 5_000,
    });
    const res = await fetch(`${started.url}/status`);
    expect(res.ok).toBe(true);
    await started.stop();
  });

  test("stop() is idempotent", async () => {
    const binary = makeFakeAppium("ready");
    const started = await startLocalAppium({ binary, readyTimeout: 5_000 });
    await started.stop();
    await started.stop(); // should not throw
  });

  test("rejects with helpful error when binary is missing", async () => {
    await rejectionOf(
      startLocalAppium({ binary: "/nonexistent/appium-binary-xyz", readyTimeout: 1_000 }),
    );
  });

  test("rejects when server never becomes ready", async () => {
    const binary = makeFakeAppium("slow");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 500 }))).toMatch(
      /did not become ready/,
    );
  });

  test("rejects when server exits early", async () => {
    const binary = makeFakeAppium("crash");
    await rejectionOf(startLocalAppium({ binary, readyTimeout: 2_000 }));
  });

  test("captures stdout/stderr through log callback", async () => {
    const binary = makeFakeAppium("ready");
    const lines: string[] = [];
    const started = await startLocalAppium({
      binary,
      readyTimeout: 5_000,
      log: (line) => lines.push(line),
    });
    expect(lines.some((l) => l.includes("starting on"))).toBe(true);
    expect(lines.some((l) => l.includes("ready on"))).toBe(true);
    await started.stop();
    expect(lines.some((l) => l.includes("stopping"))).toBe(true);
  });
});

export type _Server = Server;
