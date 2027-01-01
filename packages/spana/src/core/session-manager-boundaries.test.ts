import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { createSessions, SessionManager } from "./session-manager.js";
import { uncheckedCast } from "./unchecked-generic.js";

interface DriverCalls {
  launched: string[];
  killed: string[];
}

function fakeDriver(calls: DriverCalls, failLaunch = false): RawDriverService {
  return uncheckedCast<RawDriverService>({
    launchApp: (url: string) => {
      calls.launched.push(url);
      if (failLaunch) throw new Error("launch exploded");
      return Effect.void;
    },
    killApp: (url: string) => {
      calls.killed.push(url);
      return Effect.void;
    },
  });
}

function factoryFor(calls: DriverCalls) {
  return () => Promise.resolve(fakeDriver(calls));
}

describe("createSessions boundaries", () => {
  test("opening the same name twice rejects naming the duplicate", async () => {
    const manager = new SessionManager();
    const sessions = createSessions(manager, factoryFor({ launched: [], killed: [] }));
    await sessions.open({ name: "dupe", platform: "web" });
    const message = await rejectionOf(sessions.open({ name: "dupe", platform: "web" }));
    expect(message).toContain('"dupe"');
    expect(message).toContain("already exists");
  });

  test("distinct names coexist and each registers", async () => {
    const manager = new SessionManager();
    const sessions = createSessions(manager, factoryFor({ launched: [], killed: [] }));
    await sessions.open({ name: "one", platform: "web" });
    await sessions.open({ name: "two", platform: "web" });
    expect(manager.all().map((s) => s.name)).toEqual(["one", "two"]);
    await manager.disconnectAll();
  });

  test("baseUrl defaults to localhost:3000 when unspecified", async () => {
    const manager = new SessionManager();
    const calls: DriverCalls = { launched: [], killed: [] };
    const sessions = createSessions(manager, factoryFor(calls));
    await sessions.open({ name: "defaulted", platform: "web" });
    expect(calls.launched).toEqual(["http://localhost:3000"]);
    await manager.disconnectAll();
  });

  test("explicit baseUrl is used for launch", async () => {
    const manager = new SessionManager();
    const calls: DriverCalls = { launched: [], killed: [] };
    const sessions = createSessions(manager, factoryFor(calls));
    await sessions.open({ name: "custom", platform: "web", baseUrl: "http://example.test:8080" });
    expect(calls.launched).toEqual(["http://example.test:8080"]);
    await manager.disconnectAll();
  });

  test("session shape carries name, platform web, app and expect", async () => {
    const manager = new SessionManager();
    const sessions = createSessions(manager, factoryFor({ launched: [], killed: [] }));
    const session = await sessions.open({ name: "shaped", platform: "web" });
    expect(session.name).toBe("shaped");
    expect(session.platform).toBe("web");
    expect(typeof session.app).toBe("object");
    expect(typeof session.expect).toBe("function");
    await manager.disconnectAll();
  });

  test("disconnect kills the app with the launch baseUrl and deregisters", async () => {
    const manager = new SessionManager();
    const calls: DriverCalls = { launched: [], killed: [] };
    const sessions = createSessions(manager, factoryFor(calls));
    const session = await sessions.open({
      name: "disc",
      platform: "web",
      baseUrl: "http://x.test",
    });
    await session.disconnect();
    expect(calls.killed).toEqual(["http://x.test"]);
    expect(manager.all().map((s) => s.name)).toEqual([]);
    await manager.disconnectAll();
  });

  test("disconnect followed by disconnectAll does not double-kill", async () => {
    const manager = new SessionManager();
    const calls: DriverCalls = { launched: [], killed: [] };
    const sessions = createSessions(manager, factoryFor(calls));
    const session = await sessions.open({ name: "once", platform: "web" });
    await session.disconnect();
    await manager.disconnectAll();
    expect(calls.killed).toHaveLength(1);
  });

  test("failed launch kills the driver before rethrowing", async () => {
    const manager = new SessionManager();
    const calls: DriverCalls = { launched: [], killed: [] };
    const sessions = createSessions(manager, () => Promise.resolve(fakeDriver(calls, true)));
    const message = await rejectionOf(sessions.open({ name: "bad", platform: "web" }));
    expect(message).toContain("launch exploded");
    expect(calls.killed).toHaveLength(1);
    expect(manager.all()).toEqual([]);
  });
});

describe("SessionManager boundaries", () => {
  test("registering after close throws the exact reason", () => {
    const manager = new SessionManager();
    void manager.disconnectAll();
    const session = uncheckedCast<Parameters<SessionManager["register"]>[0]>({ name: "late" });
    expect(() => manager.register(session, () => Promise.resolve())).toThrow(
      "SessionManager is already closed",
    );
  });

  test("disconnectAll runs cleanups in reverse registration order and clears all", async () => {
    const manager = new SessionManager();
    const order: string[] = [];
    for (const name of ["a", "b", "c"]) {
      manager.register(uncheckedCast<Parameters<SessionManager["register"]>[0]>({ name }), () => {
        order.push(name);
        return Promise.resolve();
      });
    }
    await manager.disconnectAll();
    expect(order).toEqual(["c", "b", "a"]);
    expect(manager.all()).toEqual([]);
  });

  test("second disconnectAll does not rerun cleanups", async () => {
    const manager = new SessionManager();
    let count = 0;
    manager.register(
      uncheckedCast<Parameters<SessionManager["register"]>[0]>({ name: "solo" }),
      () => {
        count++;
        return Promise.resolve();
      },
    );
    await manager.disconnectAll();
    await manager.disconnectAll();
    expect(count).toBe(1);
  });

  test("remove before disconnectAll skips that session's cleanup", async () => {
    const manager = new SessionManager();
    const cleaned: string[] = [];
    for (const name of ["kept", "dropped"]) {
      manager.register(uncheckedCast<Parameters<SessionManager["register"]>[0]>({ name }), () => {
        cleaned.push(name);
        return Promise.resolve();
      });
    }
    manager.remove("dropped");
    await manager.disconnectAll();
    expect(cleaned).toEqual(["kept"]);
  });
});
