import { describe, expect, test, beforeEach } from "bun:test";
import { createServer } from "node:net";
import { allocateFreePort, allocatePort, releasePort, resetAllocator } from "./port-allocator.js";

describe("port allocator", () => {
  beforeEach(() => {
    resetAllocator();
  });

  test("allocates sequential ports from base", () => {
    expect(allocatePort(8200)).toBe(8200);
    expect(allocatePort(8200)).toBe(8201);
    expect(allocatePort(8200)).toBe(8202);
  });

  test("different bases allocate independently", () => {
    expect(allocatePort(8200)).toBe(8200);
    expect(allocatePort(8100)).toBe(8100);
    expect(allocatePort(8200)).toBe(8201);
  });

  test("released ports are reused", () => {
    const p1 = allocatePort(8200);
    allocatePort(8200); // allocate second port
    releasePort(p1);
    expect(allocatePort(8200)).toBe(p1);
  });

  test("skips ports already in use", () => {
    allocatePort(8200); // 8200
    allocatePort(8200); // 8201
    releasePort(8200);
    expect(allocatePort(8200)).toBe(8200);
  });
});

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

  test("parallel callers in one process never get the same port", async () => {
    const ports = await Promise.all(Array.from({ length: 6 }, () => allocateFreePort(18_200)));
    expect(new Set(ports).size).toBe(6);
  });
});
