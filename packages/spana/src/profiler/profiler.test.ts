import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createContext, runInContext } from "node:vm";
import { createPromiseExpect } from "../api/expect.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Element } from "../schemas/element.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  assertProfileBudget,
  buildXctraceExportArgs,
  buildXctraceRecordArgs,
  createAndroidProfiler,
  createHermesProfiler,
  createIosProfiler,
  discoverHermesTarget,
  parseAndroidGfxInfoFramestats,
  parseAndroidMemInfo,
  parseXctraceExportXml,
  waitForReactNativeIdle,
  type ProfileReport,
} from "./index.js";

// --- Mock Hermes inspector: Metro's /json/list plus a CDP socket that runs Runtime.evaluate in a vm.

// No `import type … from "bun"`: it changes how Bun types resolve for the whole lint program.
let server: ReturnType<typeof Bun.serve>;
let metroUrl = "";
const calls: string[] = [];
let resolveFetch: Array<() => void> = [];
const imExports = {
  default: { createInteractionHandle: () => 0, clearInteractionHandle: (_h: number) => {} },
};
let nextHandle = 1;
imExports.default.createInteractionHandle = () => nextHandle++;
let heapUsed: unknown = 32 * 1024 * 1024;
let failHeapUsage = false;
let malformedInspectorFrames = false;
let closeInspectorOnOpen = false;
const app = createContext({
  setTimeout,
  clearTimeout,
  fetch: () =>
    new Promise<void>((resolve) => {
      resolveFetch.push(resolve);
    }),
  __r: {
    getModules: () =>
      new Map([[42, { isInitialized: true, publicModule: { exports: imExports } }]]),
  },
});
const inApp = (code: string): unknown => runInContext(code, app);

const cpuProfile = {
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", url: "" } },
    { id: 2, callFrame: { functionName: "renderList", url: "index.bundle" } },
    { id: 3, callFrame: { functionName: "(idle)", url: "" } },
    { id: 4, callFrame: { functionName: "", url: "index.bundle" } },
  ],
  samples: [2, 2, 3, 4, 2],
  timeDeltas: [0, 1000, 2000, 500, 1500],
};

