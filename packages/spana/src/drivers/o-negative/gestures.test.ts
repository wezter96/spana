import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { Effect } from "effect";
import { isRecord } from "../../core/type-guards.js";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createONegativeDriver, generateONegativeToken } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function connectedDriver() {
  const token = generateONegativeToken();
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const decoded: unknown = JSON.parse(line);
        if (!isRecord(decoded) || decoded["token"] !== token || decoded["v"] !== 1) {
          socket.destroy();
          return;
        }
        received.push(decoded);
        socket.write(`${JSON.stringify({ ok: true, v: 1, frame: 1, used: true, x: 0, y: 0 })}\n`);
        nl = buf.indexOf("\n");
      }
    });
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      resolve(addr.port);
    });
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const driver = await Effect.runPromise(
    createONegativeDriver({ platform: "linux", remotePort: port, remoteToken: token }),
  );
  await Effect.runPromise(driver.waitForNativeIdle!(100));
  received.length = 0;
  return { driver, received };
}

describe("O-negative driver gesture validation", () => {
  test("rejects non-finite gesture input before protocol traffic", async () => {
    const { driver, received } = await connectedDriver();

    expect(await rejectionOf(Effect.runPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(
      await rejectionOf(Effect.runPromise(driver.doubleTapAtCoordinate(10, Infinity))),
    ).toContain("finite");
    expect(
      await rejectionOf(Effect.runPromise(driver.longPressAtCoordinate(10, 20, Number.NaN))),
    ).toContain("finite");
    expect(await rejectionOf(Effect.runPromise(driver.swipe(10, 20, Infinity, 40, 100)))).toContain(
      "finite",
    );
    expect(await rejectionOf(Effect.runPromise(driver.swipe(10, 20, 30, 40, Infinity)))).toContain(
      "finite",
    );
    expect(received).toEqual([]);
  });
});
