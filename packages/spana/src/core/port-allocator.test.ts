import { describe, expect, test, beforeEach } from "bun:test";
import { createServer } from "node:net";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  allocateFreePort,
  assertPortAvailable,
  isPortAvailable,
  releasePort,
  resetAllocator,
} from "./port-allocator.js";

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

describe("allocateFreePort", () => {
  beforeEach(() => {
    resetAllocator();
  });

  test("skips a port another process holds, such as another run's adb forward", async () => {
    const holder = createServer();
    const held = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        const addr = holder.address();
        resolve(addr && typeof addr !== "string" ? addr.port : 0);
      });
    });
    try {
      const allocated = await allocateFreePort(held, 4);
      expect(allocated).not.toBe(held);
      expect(allocated).toBeGreaterThan(held);
      expect(allocated).toBeLessThanOrEqual(held + 3);
    } finally {
      await closeServer(holder);
    }
  });

  test("failed probes do not keep a candidate reserved after the holder closes", async () => {
    const holder = createServer();
    const held = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        const addr = holder.address();
        resolve(addr && typeof addr !== "string" ? addr.port : 0);
      });
    });

    expect(await allocateFreePort(held, 2)).toBe(held + 1);
    await closeServer(holder);
    resetAllocator();
    expect(await allocateFreePort(held, 1)).toBe(held);
  });

  test("never returns port zero or rejects merely because scan candidates are invalid", async () => {
    resetAllocator();
    const zeroBase = await allocateFreePort(0, 1);
    expect(zeroBase).toBeGreaterThan(0);
    expect(zeroBase).toBeLessThan(65_536);

    resetAllocator();
    const fractionalBase = await allocateFreePort(1.5, 1);
    expect(Number.isInteger(fractionalBase)).toBe(true);
    expect(fractionalBase).toBeGreaterThan(0);
    expect(fractionalBase).toBeLessThan(65_536);

    resetAllocator();
    const outOfRangeBase = await allocateFreePort(65_536, 1);
    expect(outOfRangeBase).toBeGreaterThan(0);
    expect(outOfRangeBase).toBeLessThan(65_536);
  });

  test("falls back to an OS ephemeral port after exhausting the preferred range", async () => {
    const holder = createServer();
    const held = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        const addr = holder.address();
        resolve(addr && typeof addr !== "string" ? addr.port : 0);
      });
    });
    try {
      const fallback = await allocateFreePort(held, 1);
      expect(fallback).not.toBe(held);
      expect(Number.isInteger(fallback)).toBe(true);
      expect(fallback).toBeGreaterThan(0);
    } finally {
      await closeServer(holder);
    }
  });

  test("overlapping ranges reserve ports until released", async () => {
    const [first, second] = await Promise.all([allocateFreePort(9300), allocateFreePort(9300)]);
    expect(first).not.toBe(second);
    releasePort(first);
    expect(await allocateFreePort(first)).toBe(first);
  });

  test("parallel callers in one process never get the same port", async () => {
    const ports = await Promise.all(Array.from({ length: 6 }, () => allocateFreePort(18_200)));
    expect(new Set(ports).size).toBe(6);
  });

  test("reset makes reserved ports available again without a release", async () => {
    const first = await allocateFreePort();
    resetAllocator();
    expect(await allocateFreePort(first)).toBe(first);
  });

  test("isPortAvailable resolves false rather than rejecting for invalid port numbers", async () => {
    expect(await isPortAvailable(0)).toBe(false);
    expect(await isPortAvailable(-1)).toBe(false);
    expect(await isPortAvailable(1.5)).toBe(false);
    expect(await isPortAvailable(65_536)).toBe(false);
    expect(await isPortAvailable(Number.NaN)).toBe(false);
    expect(await isPortAvailable(Infinity)).toBe(false);
  });

  test("assertPortAvailable accepts a free port and reports exact occupied-port diagnostics", async () => {
    const free = await allocateFreePort();
    releasePort(free);
    await assertPortAvailable(free, "test daemon");

    const holder = createServer();
    const held = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        const addr = holder.address();
        resolve(addr && typeof addr !== "string" ? addr.port : 0);
      });
    });
    try {
      expect(await rejectionOf(assertPortAvailable(held, "test daemon"))).toBe(
        `Port clash: 127.0.0.1:${held} is already in use (cannot start test daemon). ` +
          "Stop the conflicting process or let Spana auto-assign a free port.",
      );
    } finally {
      await closeServer(holder);
    }
  });
});
