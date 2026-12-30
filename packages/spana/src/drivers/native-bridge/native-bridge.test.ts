import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { createInterface } from "node:readline";
import { Effect } from "effect";
import { isRecord } from "../../core/type-guards.js";
import { parseNativeBridgeTree } from "./driver.js";
import { createNativeBridgeDriver, generateNativeBridgeToken } from "./index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function startMockNativeBridge(token: string) {
  const received: string[] = [];
  const server: Server = createServer((socket) => {
    const rl = createInterface({ input: socket });
    rl.on("line", (line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) return;
      const op = typeof parsed["op"] === "string" ? parsed["op"] : "";
      received.push(op);
      const id = parsed["id"];
      if (op === "hello") {
        const ok = parsed["token"] === token;
        socket.write(`${JSON.stringify({ id, ok, v: 1 })}\n`);
      } else if (op === "tree") {
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            screen: { w: 390, h: 844 },
            root: {
              id: "root",
              visible: true,
              bounds: { x: 0, y: 0, width: 390, height: 844 },
              children: [
                {
                  id: "title",
                  text: "Home",
                  visible: true,
                  enabled: true,
                  clickable: false,
                  bounds: { x: 10, y: 20, width: 100, height: 24 },
                },
              ],
            },
          })}\n`,
        );
      } else if (op === "batch") {
        const ops = Array.isArray(parsed["ops"]) ? parsed["ops"] : [];
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            steps: ops.map((sub) => ({
              command: isRecord(sub) && typeof sub["op"] === "string" ? sub["op"] : "op",
              status: "passed",
              durationMs: 0.1,
            })),
          })}\n`,
        );
      } else {
        socket.write(`${JSON.stringify({ id, ok: true })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  return {
    port: addr.port,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("native-bridge driver", () => {
  test("speaks authenticated NDJSON protocol v1 with 1-RTT batch", async () => {
    const token = generateNativeBridgeToken();
    const server = await startMockNativeBridge(token);
    cleanups.push(server.close);

    const driver = await Effect.runPromise(
      createNativeBridgeDriver({ platform: "ios", port: server.port, token }),
    );
    await Effect.runPromise(driver.launchApp("com.example.ios"));
    const raw = await Effect.runPromise(driver.dumpHierarchy);
    expect(raw).toContain("Home");
    const batch = await Effect.runPromise(
      driver.runBatch!([
        { op: "tap", selector: { testID: "save" } },
        { op: "expectText", selector: { testID: "title" }, text: "Home", exact: true },
      ]),
    );
    expect(batch.ok).toBe(true);
    expect(batch.steps).toHaveLength(2);
    await Effect.runPromise(driver.beginFlow!("flow-1"));
    await Effect.runPromise(driver.beginFlow!("next"));
    await Effect.runPromise(driver.killApp("com.example.ios"));

    expect(server.received).toContain("hello");
    expect(server.received).toContain("tree");
    expect(server.received).toContain("batch");
    expect(server.received).toContain("reset");
  });
});

describe("parseNativeBridgeTree adversarial input", () => {
  test("converts pathologically deep trees without recursive stack overflow", () => {
    const depth = 20_000;
    let node = '{"id":"leaf","bounds":{"x":0,"y":0,"width":1,"height":1}}';
    for (let i = 0; i < depth; i++) node = `{"id":"group","children":[${node}]}`;

    const root = parseNativeBridgeTree(node);
    let element = root;
    let seen = 0;
    while (element.children?.[0]) {
      element = element.children[0];
      seen++;
    }
    expect(seen).toBe(depth);
    expect(element.id).toBe("leaf");
  });

  test("sanitizes overflowing and negative bounds instead of emitting invalid geometry", () => {
    const root = parseNativeBridgeTree(
      '{"bounds":{"x":1e999,"y":-20,"width":1e999,"height":-10},"children":[{"bounds":{"x":0,"y":0,"width":10,"height":10}}]}',
    );

    expect(root.bounds).toEqual({ x: 0, y: -20, width: 0, height: 0 });
    expect(root.children?.[0]?.bounds).toEqual({ x: 0, y: 0, width: 10, height: 10 });
  });
});