function answer(ws: { send(data: string): unknown }, raw: string) {
  if (malformedInspectorFrames) ws.send("not json");
  const msg: { id: number; method: string; params: { expression?: string } } = JSON.parse(raw);
  calls.push(msg.method);
  let result: unknown = {};
  if (msg.method === "Profiler.stop") result = { profile: cpuProfile };
  if (msg.method === "Runtime.getHeapUsage") {
    if (failHeapUsage) {
      ws.send(JSON.stringify({ id: msg.id, error: { message: "heap unavailable" } }));
      return;
    }
    result = { usedSize: heapUsed, totalSize: 64 * 1024 * 1024 };
  }
  if (msg.method === "Runtime.evaluate") {
    result = { result: { type: "string", value: inApp(msg.params.expression ?? "") } };
  }
  ws.send(JSON.stringify({ id: msg.id, result }));
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/json/list") {
        return Response.json([
          { id: "old", title: "JSC", webSocketDebuggerUrl: "ws://127.0.0.1:1/nope" },
          {
            id: "page1",
            title: "React Native",
            vm: "Hermes",
            reactNative: { logicalDeviceId: "d1" },
            webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/inspector/debug`,
          },
        ]);
      }
      if (srv.upgrade(req, { data: undefined })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open: (ws) => {
        if (closeInspectorOnOpen) ws.close();
      },
      message: (ws, data) => answer(ws, String(data)),
    },
  });
  metroUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

describe("Hermes", () => {
  test("starts and stops the CPU profiler and aggregates sample hotspots", async () => {
    calls.length = 0;
    const profiler = createHermesProfiler({ metroUrl });
    await profiler.start();
    const report = await profiler.stop();
    expect(calls).toEqual([
      "Profiler.enable",
      "Profiler.start",
      "Profiler.stop",
      "Runtime.getHeapUsage",
    ]);
    expect(report.source).toBe("hermes");
    // Sample i lasts timeDeltas[i + 1] µs; (root) and (idle) are not JS work.
    expect(report.cpu?.totalCpuMs).toBe(4.5);
    expect(report.cpu?.topFunctions).toEqual([
      { functionName: "renderList", url: "index.bundle", selfTimeMs: 3, hitCount: 3 },
      { functionName: "(anonymous)", url: "index.bundle", selfTimeMs: 1.5, hitCount: 1 },
    ]);
    expect(report.memory?.jsHeapMb).toBe(32);
  });

  test("discovers the Hermes target with trailing endpoint slashes", async () => {
    const wsUrl = await discoverHermesTarget(`${metroUrl}/`);
    expect(wsUrl).toContain("/inspector/debug");
  });

  test("rejects invalid hotspot limits before connecting", () => {
    for (const topFunctions of [-1, 1.5, Number.NaN, Infinity]) {
      expect(() => createHermesProfiler({ metroUrl, topFunctions })).toThrow(RangeError);
    }
    expect(() => createHermesProfiler({ metroUrl, topFunctions: 0 })).not.toThrow();
  });

  test("a stalled inspector handshake rejects on the connection timeout", async () => {
    closeInspectorOnOpen = true;
    jest.useFakeTimers();
    try {
      const wsUrl = `ws://127.0.0.1:${new URL(metroUrl).port}/inspector/debug`;
      const profiler = createHermesProfiler({ webSocketUrl: wsUrl });
      const started = rejectionOf(profiler.start());
      jest.advanceTimersByTime(10_000);
      expect(await started).toBe(`Could not connect to ${wsUrl}: timed out after 10000 ms`);
    } finally {
      jest.useRealTimers();
      closeInspectorOnOpen = false;
    }
  });

  test("ignores malformed inspector frames while preserving valid replies", async () => {
    malformedInspectorFrames = true;
    try {
      const profiler = createHermesProfiler({ metroUrl });
      await profiler.start();
      const report = await profiler.stop();
      expect(report.source).toBe("hermes");
    } finally {
      malformedInspectorFrames = false;
    }
  });

  test("drops negative heap sizes and reports heap command failures as warnings", async () => {
    heapUsed = -1;
    failHeapUsage = false;
    try {
      const profiler = createHermesProfiler({ metroUrl });
      await profiler.start();
      const negative = await profiler.stop();
      expect(negative.memory).toBeUndefined();
      expect(negative.warnings).toBeUndefined();
    } finally {
      heapUsed = 32 * 1024 * 1024;
    }

    failHeapUsage = true;
    try {
      const profiler = createHermesProfiler({ metroUrl });
      await profiler.start();
      const failed = await profiler.stop();
      expect(failed.memory).toBeUndefined();
      expect(failed.warnings).toEqual(["Runtime.getHeapUsage failed: Error: heap unavailable"]);
    } finally {
      failHeapUsage = false;
    }
  });

  test("waitForReactNativeIdle formats every busy resource exactly", async () => {
    const snapshot = (overrides: Record<string, unknown>) => async () => ({
      timers: 0,
      frames: 0,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: 0,
      ...overrides,
    });
    const cases: Array<[Record<string, unknown>, number | undefined, string]> = [
      [{ fetches: 1 }, undefined, "1 in-flight fetch request"],
      [{ xhrs: 2 }, undefined, "2 in-flight XMLHttpRequests"],
      [{ interactions: 1 }, undefined, "1 InteractionManager handle"],
      [{ timers: 2 }, 7, "2 pending timers (< 7 ms)"],
      [{ frames: 1 }, undefined, "1 requestAnimationFrame callback"],
      [{}, undefined, "the JS thread kept waking up (last activity 0 ms ago)"],
      [
        { interactionManager: false },
        undefined,
        "the JS thread kept waking up (last activity 0 ms ago), InteractionManager not reachable, its handles were not counted",
      ],
    ];
    for (const [overrides, timerThresholdMs, detail] of cases) {
      const error = await rejectionOf(
        waitForReactNativeIdle({
          evaluate: snapshot(overrides),
          timeoutMs: 0,
          ...(timerThresholdMs === undefined ? {} : { timerThresholdMs }),
        }),
      );
      expect(error).toBe(`JS thread was not idle after 0 ms: ${detail}`);
    }
  });

  test("waitForReactNativeIdle waits for pending fetches and InteractionManager handles", async () => {
    // First call installs the monitor in the app.
    await waitForReactNativeIdle({ metroUrl, stableMs: 10, timeoutMs: 2000 });
    inApp(
      "globalThis.req = fetch('/api'); globalThis.h = __r.getModules().get(42).publicModule.exports.default.createInteractionHandle();",
    );
    let released = false;
    setTimeout(() => {
      released = true;
      for (const r of resolveFetch) r();
      resolveFetch = [];
      inApp("__r.getModules().get(42).publicModule.exports.default.clearInteractionHandle(h)");
    }, 150);
    await waitForReactNativeIdle({ metroUrl, stableMs: 30, timeoutMs: 3000 });
    expect(released).toBe(true);
  });

  test("waitForReactNativeIdle times out with what stayed busy", async () => {
    inApp(
      "fetch('/a'); fetch('/b'); __r.getModules().get(42).publicModule.exports.default.createInteractionHandle(); globalThis.long = setTimeout(() => {}, 100000)",
    );
    const error = await rejectionOf(waitForReactNativeIdle({ metroUrl, timeoutMs: 120 }));
    expect(error).toContain(
      "JS thread was not idle after 120 ms: 2 in-flight fetch requests, 1 InteractionManager handle",
    );
    // The long timer is above the 1500 ms threshold, so it does not count.
    expect(error).not.toContain("timer");
    inApp("globalThis.short = setTimeout(() => {}, 1000)");
    expect(await rejectionOf(waitForReactNativeIdle({ metroUrl, timeoutMs: 1 }))).toContain(
      "1 pending timer (< 1500 ms)",
    );
    inApp("clearTimeout(long); clearTimeout(short)");
  });

  test("waitForReactNativeIdle names the missing InteractionManager", async () => {
    const page = createContext({ setTimeout, clearTimeout });
    const evaluate = async (expression: string) => runInContext(expression, page);
    await waitForReactNativeIdle({ evaluate, stableMs: 5 });
    runInContext("setTimeout(() => {}, 1000)", page);
    const error = await rejectionOf(waitForReactNativeIdle({ evaluate, timeoutMs: 20 }));
    expect(error).toContain("InteractionManager not reachable");
  });

  test("waitForReactNativeIdle rejects malformed monitor counters fail-closed", async () => {
    const snapshot = (timers: unknown, frames = 0) => ({
      timers,
      frames,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: 100,
    });
    const negative = async () => snapshot(-1, 1);
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate: negative }))).toContain(
      "Unexpected idle monitor timers",
    );
    const infinite = async () => snapshot(Number.POSITIVE_INFINITY);
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate: infinite }))).toContain(
      "Unexpected idle monitor timers",
    );
    const serializedNull = async () => snapshot(null);
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate: serializedNull }))).toContain(
      "Unexpected idle monitor timers",
    );
    const fractional = async () => snapshot(0.5);
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate: fractional }))).toContain(
      "Unexpected idle monitor timers",
    );
    const missingTimers = async () => {
      const value = snapshot(0);
      Reflect.deleteProperty(value, "timers");
      return value;
    };
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate: missingTimers }))).toContain(
      "Unexpected idle monitor timers",
    );
  });

  test("waitForReactNativeIdle treats a backward page-clock sample as still busy", async () => {
    let idleCalls = 0;
    const evaluate = async () => ({
      timers: 0,
      frames: 0,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: idleCalls++ === 0 ? -1 : 100,
    });
    await waitForReactNativeIdle({ evaluate, stableMs: 50, timeoutMs: 500 });
    expect(idleCalls).toBeGreaterThan(1);
  });

  test("waitForReactNativeIdle rejects invalid timing options before polling", async () => {
    const evaluate = async () => ({
      timers: 0,
      frames: 0,
      fetches: 0,
      xhrs: 0,
      interactions: 0,
      interactionManager: true,
      idleForMs: 100,
    });
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate, timeoutMs: Number.NaN }))).toBe(
      "timeoutMs must be a non-negative finite number",
    );
    expect(await rejectionOf(waitForReactNativeIdle({ evaluate, stableMs: -1 }))).toBe(
      "stableMs must be a non-negative finite number",
    );
    expect(
      await rejectionOf(waitForReactNativeIdle({ evaluate, timerThresholdMs: Infinity })),
    ).toBe("timerThresholdMs must be a non-negative finite number");
  });

  describe("live V8 inspector", () => {
    let nodeChild: ReturnType<typeof spawn> | undefined;
    let liveWsUrl = "";
    let liveMetroUrl = "";

    beforeAll(async () => {
      nodeChild = spawn("node", ["--inspect=0", "-e", "setTimeout(() => {}, 60000);"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      liveWsUrl = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`No inspector URL: ${buf}`)), 5000);
        nodeChild?.stderr?.on("data", (chunk) => {
          buf += String(chunk);
          const match = /(ws:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(buf);
          if (match?.[1]) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
      });
      liveMetroUrl = `http://127.0.0.1:${new URL(liveWsUrl).port}`;
    });

    afterAll(() => {
      nodeChild?.kill("SIGKILL");
      nodeChild = undefined;
    });

    test("live V8 inspector CDP WebSocket parses CPU profile and waits for real timers", async () => {
      // Install monitor via real /json/list + CDP WebSocket.
      await waitForReactNativeIdle({ metroUrl: liveMetroUrl, stableMs: 10, timeoutMs: 3000 });

      const ws = new WebSocket(liveWsUrl);
      await new Promise<void>((resolve) =>
        ws.addEventListener("open", () => resolve(), { once: true }),
      );
      try {
        let nextId = 1;
        const evalRemote = (expression: string) =>
          new Promise<unknown>((resolve) => {
            const id = nextId++;
            const onMsg = (ev: MessageEvent) => {
              const msg: { id?: number; result?: unknown } = JSON.parse(String(ev.data));
              if (msg.id === id) {
                ws.removeEventListener("message", onMsg);
                resolve(msg.result);
              }
            };
            ws.addEventListener("message", onMsg);
            ws.send(
              JSON.stringify({
                id,
                method: "Runtime.evaluate",
                params: { expression, returnByValue: true },
              }),
            );
          });

        const started = Date.now();
        await evalRemote(
          `globalThis.__spanaLiveDone = false; setTimeout(() => { globalThis.__spanaLiveDone = true; }, 100); "ok"`,
        );
        await waitForReactNativeIdle({ metroUrl: liveMetroUrl, stableMs: 25, timeoutMs: 3000 });
        expect(Date.now() - started).toBeGreaterThanOrEqual(80);

        const doneCheck = await evalRemote("globalThis.__spanaLiveDone");
        expect(doneCheck).toEqual({ result: { type: "boolean", value: true } });

        // Real V8 CPU profile capture & parsing: run work directly and await its CDP response.
        const profiler = createHermesProfiler({ webSocketUrl: liveWsUrl });
        await profiler.start();
        await evalRemote(
          `(function spanaLiveBench() { let s = 0; for (let i = 0; i < 15000000; i++) s += Math.sqrt(i); return s; })()`,
        );
        const report = await profiler.stop();
        expect(report.source).toBe("hermes");
        expect(report.cpu?.totalCpuMs).toBeGreaterThan(0);
        expect(report.memory?.jsHeapMb).toBeGreaterThan(0);
        expect(report.cpu?.topFunctions?.length).toBeGreaterThan(0);
      } finally {
        ws.close();
      }
    });
  });
});

