import { afterAll, beforeAll, describe, expect as bunExpect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync } from "node:fs";
import { launchDirectCdpBrowser, type DirectCdpBrowserHandle } from "./cdp-browser.js";
import {
  defaultDaemonStateDir,
  getHealthyWarmDaemon,
  isPidAlive,
  registerWarmDaemon,
  spawnWarmDaemonReaper,
  unregisterWarmDaemon,
} from "../runtime/daemon-manager.js";
import { resolveCdpWarmBrowser } from "../runtime/local.js";

const scope = `v022-${process.pid}-${Date.now()}`;
const opened: DirectCdpBrowserHandle[] = [];

describe("0.22 warm browser by default (item 2)", () => {
  // A stand-in daemon process for the reaper test.
  let daemon: ChildProcess;
  let daemonExited: Promise<string | null>;
  beforeAll(() => {
    daemon = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    daemonExited = new Promise((r) => daemon.once("exit", (_c, sig) => r(sig)));
  });

  afterAll(() => {
    daemon?.kill("SIGKILL");
    for (const b of opened) if (b.pid && isPidAlive(b.pid)) process.kill(b.pid, "SIGKILL");
  });

  test("on for local runs, off in CI and under test runners, explicit wins", () => {
    const saved = { ci: process.env["CI"], env: process.env["NODE_ENV"] };
    try {
      delete process.env["CI"];
      process.env["NODE_ENV"] = "development";
      bunExpect(resolveCdpWarmBrowser({})).toBe(true);
      process.env["CI"] = "1";
      bunExpect(resolveCdpWarmBrowser({})).toBe(false);
      delete process.env["CI"];
      process.env["NODE_ENV"] = "test";
      bunExpect(resolveCdpWarmBrowser({})).toBe(false);
      bunExpect(resolveCdpWarmBrowser({ execution: { web: { warmBrowser: true } } })).toBe(true);
      process.env["NODE_ENV"] = "development";
      bunExpect(resolveCdpWarmBrowser({ execution: { web: { warmBrowser: false } } })).toBe(false);
    } finally {
      if (saved.ci === undefined) delete process.env["CI"];
      else process.env["CI"] = saved.ci;
      process.env["NODE_ENV"] = saved.env;
    }
  });

  test("a warm browser is reused only with the same launch options", async () => {
    const warm = { headless: true, warmBrowser: true, warmBrowserScope: scope };
    const a = await launchDirectCdpBrowser(warm);
    opened.push(a);
    const again = await launchDirectCdpBrowser(warm);
    const other = await launchDirectCdpBrowser({ ...warm, args: ["--lang=sv"] });
    opened.push(other);
    bunExpect(again.pid).toBe(a.pid!);
    bunExpect(other.pid).not.toBe(a.pid!);
    await Promise.all([a.close(), again.close(), other.close()]);
  });

  test("the reaper stops an idle warm daemon without another run", async () => {
    const deviceId = `${scope}-reap`;
    registerWarmDaemon({
      kind: "chromium",
      deviceId,
      host: "127.0.0.1",
      port: 1,
      pid: daemon.pid,
      startedAt: new Date().toISOString(),
    });
    try {
      spawnWarmDaemonReaper("chromium", deviceId, 300);
      bunExpect(await daemonExited).toBe("SIGTERM");
    } finally {
      unregisterWarmDaemon("chromium", deviceId);
    }
  });

  test("daemon records are ignored from a state dir others can write, or for a remote host", async () => {
    const record = {
      kind: "chromium" as const,
      host: "127.0.0.1",
      port: 9,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    const remote = `${scope}-remote`;
    registerWarmDaemon({ ...record, deviceId: remote, host: "10.0.0.1" });
    try {
      bunExpect(await getHealthyWarmDaemon("chromium", remote, { idleTtlMs: 0 })).toBeNull();
    } finally {
      unregisterWarmDaemon("chromium", remote);
    }

    chmodSync(defaultDaemonStateDir(), 0o777);
    try {
      bunExpect(() => registerWarmDaemon({ ...record, deviceId: `${scope}-unsafe` })).toThrow(
        /Unsafe warm daemon state dir/,
      );
    } finally {
      chmodSync(defaultDaemonStateDir(), 0o700);
    }
  });
});
