import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getHealthyWarmDaemon,
  listWarmDaemons,
  registerWarmDaemon,
  withWarmDaemonLaunchLock,
} from "./daemon-manager.js";

describe("daemon-manager", () => {
  test("probes /json/version for chromium warm daemons and prunes unreachable entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-daemon-test-"));
    const stateFile = join(dir, "daemons.json");
    const probedUrls: string[] = [];

    try {
      registerWarmDaemon(
        {
          kind: "chromium",
          deviceId: "default",
          host: "127.0.0.1",
          port: 9322,
          pid: 12345,
          startedAt: new Date().toISOString(),
        },
        stateFile,
      );

      const healthy = await getHealthyWarmDaemon("chromium", "default", {
        stateFile,
        fetchFn: Object.assign(
          async (url: string | URL | Request) => {
            probedUrls.push(
              typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
            );
            return new Response(JSON.stringify({ Browser: "Chrome/130" }), { status: 200 });
          },
          { preconnect: fetch.preconnect },
        ),
      });

      expect(healthy?.port).toBe(9322);
      expect(probedUrls).toEqual(["http://127.0.0.1:9322/json/version"]);

      const dead = await getHealthyWarmDaemon("chromium", "default", {
        stateFile,
        fetchFn: Object.assign(
          async () => {
            throw new Error("ECONNREFUSED");
          },
          { preconnect: fetch.preconnect },
        ),
      });
      expect(dead).toBeNull();
      expect(listWarmDaemons(stateFile)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a launch lock whose holder has not written its pid yet is not taken over", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-daemon-test-"));
    const stateFile = join(dir, "daemons.json");
    const lockPath = `${stateFile}.chromium_scope.lock`;
    try {
      // The holder created the file ("wx") and is about to write its pid; a future mtime keeps it
      // from going stale by age during the test.
      writeFileSync(lockPath, "");
      const future = new Date(Date.now() + 60_000);
      utimesSync(lockPath, future, future);
      const started = Date.now();
      // Waits out the 300 ms timeout, then runs anyway; it must not delete the holder's lock.
      await withWarmDaemonLaunchLock("chromium", "scope", 300, async () => {}, stateFile);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