// --- Android

const COLS = [
  "Flags",
  "IntendedVsync",
  "Vsync",
  "HandleInputStart",
  "DrawStart",
  "FrameCompleted",
  "DequeueBufferDuration",
];
const MS = 1_000_000;
const row = (flags: number, start: number, end: number) => {
  const values: Record<string, number> = {
    Flags: flags,
    IntendedVsync: start,
    FrameCompleted: end,
  };
  return COLS.map((c) => values[c] ?? start + 1).join(",");
};
const BASE = 5_000_000_000;
const durations = [8, 10, 12, 20, 40];
const FRAMESTATS = [
  "Applications Graphics Acceleration Info:",
  "Total frames rendered: 999",
  "---PROFILEDATA---",
  `${COLS.join(",")},`,
  ...durations.map(
    (d, i) => `${row(0, BASE + i * 16.666667 * MS, BASE + i * 16.666667 * MS + d * MS)},`,
  ),
  // Flagged outlier and an unfinished frame are ignored.
  `${row(1, BASE, BASE + 500 * MS)},`,
  `${row(0, BASE, 0)},`,
  "---PROFILEDATA---",
  "View hierarchy:",
  "---PROFILEDATA---",
  // A second window, columns in another order.
  "FrameCompleted,Flags,IntendedVsync,",
  `${BASE + 104 * MS},0,${BASE + 100 * MS},`,
  "---PROFILEDATA---",
].join("\n");

