import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

function fakeFile(binary: string, name: string): string {
  return join(dirname(binary), name);
}

function readFakeAttempts(binary: string): number {
  return Number(readFileSync(fakeFile(binary, "attempts"), "utf8"));
}

async function waitForFakeFile(binary: string, name: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (existsSync(fakeFile(binary, name))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`fake Appium did not write ${name}`);
}

function readFakeArgs(binary: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(fakeFile(binary, "argv.json"), "utf8"));
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("fake Appium did not record a string argv");
  }
  return parsed;
}

function makeFakeAppium(
  behavior:
    | "ready"
    | "slow"
    | "crash"
    | "exit-clean"
    | "exit-signal"
    | "port-busy-once"
    | "port-busy"
    | "port-busy-noisy-once"
    | "stale-port-error"
    | "legacy-status"
    | "bad-status",
): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-fake-appium-"));
  fakeDirs.push(dir);
  const script = join(dir, "fake-appium");
  const source = `#!/usr/bin/env bun
const [, , ...args] = process.argv;
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 4723;

const fs = await import("node:fs");
const argsPath = ${JSON.stringify(join(dir, "argv.json"))};
const attemptsPath = ${JSON.stringify(join(dir, "attempts"))};
const marker = ${JSON.stringify(join(dir, "started-once"))};
fs.writeFileSync(argsPath, JSON.stringify(args));
const attempts = (fs.existsSync(attemptsPath) ? Number(fs.readFileSync(attemptsPath, "utf8")) : 0) + 1;
fs.writeFileSync(attemptsPath, String(attempts));
const busyOnce =
  (${JSON.stringify(behavior)} === "port-busy-once" ||
    ${JSON.stringify(behavior)} === "port-busy-noisy-once") &&
  !fs.existsSync(marker);
if (busyOnce || ${JSON.stringify(behavior)} === "port-busy") {
  if (busyOnce) fs.writeFileSync(marker, "");
  if (${JSON.stringify(behavior)} === "port-busy-noisy-once") console.error("x".repeat(4100));
  console.error("error: Failed to start server. Is port " + port + " in use?");
  process.exit(1);
}

if (${JSON.stringify(behavior)} === "stale-port-error") {
  console.error("error: Failed to start server. Is port " + port + " in use?");
  console.error("x".repeat(4100));
  process.exit(1);
}

if (${JSON.stringify(behavior)} === "crash") {
  console.error("fake appium crash");
  process.exit(2);
}
if (${JSON.stringify(behavior)} === "exit-clean") process.exit(0);
if (${JSON.stringify(behavior)} === "exit-signal") process.kill(process.pid, "SIGTERM");

const http = await import("node:http");
let statusRequests = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (${JSON.stringify(behavior)} === "bad-status") {
      const responses = ["not json", JSON.stringify({ value: { ready: false } })];
      res.end(responses[statusRequests++ % responses.length]);
      return;
    }
    res.end(
      ${JSON.stringify(behavior)} === "legacy-status"
        ? JSON.stringify({ value: { build: { version: "2.0.1" } } })
        : JSON.stringify({ value: { ready: true, build: { version: "fake" } } }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});
const delay = ${JSON.stringify(behavior)} === "slow" ? 2000 : 50;
console.log("fake appium starting\\n");
setTimeout(() => server.listen(port, "127.0.0.1"), delay);
process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(join(dir, "sigterm"))}, ""); server.close(); process.exit(0); });
process.on("SIGINT", () => { server.close(); process.exit(0); });
`;
  writeFileSync(script, source, "utf-8");
  chmodSync(script, 0o755);
  return script;
}

