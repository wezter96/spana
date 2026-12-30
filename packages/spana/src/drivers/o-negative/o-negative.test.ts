import { afterEach, describe, expect, it } from "bun:test";
import net from "node:net";
import fc from "fast-check";
import { Effect, Schema } from "effect";
import { isRecord } from "../../core/type-guards.js";
import {
  buildONegativeProfileReport,
  createONegativeDriver,
  extractDoubledTestIds,
  generateONegativeToken,
  mapKeyToONegative,
  ONegativeClient,
  ONegativeProtocolError,
  parseONegativeTree,
  type ONegativeEyeSeen,
} from "./index.js";

function startMockOnegServer(
  token: string,
  handler: (ask: Record<string, unknown>, count: number) => Record<string, unknown>,
) {
  const received: Array<Record<string, unknown>> = [];
  const server = net.createServer((socket) => {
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
        const reply = handler(decoded, received.length);
        socket.write(`${JSON.stringify(reply)}\n`);
        nl = buf.indexOf("\n");
      }
    });
  });

  return new Promise<{
    port: number;
    received: Array<Record<string, unknown>>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      resolve({
        port: addr.port,
        received,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("O-negative protocol v1 helpers", () => {
  it("generates CSPRNG tokens of at least 16 characters", () => {
    const a = generateONegativeToken();
    const b = generateONegativeToken();
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(b);
  });

  it("maps Spana/Playwright key chords to O-negative names and modifier bitmasks", () => {
    expect(mapKeyToONegative("Enter", "linux")).toEqual({ text: "enter", mods: 0 });
    expect(mapKeyToONegative("ArrowDown", "linux")).toEqual({ text: "down", mods: 0 });
    expect(mapKeyToONegative("Escape", "linux")).toEqual({ text: "escape", mods: 0 });
    expect(mapKeyToONegative("Control+k", "linux")).toEqual({ text: "k", mods: 1 });
    expect(mapKeyToONegative("Control+k", "macos")).toEqual({ text: "k", mods: 8 });
    expect(mapKeyToONegative("Meta+n", "macos")).toEqual({ text: "n", mods: 1 });
    expect(mapKeyToONegative("Shift+Enter", "linux")).toEqual({ text: "enter", mods: 2 });
    expect(mapKeyToONegative("Alt+Tab", "linux")).toEqual({ text: "tab", mods: 4 });
    expect(mapKeyToONegative("Control++", "linux")).toEqual({ text: "+", mods: 1 });
    expect(mapKeyToONegative("Shift++", "linux")).toEqual({ text: "+", mods: 2 });
    expect(mapKeyToONegative("++", "linux")).toEqual({ text: "+", mods: 0 });
  });

  it("reconstructs hierarchy and flags doubled test IDs", () => {
    const raw = JSON.stringify({
      ok: true,
      frame: 12,
      moves: false,
      w: 1280,
      h: 820,
      doubled: ["save"],
      nodes: [
        {
          name: "page",
          role: "scroll",
          text: "",
          value: "",
          x: 0,
          y: 0,
          w: 1280,
          h: 820,
          parent: -1,
          seen: true,
          on: true,
          focused: false,
          selected: false,
          checked: false,
        },
        {
          name: "save",
          role: "button",
          text: "Save",
          value: "",
          x: 10,
          y: 20,
          w: 80,
          h: 36,
          parent: 0,
          seen: true,
          on: true,
          focused: true,
          selected: false,
          checked: false,
        },
      ],
    });
    const root = parseONegativeTree(raw);
    expect(root.bounds).toEqual({ x: 0, y: 0, width: 1280, height: 820 });
    expect(root.attributes?.["onegDoubled"]).toBe("save");
    expect(extractDoubledTestIds(raw)).toEqual(["save"]);
    expect(root.children).toHaveLength(1);
    const page = root.children?.[0];
    expect(page?.id).toBe("page");
    expect(page?.children).toHaveLength(1);
    const btn = page?.children?.[0];
    expect(btn?.id).toBe("save");
    expect(btn?.text).toBe("Save");
    expect(btn?.clickable).toBe(true);
    expect(btn?.focused).toBe(true);
  });

  it("parseONegativeTree never throws on arbitrary/cyclic parent indices (law test)", () => {
    const leafArb = fc.record({
      name: fc.string({ maxLength: 12 }),
      role: fc.constantFrom("box", "button", "field", "text", "scroll", "list", "switch"),
      text: fc.string({ maxLength: 20 }),
      value: fc.string({ maxLength: 10 }),
      x: fc.float({ noNaN: true, noDefaultInfinity: true }),
      y: fc.float({ noNaN: true, noDefaultInfinity: true }),
      w: fc.float({ noNaN: true, noDefaultInfinity: true }),
      h: fc.float({ noNaN: true, noDefaultInfinity: true }),
      parent: fc.integer({ min: -5, max: 20 }),
      seen: fc.boolean(),
      on: fc.boolean(),
      focused: fc.boolean(),
      selected: fc.boolean(),
      checked: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(leafArb, { maxLength: 25 }), (nodes) => {
        const raw = JSON.stringify({
          ok: true,
          frame: 1,
          moves: false,
          w: 800,
          h: 600,
          doubled: [],
          nodes,
        });
        const root = parseONegativeTree(raw);
        let visited = 0;
        const stack = [root];
        while (stack.length > 0) {
          const cur = stack.pop();
          if (!cur) continue;
          visited++;
          if (cur.children) stack.push(...cur.children);
        }
        // Acyclic guarantee: every node appears at most once plus synthetic root.
        expect(visited).toBe(nodes.length + 1);
      }),
      { numRuns: 50 },
    );
  });

  it("converts O-negative EyeSeen pictures telemetry into ProfileReport", () => {
    const seen: ONegativeEyeSeen = {
      ok: true,
      now: 10_000_000_000,
      frame: 42,
      since: 0,
      more: false,
      shots: [
        {
          n: 1,
          frame: 40,
          at: 1_000_000_000,
          kind: "rebuild:msg",
          message: 500_000,
          draw: 1_000_000,
          layout: 400_000,
          paint: 600_000,
          hand: 1_500_000,
          rest: 200_000,
          all: 4_200_000,
          messages: 1,
          draws: 1,
          steps: 1,
          views: 120,
          texts: 10,
          measured: 2,
          hits: 4,
          misses: 1,
          images: 2,
          uploads: 0,
          upload_bytes: 0,
          new: 1,
          gone: 0,
          changed: 2,
          moved: 0,
          what: ["changed btn"],
          why: ["Tap"],
        },
        {
          n: 2,
          frame: 42,
          at: 2_000_000_000,
          kind: "paint",
          message: 200_000,
          draw: 0,
          layout: 0,
          paint: 1_000_000,
          hand: 18_000_000,
          rest: 300_000,
          all: 19_500_000,
          messages: 0,
          draws: 0,
          steps: 1,
          views: 120,
          texts: 0,
          measured: 0,
          hits: 0,
          misses: 0,
          images: 2,
          uploads: 0,
          upload_bytes: 0,
          new: 0,
          gone: 0,
          changed: 0,
          moved: 0,
          what: [],
          why: [],
        },
      ],
      heard: [],
      held: { pictures: 12, bytes: 4 * 1024 * 1024, limit: 220 * 1024 * 1024 },
      model: "ready",
    };
    const report = buildONegativeProfileReport(seen, "linux", 100, 500);
    expect(report.source).toBe("o-negative");
    expect(report.frames?.total).toBe(2);
    expect(report.frames?.janky).toBe(1);
    expect(report.frames?.p50Ms).toBe(4.2);
    expect(report.frames?.p95Ms).toBe(19.5);
    expect(report.memory?.rssMb).toBe(4);
    expect(report.phaseAverages?.handMs).toBe(9.75);
    expect(report.modelTrace).toBe("ready");
  });
});

describe("ONegativeClient & createONegativeDriver over persistent TCP", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("speaks protocol v1 commands and surfaces ONegativeProtocolError", async () => {
    const token = generateONegativeToken();
    const server = await startMockOnegServer(token, (req) => {
      const ask = typeof req["ask"] === "string" ? req["ask"] : "";
      if (ask === "tree") {
        return {
          ok: true,
          frame: 5,
          moves: false,
          w: 1000,
          h: 700,
          doubled: [],
          nodes: [
            {
              name: "submit",
              role: "button",
              text: "Submit",
              value: "",
              x: 40,
              y: 50,
              w: 100,
              h: 40,
              parent: -1,
              seen: true,
              on: true,
              focused: false,
              selected: false,
              checked: false,
            },
          ],
        };
      }
      if (ask === "tap" && req["name"] === "missing") {
        return { ok: false, why: "nothing on the screen is called 'missing'", names: ["submit"] };
      }
      if (ask === "pictures") {
        return {
          ok: true,
          now: 500,
          frame: 5,
          since: 0,
          more: false,
          shots: [],
          heard: [],
          held: { pictures: 0, bytes: 0, limit: 1024 },
          model: "",
        };
      }
      return { ok: true, v: 1, frame: 5, used: true, x: 0, y: 0 };
    });
    cleanups.push(server.close);

    const client = new ONegativeClient({ port: server.port, token });
    cleanups.push(async () => client.close());

    await client.waitUntilReady(2000);
    await client.tap({ name: "submit", times: 1 });
    await client.type("hello");
    await client.clear();
    await client.key("k", 1);
    await client.reach("footer", 1000);
    await client.dark(true);
    await client.sight({ contrast: true, bold: false });
    await client.idle(1000);
    await client.reset(1000);

    let missingErr: unknown;
    try {
      await client.tap({ name: "missing" });
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(ONegativeProtocolError);

    const driver = await Effect.runPromise(
      createONegativeDriver({
        platform: "linux",
        remotePort: server.port,
        remoteToken: token,
      }),
    );
    await Effect.runPromise(driver.launchApp("test"));
    const el = await Effect.runPromise(driver.findNativeElement!({ testID: "submit" }));
    expect(el?.id).toBe("submit");
    expect(await Effect.runPromise(driver.scrollToElement!({ testID: "submit" }, 1000))).toBe(true);
    await Effect.runPromise(driver.waitForNativeIdle!(1000));
    await Effect.runPromise(driver.setEmulation!({ colorScheme: "dark" }));
    await Effect.runPromise(driver.setAccessibilitySight!({ contrast: true }));
    await Effect.runPromise(driver.beginFlow!("flow-2"));
    const prof = await Effect.runPromise(driver.getNativeFrameProfile!());
    const profSchema = Schema.Struct({ source: Schema.String });
    expect(Schema.decodeUnknownSync(profSchema)(prof).source).toBe("o-negative");
    await Effect.runPromise(driver.killApp("test"));

    const asks = server.received.map((r) => r["ask"]);
    expect(asks).toContain("hello");
    expect(asks).toContain("reach");
    expect(asks).toContain("reset");
    expect(asks).toContain("dark");
    expect(asks).toContain("sight");
    expect(asks).toContain("pictures");
  });

  it("runBatch sends direct tap without tree dumps and coalesces consecutive assertions", async () => {
    const token = generateONegativeToken();
    const server = await startMockOnegServer(token, (req) => {
      if (req["ask"] === "tree") {
        return {
          ok: true,
          frame: 2,
          moves: false,
          w: 1280,
          h: 800,
          doubled: [],
          nodes: [
            {
              name: "page",
              role: "scroll",
              text: "",
              value: "",
              x: 0,
              y: 0,
              w: 1280,
              h: 800,
              parent: -1,
              seen: true,
              on: true,
              focused: false,
              selected: false,
              checked: false,
            },
            {
              name: "badge",
              role: "text",
              text: "Ready",
              value: "",
              x: 10,
              y: 10,
              w: 80,
              h: 20,
              parent: 0,
              seen: true,
              on: true,
              focused: false,
              selected: false,
              checked: false,
            },
            {
              name: "save",
              role: "button",
              text: "Save",
              value: "",
              x: 100,
              y: 10,
              w: 80,
              h: 30,
              parent: 0,
              seen: true,
              on: true,
              focused: false,
              selected: false,
              checked: false,
            },
          ],
        };
      }
      return { ok: true, v: 1, frame: 2, used: true, x: 0, y: 0 };
    });
    cleanups.push(server.close);

    const driver = await Effect.runPromise(
      createONegativeDriver({
        platform: "linux",
        remotePort: server.port,
        remoteToken: token,
      }),
    );
    await Effect.runPromise(driver.launchApp("batch-test"));
    const res = await Effect.runPromise(
      driver.runBatch!([
        { op: "tap", selector: { testID: "save" } },
        { op: "expectVisible", selector: { testID: "badge" } },
        { op: "expectText", selector: { testID: "badge" }, text: "Ready", exact: true },
        { op: "expectEnabled", selector: { testID: "save" } },
      ]),
    );
    await Effect.runPromise(driver.killApp("batch-test"));

    expect(res.ok).toBe(true);
    expect(res.steps).toHaveLength(4);
    const treeCount = server.received.filter((r) => r["ask"] === "tree").length;
    const tapCount = server.received.filter((r) => r["ask"] === "tap").length;
    expect(tapCount).toBe(1);
    expect(treeCount).toBe(1);
  });
});