const SUMMARY = `Stats since: 1234ns
Total frames rendered: 240
Janky frames: 12 (5.00%)
50th percentile: 7ms
90th percentile: 13ms
95th percentile: 19ms
99th percentile: 42ms`;

const MEMINFO_NEW = `App Summary
                       Pss(KB)                        Rss(KB)
           TOTAL PSS:    85346            TOTAL RSS:   157208       TOTAL SWAP PSS:      129`;
const MEMINFO_OLD = `                   Pss  Private  Private  SwapPss     Heap
                 Total    Dirty    Clean    Dirty     Size
        TOTAL    51200    40000     2000       12    30000`;

describe("Android", () => {
  test("parses framestats rows into exact frame metrics", () => {
    const frames = parseAndroidGfxInfoFramestats(FRAMESTATS);
    expect(frames).toMatchObject({
      total: 6,
      janky: 2,
      jankPercent: 33.33,
      p50Ms: 10,
      p90Ms: 40,
      p95Ms: 40,
      p99Ms: 40,
    });
    // 6 frames from the first IntendedVsync to the last FrameCompleted (4 × 16.67 + 40 ms).
    expect(frames?.fps).toBeCloseTo(6000 / 106.67, 1);
  });

  test("falls back to the summary lines, without inventing an fps", () => {
    expect(parseAndroidGfxInfoFramestats(SUMMARY)).toEqual({
      total: 240,
      janky: 12,
      jankPercent: 5,
      fps: 0,
      p50Ms: 7,
      p90Ms: 13,
      p95Ms: 19,
      p99Ms: 42,
    });
    expect(parseAndroidGfxInfoFramestats("nothing here")).toBeUndefined();
  });

  test("parses meminfo TOTAL RSS, then TOTAL PSS, then the legacy TOTAL row", () => {
    expect(parseAndroidMemInfo(MEMINFO_NEW)).toEqual({ rssMb: 153.52 });
    expect(parseAndroidMemInfo("TOTAL PSS:  2048 ")).toEqual({ rssMb: 2 });
    expect(parseAndroidMemInfo(MEMINFO_OLD)).toEqual({ rssMb: 50 });
    expect(parseAndroidMemInfo("   TOTAL:   4096   TOTAL SWAP PSS:  0")).toEqual({ rssMb: 4 });
    expect(parseAndroidMemInfo("")).toBeUndefined();
  });

  test("parses Android <=11 (14-col) and Android 12-16 (FrameTimelineVsyncId) framestats headers", () => {
    const legacyCols = [
      "Flags",
      "IntendedVsync",
      "Vsync",
      "OldestInputEvent",
      "NewestInputEvent",
      "HandleInputStart",
      "AnimationStart",
      "PerformTraversalsStart",
      "DrawStart",
      "SyncQueued",
      "SyncStart",
      "IssueDrawCommandsStart",
      "SwapBuffers",
      "FrameCompleted",
    ];
    const makeRow = (cols: string[], values: Record<string, number | string>) =>
      `${cols.map((c) => values[c] ?? 1).join(",")},`;
    const legacyOut = [
      "---PROFILEDATA---",
      `${legacyCols.join(",")},`,
      makeRow(legacyCols, {
        Flags: 0,
        IntendedVsync: 100 * MS,
        FrameCompleted: 110 * MS,
      }),
      makeRow(legacyCols, {
        Flags: 0,
        IntendedVsync: 116 * MS,
        FrameCompleted: 136 * MS,
      }),
      "---PROFILEDATA---",
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(legacyOut)).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      p50Ms: 10,
      p99Ms: 20,
    });

    const modernCols = [
      "Flags",
      "FrameTimelineVsyncId",
      "IntendedVsync",
      "Vsync",
      "InputEventId",
      "HandleInputStart",
      "AnimationStart",
      "PerformTraversalsStart",
      "DrawStart",
      "FrameDeadline",
      "FrameStartTime",
      "FrameInterval",
      "SyncQueued",
      "SyncStart",
      "IssueDrawCommandsStart",
      "SwapBuffers",
      "FrameCompleted",
      "DequeueBufferDuration",
      "QueueBufferDuration",
      "GpuCompleted",
      "SwapBuffersCompleted",
      "DisplayPresentTime",
      "CommandSubmissionCompleted",
    ];
    const modernOut = [
      "---PROFILEDATA---",
      `${modernCols.join(",")},`,
      makeRow(modernCols, {
        Flags: 0,
        FrameTimelineVsyncId: 9001,
        IntendedVsync: 200 * MS,
        FrameCompleted: 212 * MS,
      }),
      makeRow(modernCols, {
        Flags: 0,
        FrameTimelineVsyncId: 9002,
        IntendedVsync: 216 * MS,
        FrameCompleted: 241 * MS,
      }),
      // Unfinished frame with INT64_MAX sentinel timestamp must be skipped.
      makeRow(modernCols, {
        Flags: 0,
        FrameTimelineVsyncId: 9003,
        IntendedVsync: 232 * MS,
        FrameCompleted: "9223372036854775807",
      }),
      "---PROFILEDATA---",
    ].join("\n");
    expect(parseAndroidGfxInfoFramestats(modernOut)).toMatchObject({
      total: 2,
      janky: 1,
      jankPercent: 50,
      p50Ms: 12,
      p99Ms: 25,
    });
  });

  test("runs gfxinfo reset, Perfetto start/stop/pull and parses the results", async () => {
    const seen: string[] = [];
    let alive = 1;
    const exec = async (args: readonly string[]) => {
      const cmd = args.join(" ");
      seen.push(cmd);
      if (cmd.includes("perfetto --background")) return "4321\n";
      if (cmd.includes("kill -0") && alive-- <= 0) throw new Error("No such process");
      if (cmd.endsWith("framestats")) return FRAMESTATS;
      if (cmd.includes("meminfo")) return MEMINFO_NEW;
      return "";
    };
    const profiler = createAndroidProfiler({
      serial: "emulator-5554",
      packageName: "com.example.app",
      perfetto: true,
      outputPath: "/tmp/out.perfetto-trace",
      exec,
    });
    await profiler.start();
    const report = await profiler.stop();
    const devicePath = /-o (\S+)/.exec(seen[1] ?? "")?.[1] ?? "";
    expect(devicePath).toMatch(/^\/data\/misc\/perfetto-traces\/spana-\d+\.perfetto-trace$/);
    expect(seen).toEqual([
      "-s emulator-5554 shell dumpsys gfxinfo com.example.app reset",
      `-s emulator-5554 shell perfetto --background -o ${devicePath} -t 600s -a com.example.app sched freq gfx view am wm dalvik`,
      "-s emulator-5554 shell dumpsys gfxinfo com.example.app framestats",
      "-s emulator-5554 shell dumpsys meminfo com.example.app",
      "-s emulator-5554 shell kill -TERM 4321",
      "-s emulator-5554 shell kill -0 4321",
      "-s emulator-5554 shell kill -0 4321",
      `-s emulator-5554 pull ${devicePath} /tmp/out.perfetto-trace`,
      `-s emulator-5554 shell rm -f ${devicePath}`,
    ]);
    expect(report).toMatchObject({
      source: "perfetto",
      platform: "android",
      rawTracePath: "/tmp/out.perfetto-trace",
      memory: { rssMb: 153.52 },
    });
    expect(report.frames?.total).toBe(6);
  });

  test("a failed trace pull becomes a warning, not a lost report", async () => {
    const exec = async (args: readonly string[]) => {
      const cmd = args.join(" ");
      if (cmd.includes("perfetto --background")) return "77";
      if (cmd.includes("kill -0")) throw new Error("gone");
      if (cmd.includes(" pull ")) throw new Error("device offline");
      return cmd.endsWith("framestats") ? FRAMESTATS : "";
    };
    const profiler = createAndroidProfiler({
      serial: "s",
      packageName: "com.app",
      perfetto: true,
      exec,
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.frames?.total).toBe(6);
    expect(report.rawTracePath).toBeUndefined();
    expect(report.warnings?.join()).toContain(
      "could not pull the Perfetto trace: Error: device offline",
    );
  });

  test("rejects package names that would reach the device shell", () => {
    expect(() => createAndroidProfiler({ serial: "x", packageName: "com.app; rm -rf /" })).toThrow(
      "Invalid Android package name",
    );
  });
});