describe("startLocalAppium", () => {
  test("spawns server, waits for readiness, returns URL", async () => {
    const binary = makeFakeAppium("ready");
    const started = await startLocalAppium({ binary, readyTimeout: 1_000 });
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(readFakeArgs(binary)).toEqual(["--port", new URL(started.url).port, "--base-path", "/"]);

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
    const binary = makeFakeAppium("port-busy-once");
    const started = await startLocalAppium({
      binary,
      readyTimeout: 1_000,
    });
    const res = await fetch(`${started.url}/status`);
    expect(res.ok).toBe(true);
    expect(readFakeAttempts(binary)).toBe(2);
    await started.stop();
  });

  test("recognizes a port-in-use error after four thousand output bytes", async () => {
    const binary = makeFakeAppium("port-busy-noisy-once");
    const lines: string[] = [];
    const started = await startLocalAppium({
      binary,
      readyTimeout: 1_000,
      log: (line) => lines.push(line),
    });
    expect(readFakeAttempts(binary)).toBe(2);
    expect(
      lines.some((line) =>
        /^\[appium\] error: Failed to start server\. Is port \d+ in use\?$/.test(line),
      ),
    ).toBe(true);
    await started.stop();
  });

  test("truncates stale port-in-use text out of the output tail", async () => {
    const binary = makeFakeAppium("stale-port-error");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 1_000 }))).toBe(
      "Appium server exited early with code 1",
    );
    expect(readFakeAttempts(binary)).toBe(1);
  });

  test("gives up after three distinct port-in-use attempts", async () => {
    const binary = makeFakeAppium("port-busy");
    const message = await rejectionOf(startLocalAppium({ binary, readyTimeout: 1_000 }));
    expect(message).toMatch(/^Appium server exited early with code 1: port \d+ is in use$/);
    expect(readFakeAttempts(binary)).toBe(3);
  });

  test("stop() is idempotent", async () => {
    const binary = makeFakeAppium("ready");
    const started = await startLocalAppium({ binary, readyTimeout: 1_000 });
    await started.stop();
    await started.stop(); // should not throw
  });

  test("rejects with helpful error when binary is missing", async () => {
    const message = await rejectionOf(
      startLocalAppium({ binary: "/nonexistent/appium-binary-xyz", readyTimeout: 1_000 }),
    );
    expect(message).toMatch(
      /^Failed to spawn `\/nonexistent\/appium-binary-xyz`: .+\. Install Appium globally \(npm i -g appium\) and its drivers, or point --appium-url at an existing server\.$/,
    );
  });

  test("rejects when server never becomes ready", async () => {
    const binary = makeFakeAppium("slow");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 500 }))).toMatch(
      /^Local Appium server at http:\/\/127\.0\.0\.1:\d+ did not become ready within 500ms\. Check that `.+` is installed and that required drivers \(xcuitest, uiautomator2\) are installed\.$/,
    );
    await waitForFakeFile(binary, "sigterm");
  });

  test("accepts Appium 2.0 status responses that omit the ready field", async () => {
    const binary = makeFakeAppium("legacy-status");
    const started = await startLocalAppium({ binary, readyTimeout: 1_000 });
    const res = await fetch(`${started.url}/status`);
    expect(res.ok).toBe(true);
    await started.stop();
  });

  test("does not treat malformed status JSON as readiness", async () => {
    const binary = makeFakeAppium("bad-status");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 700 }))).toMatch(
      /^Local Appium server at http:\/\/127\.0\.0\.1:\d+ did not become ready within 700ms\./,
    );
  });

  test("rejects immediately when the server exits cleanly before readiness", async () => {
    const binary = makeFakeAppium("exit-clean");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 1_000 }))).toBe(
      "Appium server exited early with code 0",
    );
  });

  test("rejects immediately when the server exits from a signal before readiness", async () => {
    const binary = makeFakeAppium("exit-signal");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 1_000 }))).toBe(
      "Appium server exited early with signal SIGTERM",
    );
  });

  test("rejects when server exits early", async () => {
    const binary = makeFakeAppium("crash");
    expect(await rejectionOf(startLocalAppium({ binary, readyTimeout: 2_000 }))).toBe(
      "Appium server exited early with code 2",
    );
    expect(readFakeAttempts(binary)).toBe(1);
  });

  test("captures stdout/stderr through log callback", async () => {
    const binary = makeFakeAppium("ready");
    const lines: string[] = [];
    const started = await startLocalAppium({
      binary,
      readyTimeout: 1_000,
      extraArgs: ["--relaxed-security", "--log-level", "debug"],
      log: (line) => lines.push(line),
    });
    expect(readFakeArgs(binary)).toEqual([
      "--port",
      new URL(started.url).port,
      "--base-path",
      "/",
      "--relaxed-security",
      "--log-level",
      "debug",
    ]);
    await started.stop();
    expect(lines[0]).toBe(`[appium] starting on ${started.url}`);
    expect(lines).toContain("[appium] fake appium starting");
    expect(lines).toContain(`[appium] ready on ${started.url}`);
    expect(lines).toContain(`[appium] stopping ${started.url}`);
    expect(lines).not.toContain("[appium] ");
  });
});

export type _Server = Server;
