import { runEffectPromise } from "../../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentSimStatusOutput } from "../../device/discover.js";
import {
  createAgentSimDriver,
  readAgentSimScreenInfo,
  SimHidSocketClient,
  uprightToPanelRatio,
} from "./index.js";

let tempDir: string;
let socketPath: string;
let server: Server;
const receivedLines: string[] = [];
const lineWaiters: Array<{ predicate: (line: string) => boolean; resolve: () => void }> = [];

function waitForLine(predicate: (line: string) => boolean): Promise<void> {
  if (receivedLines.some(predicate)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    lineWaiters.push({ predicate, resolve });
  });
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "spana-simhid-test-"));
  socketPath = join(tempDir, "simhid.sock");
  server = createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        receivedLines.push(line);
        for (let i = lineWaiters.length - 1; i >= 0; i--) {
          const candidate = lineWaiters[i];
          if (candidate?.predicate(line)) {
            lineWaiters.splice(i, 1);
            candidate.resolve();
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tempDir, { recursive: true, force: true });
});

describe("SimHidSocketClient", () => {
  test("reads exact logical screen dimensions and device name from x86Sim sim.env", () => {
    const dataDir = join(tempDir, "x86sim-data");
    const devDir = join(dataDir, "var", "device-a64-p");
    mkdirSync(devDir, { recursive: true });
    writeFileSync(
      join(devDir, "sim.env"),
      [
        "SIMULATOR_DEVICE_NAME=iPhone 17 Pro",
        "SIMULATOR_MAINSCREEN_WIDTH=804",
        "SIMULATOR_MAINSCREEN_HEIGHT=1748",
        "SIMULATOR_MAINSCREEN_SCALE=2",
      ].join("\n"),
      "utf8",
    );

    expect(readAgentSimScreenInfo("p", dataDir)).toEqual({
      width: 402,
      height: 874,
      scale: 2,
      deviceName: "iPhone 17 Pro",
    });
  });

  test("parseAgentSimStatusOutput discovers running pool phones and skips stopped/saved snapshots", () => {
    const out = [
      "p\tstopped\tiPhone18,1",
      "pool1\trunning\tiPhone18,1",
      "pool2\trunning\tiPhone18,1",
      "snap-clean\tsaved (snapshot-phone)\tiPhone18,1",
    ].join("\n");
    expect(parseAgentSimStatusOutput(out)).toEqual([
      {
        platform: "ios",
        id: "pool1",
        name: "pool1 (iPhone18,1, agent-sim)",
        type: "simulator",
        state: "Booted",
      },
      {
        platform: "ios",
        id: "pool2",
        name: "pool2 (iPhone18,1, agent-sim)",
        type: "simulator",
        state: "Booted",
      },
    ]);
  });

  test("maps upright coordinates to physical panel ratios across orientations", () => {
    expect(uprightToPanelRatio(200, 400, 400, 800, "portrait")).toEqual([0.5, 0.5]);
    expect(uprightToPanelRatio(0, 0, 400, 800, "landscapeLeft")).toEqual([1, 0]);
    expect(uprightToPanelRatio(0, 0, 400, 800, "landscapeRight")).toEqual([0, 1]);
    expect(uprightToPanelRatio(100, 200, 400, 800, "portraitUpsideDown")).toEqual([0.75, 0.75]);
  });

  test("streams touch, swipe, pinch, and button commands over a real Unix socket", async () => {
    receivedLines.length = 0;
    const client = new SimHidSocketClient(socketPath);
    try {
      await client.tap(200, 400, 400, 800, { holdMs: 80 });
      await client.swipe(200, 600, 200, 200, 60, 400, 800);
      await client.pinch(200, 400, 100, 20, 60, 400, 800);
      await client.pressButton("home");
      await waitForLine((l) => l === "button home up");
    } finally {
      client.close();
    }

    expect(receivedLines[0]).toBe("touch down 0.50000 0.50000 none");
    expect(receivedLines[1]).toBe("touch up 0.50000 0.50000");
    expect(receivedLines.some((l) => l.startsWith("touch move "))).toBe(true);
    expect(receivedLines.some((l) => l.startsWith("touch2 down "))).toBe(true);
    expect(receivedLines.some((l) => l.startsWith("touch2 up "))).toBe(true);
    expect(receivedLines).toContain("button home down");
    expect(receivedLines).toContain("button home up");
  });

  test("rejects non-finite gesture input before writing to simhid.sock", async () => {
    receivedLines.length = 0;
    const client = new SimHidSocketClient(socketPath);
    try {
      expect(await rejectionOf(client.tap(Number.NaN, 400, 400, 800))).toContain("finite");
      expect(await rejectionOf(client.tap(200, Infinity, 400, 800))).toContain("finite");
      expect(await rejectionOf(client.tap(200, 400, 0, 800))).toContain("positive");
      expect(await rejectionOf(client.swipe(200, 600, 200, Number.NaN, 60, 400, 800))).toContain(
        "finite",
      );
      expect(await rejectionOf(client.swipe(200, 600, 200, 200, Infinity, 400, 800))).toContain(
        "finite",
      );
      expect(await rejectionOf(client.pinch(200, 400, Number.NaN, 20, 60, 400, 800))).toContain(
        "finite",
      );
      expect(receivedLines).toEqual([]);
    } finally {
      client.close();
    }
  });

  test("agent-sim driver routes taps directly to simhid.sock without invoking the CLI", async () => {
    receivedLines.length = 0;
    const cliCalls: string[][] = [];
    const driver = await runEffectPromise(
      createAgentSimDriver("com.example.app", {
        simHidSocketPath: socketPath,
        defaultScreenSize: { width: 400, height: 800 },
        runner: async (args) => {
          cliCalls.push(args);
          return "";
        },
      }),
    );

    await runEffectPromise(driver.tapAtCoordinate(100, 200));
    await waitForLine((l) => l === "touch up 0.25000 0.25000");
    await runEffectPromise(driver.killApp(""));

    expect(cliCalls).toHaveLength(0);
    expect(receivedLines).toContain("touch down 0.25000 0.25000 none");
    expect(receivedLines).toContain("touch up 0.25000 0.25000");
  });
});