// --- iOS

const TIME_PROFILE_XML = `<?xml version="1.0"?>
<trace-query-result>
<node xpath='//trace-toc[1]/run[1]/data[1]/table[3]'><schema name="time-profile"><col><mnemonic>time</mnemonic></col></schema>
<row><sample-time id="1" fmt="00:00.001">1000000</sample-time><thread id="2" fmt="Main Thread"><tid id="3">259</tid></thread><weight id="4" fmt="1.00 ms">1000000</weight><backtrace id="5"><frame id="6" name="-[FeedView layoutSubviews]" addr="0x1"><binary id="7" name="App"/></frame><frame id="8" name="main" addr="0x2"><binary ref="7"/></frame></backtrace></row>
<row><sample-time id="9" fmt="00:00.002">2000000</sample-time><thread ref="2"/><weight ref="4"/><backtrace ref="5"/></row>
<row><sample-time id="10" fmt="00:00.003">3000000</sample-time><thread ref="2"/><weight id="11" fmt="2.00 ms">2000000</weight><backtrace id="12"><frame ref="8"/></backtrace></row>
<row><sample-time id="13" fmt="00:00.004">4000000</sample-time><thread ref="2"/><weight ref="4"/><backtrace id="14"><frame id="15" name="objc_msgSend &amp; co" addr="0x3"/><frame ref="6"/></backtrace></row>
</node></trace-query-result>`;

