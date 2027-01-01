import { describe, expect, test } from "bun:test";
import { InspectorSessionManager, runWithRecoveredSession } from "./inspector.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";
import type { ProvConfig } from "../../schemas/config.js";
import type { Session } from "../../agent/session.js";
import { rejectionOf } from "../../testing/rejection-of.js";

describe("runWithRecoveredSession", () => {
  test("returns the first successful result without resetting the session", async () => {
    let resets = 0;

    const result = await runWithRecoveredSession(
      async () => "ok",
      async () => {
        resets += 1;
      },
    );

    expect(result).toBe("ok");
    expect(resets).toBe(0);
  });

  test("retries once after a stale-session failure", async () => {
    let resets = 0;
    let attempts = 0;

    const result = await runWithRecoveredSession(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("stale session");
        }
        return "recovered";
      },
      async () => {
        resets += 1;
      },
    );

    expect(result).toBe("recovered");
    expect(resets).toBe(1);
  });

  test("resets again and rethrows when the retry also fails", async () => {
    let resets = 0;

    expect(
      await rejectionOf(
        runWithRecoveredSession(
          async () => {
            throw new Error("still broken");
          },
          async () => {
            resets += 1;
          },
        ),
      ),
    ).toContain("still broken");

    expect(resets).toBe(2);
  });
});

describe("InspectorSessionManager", () => {
  function controllableSession(disconnects: number[]): Session {
    return uncheckedCast<Session>({
      disconnect: async () => {
        disconnects.push(1);
      },
    });
  }

  test("shares one connection between concurrent requests for the same device", async () => {
    const disconnects: number[] = [];
    const session = controllableSession(disconnects);
    let connectCalls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new InspectorSessionManager(async () => {
      connectCalls += 1;
      await gate;
      return session;
    });
    const config = uncheckedCast<ProvConfig>({});

    const first = manager.getOrCreateSession("web", config, "device-1");
    const second = manager.getOrCreateSession("web", config, "device-1");
    expect(connectCalls).toBe(1);
    release();
    expect(await Promise.all([first, second])).toEqual([session, session]);
    expect(connectCalls).toBe(1);

    await manager.disconnectSession("web", "device-1");
    expect(disconnects).toHaveLength(1);
  });

  test("waits for an in-flight connection before disconnecting it", async () => {
    const disconnects: number[] = [];
    const session = controllableSession(disconnects);
    let connectCalls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new InspectorSessionManager(async () => {
      connectCalls += 1;
      await gate;
      return session;
    });
    const config = uncheckedCast<ProvConfig>({});

    const connecting = manager.getOrCreateSession("web", config);
    const disconnecting = manager.disconnectSession("web");
    release();
    await Promise.all([connecting, disconnecting]);
    expect(disconnects).toHaveLength(1);

    const replacement = await manager.getOrCreateSession("web", config);
    expect(replacement).toBe(session);
    expect(connectCalls).toBe(2);
  });

  test("does not close an in-flight replacement when resetting an older session", async () => {
    const firstDisconnects: number[] = [];
    const replacementDisconnects: number[] = [];
    const oldSession = controllableSession(firstDisconnects);
    const replacement = controllableSession(replacementDisconnects);
    let connectCalls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new InspectorSessionManager(async () => {
      connectCalls += 1;
      if (connectCalls === 2) await gate;
      return connectCalls === 1 ? oldSession : replacement;
    });
    const config = uncheckedCast<ProvConfig>({});

    expect(await manager.getOrCreateSession("web", config)).toBe(oldSession);
    await manager.disconnectSession("web");
    const reconnecting = manager.getOrCreateSession("web", config);
    const resetting = manager.disconnectSessionIfCurrent("web", undefined, oldSession);
    release();
    await resetting;
    expect(await reconnecting).toBe(replacement);
    expect(replacementDisconnects).toEqual([]);

    await manager.disconnectSessionIfCurrent("web", undefined, replacement);
    expect(replacementDisconnects).toEqual([1]);
  });

  test("serializes concurrent conditional resets before reconnecting", async () => {
    const disconnects: number[] = [];
    let releaseDisconnect = () => {};
    const teardownGate = new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    });
    const oldSession = uncheckedCast<Session>({
      disconnect: async () => {
        await teardownGate;
        disconnects.push(1);
      },
    });
    const manager = new InspectorSessionManager(async () => oldSession);
    const config = uncheckedCast<ProvConfig>({});

    expect(await manager.getOrCreateSession("web", config)).toBe(oldSession);
    const firstReset = manager.disconnectSessionIfCurrent("web", undefined, oldSession);
    let secondSettled = false;
    const secondReset = manager
      .disconnectSessionIfCurrent("web", undefined, oldSession)
      .then(() => {
        secondSettled = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    releaseDisconnect();
    await Promise.all([firstReset, secondReset]);
    expect(disconnects).toEqual([1]);
  });

  test("coalesces concurrent disconnects and does not cache failed connections", async () => {
    const disconnects: number[] = [];
    const session = controllableSession(disconnects);
    let connectCalls = 0;
    const manager = new InspectorSessionManager(async () => {
      connectCalls += 1;
      if (connectCalls === 1) throw new Error("connect failed");
      return session;
    });
    const config = uncheckedCast<ProvConfig>({});

    expect(await rejectionOf(manager.getOrCreateSession("android", config))).toBe("connect failed");
    expect(await manager.getOrCreateSession("android", config)).toBe(session);
    expect(connectCalls).toBe(2);

    await Promise.all([manager.disconnectSession("android"), manager.disconnectSession("android")]);
    expect(disconnects).toHaveLength(1);
  });

  test("builds exact platform connect options", async () => {
    const seen: unknown[] = [];
    const manager = new InspectorSessionManager(async (opts) => {
      seen.push(opts);
      return controllableSession([]);
    });
    const config = uncheckedCast<ProvConfig>({
      apps: {
        web: {
          url: ({ workerIndex, parallelIndex }: { workerIndex: number; parallelIndex: number }) =>
            `http://localhost:${3000 + workerIndex + parallelIndex}`,
        },
        android: { packageName: "se.example.app" },
        ios: { bundleId: "se.example.ios" },
      },
      execution: { web: { browser: "chromium", storageState: "state.json" } },
    });

    await manager.getOrCreateSession("web", config, "device:1");
    await manager.getOrCreateSession("android", config);
    await manager.getOrCreateSession("ios", config);
    expect(seen).toEqual([
      {
        platform: "web",
        device: "device:1",
        baseUrl: "http://localhost:3000",
        browser: "chromium",
        storageState: "state.json",
        headless: false,
      },
      { platform: "android", device: undefined, packageName: "se.example.app" },
      { platform: "ios", device: undefined, bundleId: "se.example.ios" },
    ]);
  });
});
