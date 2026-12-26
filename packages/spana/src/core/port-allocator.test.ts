import { describe, expect, test, beforeEach } from "bun:test";
import { createServer } from "node:net";
import { allocateFreePort, releasePort, resetAllocator } from "./port-allocator.js";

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
      expect(await allocateFreePort(held, 4)).not.toBe(held);
    } finally {
      holder.close();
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
});