// Matches Xcode 26.4 Hitches.instrdst (`hitches-summary` + `hitches-lifetime-interval`)
// and CoreAnimation.instrdst (`coreanimation-lifetime-interval`) column mnemonics.
const HITCHES_XML = `<?xml version="1.0"?>
<trace-query-result>
<node><table schema="hitches-summary"/>
<row><start-time id="1">100000000</start-time><duration id="2" fmt="33 ms">33000000</duration></row>
<row><start-time id="3">300000000</start-time><duration ref="2"/></row>
</node>
<node><table schema="hitches-lifetime-interval"/>
${Array.from({ length: 10 }, (_, i) => `<row><start-time>${i * 16_000_000}</start-time><duration>${i === 4 ? 33_000_000 : 8_000_000}</duration></row>`).join("\n")}
</node>
<hitch-time-ratio fmt="5.2 ms/s">5.2</hitch-time-ratio>
</trace-query-result>`;

// Matches Xcode 26.4 Sampling.instrdst `time-profile` schema (`tagged-backtrace` / `kperf-bt`).
const TAGGED_BACKTRACE_TIME_PROFILE_XML = `<?xml version="1.0"?>
<trace-query-result>
<node><schema name="time-profile"><col><mnemonic>time</mnemonic></col><col><mnemonic>weight</mnemonic></col><col><mnemonic>stack</mnemonic></col></schema>
<row><sample-time id="1">1000000</sample-time><weight id="2">1000000</weight><tagged-backtrace id="3"><frame id="4" name="-[UITableView layoutSubviews]" addr="0x1001"/><frame id="5" name="main" addr="0x1002"/></tagged-backtrace></row>
<row><sample-time id="6">2000000</sample-time><weight ref="2"/><tagged-backtrace ref="3"/></row>
<row><sample-time id="7">3000000</sample-time><weight id="8">3000000</weight><kperf-bt id="9"><frame id="10" name="CFRunLoopRunSpecific" addr="0x2001"/></kperf-bt></row>
</node></trace-query-result>`;

