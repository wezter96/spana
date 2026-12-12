import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../core/type-guards.js";
import { isPidAlive, listWarmDaemons, stopWarmDaemon } from "./daemon-manager.js";

// Five processes that start together with a warm browser (the local default) must share one
// Chromium. They used to launch one each, and registering a later one killed the browser an
// earlier process was still connecting to: "CDP WebSocket error" at connect (wez-outreach Studio's
// 5 parallel groups).

const stateDir = mkdtempSync(join(tmpdir(), "spana-warm-lock-"));
const stateFile = join(stateDir, "daemons.json");
const driverModule = join(import.meta.dir, "../drivers/cdp-browser.ts");
const pids = new Set<number>();

const CHILD = `
const { launchDirectCdpBrowser } = await import(process.env.DRIVER_MODULE);
const handle = await launchDirectCdpBrowser({
  headless: true,
  warmBrowser: true,
  warmBrowserScope: "lock-test-" + process.env.SCOPE,
  daemonStateFile: process.env.STATE_FILE,
});
const ok = await new Promise((resolve) => {
  const ws = new WebSocket(handle.browserWsUrl);
  ws.onopen = () => { ws.close(); resolve(true); };
  ws.onerror = () => resolve(false);
});
console.log(JSON.stringify({ pid: handle.pid, ok }));
await handle.close();
process.exit(0);
`;

function runChild(scope: string): Promise<{ pid: number; ok: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", CHILD], {
      env: { ...process.env, DRIVER_MODULE: driverModule, SCOPE: scope, STATE_FILE: stateFile },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", reject);
    child.on("close", () => {
      const line = out.trim().split("\n").at(-1) ?? "";
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          isRecord(parsed) &&
          typeof parsed["pid"] === "number" &&
          typeof parsed["ok"] === "boolean"
        ) {
          resolve({ pid: parsed["pid"], ok: parsed["ok"] });
        } else {
          reject(new Error(`child printed invalid result: ${out}`));
        }
      } catch {
        reject(new Error(`child printed no result: ${out}`));
      }
    });
  });
}

afterAll(() => {
  // Stopping the warm daemon also removes its profile (it used to stay in the temp dir).
  for (const r of listWarmDaemons(stateFile)) stopWarmDaemon(r.kind, r.deviceId, stateFile);
  for (const pid of pids) {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  }
  rmSync(stateDir, { recursive: true, force: true });
});

let results: Array<{ pid: number; ok: boolean }> = [];

// The five processes start (and race) here; the test only checks what they reported.
beforeAll(async () => {
  const scope = String(process.pid);
  results = await Promise.all(Array.from({ length: 5 }, () => runChild(scope)));
  for (const r of results) pids.add(r.pid);
}, 30_000);

test("processes launching a warm browser together share it and all connect", () => {
  expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true]);
  expect(pids.size).toBe(1);
});