describe("iOS Instruments", () => {
  test("builds xctrace record and export argv", () => {
    expect(
      buildXctraceRecordArgs({
        template: "Animation Hitches",
        udid: "ABC-123",
        attach: "MyApp",
        outputPath: "/tmp/a.trace",
        timeLimitMs: 1500,
      }),
    ).toEqual([
      "xctrace",
      "record",
      "--template",
      "Animation Hitches",
      "--device",
      "ABC-123",
      "--attach",
      "MyApp",
      "--output",
      "/tmp/a.trace",
      "--no-prompt",
      "--time-limit",
      "1500ms",
    ]);
    expect(buildXctraceExportArgs("/tmp/a.trace", "time-profile")).toEqual([
      "xctrace",
      "export",
      "--input",
      "/tmp/a.trace",
      "--xpath",
      '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]',
    ]);
    expect(() =>
      buildXctraceRecordArgs({
        template: uncheckedCast("Leaks"),
        udid: "u",
        attach: "a",
        outputPath: "o",
      }),
    ).toThrow("Unsupported Instruments template");
    expect(() =>
      buildXctraceRecordArgs({
        template: "Allocations",
        udid: "--all-processes",
        attach: "a",
        outputPath: "o",
      }),
    ).toThrow("Invalid xctrace device");
    expect(() => buildXctraceExportArgs("/tmp/a.trace", 'x"]|//*')).toThrow(
      "Invalid xctrace schema",
    );
  });

  test("parses Time Profiler rows, resolving id/ref deduplication and tagged-backtrace/kperf-bt", () => {
    const { cpu } = parseXctraceExportXml(TIME_PROFILE_XML);
    expect(cpu).toEqual({
      totalCpuMs: 5,
      topFunctions: [
        { functionName: "-[FeedView layoutSubviews]", selfTimeMs: 2, hitCount: 2 },
        { functionName: "main", selfTimeMs: 2, hitCount: 1 },
        { functionName: "objc_msgSend & co", selfTimeMs: 1, hitCount: 1 },
      ],
    });
    const tagged = parseXctraceExportXml(TAGGED_BACKTRACE_TIME_PROFILE_XML);
    expect(tagged.cpu).toEqual({
      totalCpuMs: 5,
      topFunctions: [
        { functionName: "CFRunLoopRunSpecific", selfTimeMs: 3, hitCount: 1 },
        { functionName: "-[UITableView layoutSubviews]", selfTimeMs: 2, hitCount: 2 },
      ],
    });
  });

  test("parses Animation Hitches into frame metrics", () => {
    const { frames } = parseXctraceExportXml(HITCHES_XML);
    expect(frames).toMatchObject({
      total: 10,
      janky: 2,
      jankPercent: 20,
      p50Ms: 8,
      p99Ms: 33,
      hitchTimeRatio: 5.2,
    });
    // 10 frames over 144 ms + 8 ms.
    expect(frames?.fps).toBeCloseTo(10_000 / 152, 1);
    expect(parseXctraceExportXml("<trace-query-result/>").warnings).toHaveLength(1);
  });

  test("records until stop(), then exports and parses the trace", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: (signal: NodeJS.Signals) => {
        signals.push(signal);
        setTimeout(() => child.emit("exit"), 5);
        return true;
      },
    });
    const signals: string[] = [];
    let recordArgs: readonly string[] = [];
    const exported: string[] = [];
    const profiler = createIosProfiler({
      udid: "SIM-1",
      attach: "MyApp",
      outputPath: "/tmp/run.trace",
      spawn: (args) => {
        recordArgs = args;
        setTimeout(
          () =>
            child.stdout.emit(
              "data",
              "Starting recording with the Time Profiler template. Ctrl-C to stop.",
            ),
          5,
        );
        return child;
      },
      exec: async (args) => {
        exported.push(args.join(" "));
        return TIME_PROFILE_XML;
      },
    });
    await profiler.start();
    expect(recordArgs).toContain("--attach");
    const report = await profiler.stop();
    expect(signals).toEqual(["SIGINT"]);
    expect(exported).toHaveLength(1);
    expect(report).toMatchObject({
      source: "instruments",
      platform: "ios",
      rawTracePath: "/tmp/run.trace",
      cpu: { totalCpuMs: 5 },
    });
    expect(report.warnings).toBeUndefined();
  });

  test("a failed export becomes a warning", async () => {
    const child = Object.assign(new EventEmitter(), {
      kill: () => {
        setTimeout(() => child.emit("exit"), 1);
        return true;
      },
    });
    const profiler = createIosProfiler({
      udid: "SIM-1",
      attach: "MyApp",
      template: "Animation Hitches",
      spawn: () => {
        setTimeout(() => child.emit("exit"), 1);
        return child;
      },
      exec: async (args) => {
        if (args.includes("--toc")) {
          return '<trace-toc><run number="1"><data><table schema="hitches-summary"/><table schema="hitches-lifetime-interval"/></data></run></trace-toc>';
        }
        if (args.at(-1)?.includes("hitches-lifetime-interval")) throw new Error("no such table");
        return HITCHES_XML;
      },
    });
    await profiler.start();
    const report = await profiler.stop();
    expect(report.frames?.total).toBe(10);
    expect(report.warnings).toEqual([
      "xctrace export of hitches-lifetime-interval failed: Error: no such table",
    ]);
  });
});

// --- Budgets

const report: ProfileReport = {
  source: "cdp",
  platform: "web",
  startedAtMs: 0,
  durationMs: 900,
  frames: {
    total: 50,
    janky: 5,
    jankPercent: 10,
    fps: 48,
    p50Ms: 16.7,
    p90Ms: 30,
    p95Ms: 41.5,
    p99Ms: 70,
  },
  memory: { jsHeapMb: 12.5 },
  cpu: { longTasks: 2, maxLongTaskMs: 64 },
};

describe("expect.profile().toMeetBudget()", () => {
  const parse = (raw: string): Element => {
    const el: Element = JSON.parse(raw);
    return el;
  };

  test("passes a report within budget", async () => {
    const expectFor = createPromiseExpect(uncheckedCast<RawDriverService>({}), { parse });
    await expectFor
      .profile(report)
      .toMeetBudget({ maxJankPercent: 10, minFps: 30, maxJsHeapMb: 50, maxLongTasks: 2 });
  });

  test("lists every breached metric, actual vs budget", async () => {
    const expectFor = createPromiseExpect(uncheckedCast<RawDriverService>({}), { parse });
    const error = await rejectionOf(
      expectFor.profile(report).toMeetBudget({
        maxJankPercent: 5,
        maxP95FrameMs: 32,
        minFps: 55,
        maxJsHeapMb: 50,
        maxRssMb: 200,
        maxLongTaskMs: 50,
      }),
    );
    expect(error).toContain("Profile (cdp on web, 900 ms) broke 5 of 6 budgets:");
    expect(error).toContain("jankPercent 10% is above maxJankPercent 5%");
    expect(error).toContain("p95FrameMs 41.5 ms is above maxP95FrameMs 32 ms");
    expect(error).toContain("fps 48 fps is below minFps 55 fps");
    expect(error).toContain("rssMb was not measured by cdp (maxRssMb: 200 MB)");
    expect(error).toContain("maxLongTaskMs 64 ms is above maxLongTaskMs 50 ms");
    expect(error).not.toContain("jsHeapMb");
  });

  test("soft budgets record the failure and continue", async () => {
    const failures: unknown[] = [];
    const expectFor = createPromiseExpect(
      uncheckedCast<RawDriverService>({}),
      { parse },
      undefined,
      {
        flowFilePath: "",
        flowName: "soft",
        platform: "web",
        recordSoftFailure: (failure) => failures.push(failure),
      },
    );
    await expectFor.soft.profile(report).toMeetBudget({ maxLongTasks: 0 });
    await expectFor.soft.profile(report).toMeetBudget({ maxLongTasks: 5 });
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toContain("longTasks 2 is above maxLongTasks 0");
  });

  test("assertProfileBudget ignores budgets that are not set", () => {
    expect(() =>
      assertProfileBudget(
        { source: "hermes", platform: "react-native", startedAtMs: 0, durationMs: 1 },
        {},
      ),
    ).not.toThrow();
  });
});
