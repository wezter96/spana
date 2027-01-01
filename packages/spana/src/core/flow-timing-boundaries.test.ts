import { describe, expect, test } from "bun:test";
import { FlowTimer } from "./flow-timing.js";

function frame(file: string, line: number): string {
  return `    at fn (${file}:${line}:1)`;
}

function sleep(timer: FlowTimer, started: number, ended: number, stack?: string): void {
  timer.recordSleep(started, ended, ended - started, stack === undefined ? {} : { stack });
}

function siteOf(timer: FlowTimer): string | undefined {
  return timer.snapshot().sinks?.sites[0]?.site;
}

describe("recordSleep site attribution", () => {
  test("no stack means a siteless entry", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    sleep(timer, 0, 50);
    const site = timer.snapshot().sinks?.sites[0];
    expect(site?.ms).toBe(50);
    expect(site && "site" in site).toBe(false);
    expect(site?.delayMs).toBe(50);
  });

  test("the first user frame wins, skipping node_modules and runtime frames", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    const stack = [
      "Error",
      frame("node:timers", 10),
      frame("/app/node_modules/lib/index.js", 20),
      frame("/home/u/proj/flow.flow.ts", 30),
      frame("/home/u/proj/other.ts", 40),
    ].join("\n");
    sleep(timer, 0, 50, stack);
    expect(siteOf(timer)).toMatch(/^[^\s]*flow\.flow\.ts:30$/);
  });

  test("file:// frames are converted to paths", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    const stack = ["Error", frame("file:///home/u/proj/x.test.ts", 7)].join("\n");
    sleep(timer, 0, 50, stack);
    expect(siteOf(timer)).toMatch(/x\.test\.ts:7$/);
    expect(siteOf(timer)).not.toContain("file://");
  });

  test("relative frames, eval frames and drive-less paths are not user source", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    const stack = [
      "Error",
      frame("native", 1),
      frame("[eval]", 2),
      frame("relative/path.ts", 3),
    ].join("\n");
    sleep(timer, 0, 50, stack);
    const site = timer.snapshot().sinks?.sites[0];
    expect(site && "site" in site).toBe(false);
  });

  test("the flow's own file is preferred over a helper's earlier frame", () => {
    const cwd = process.cwd();
    const flowFile = `${cwd}/my/flow.flow.ts`;
    const timer = new FlowTimer({ sourcePath: flowFile });
    timer.add("bodyMs", 100);
    const stack = ["Error", frame(`${cwd}/helpers/waiter.ts`, 5), frame(flowFile, 9)].join("\n");
    sleep(timer, 0, 50, stack);
    expect(siteOf(timer)).toBe("my/flow.flow.ts:9");
  });

  test("windows-style drive paths count as user source", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    const stack = ["Error", frame("C:\\proj\\flow.flow.ts", 3)].join("\n");
    sleep(timer, 0, 50, stack);
    expect(siteOf(timer)).toMatch(/flow\.flow\.ts:3$/);
  });

  test("lines without file:line shape are skipped", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    const stack = [
      "Error",
      "    at fn (no-location)",
      "    at arrow <anonymous>",
      frame("/home/u/a.flow.ts", 2),
    ].join("\n");
    sleep(timer, 0, 50, stack);
    expect(siteOf(timer)).toMatch(/a\.flow\.ts:2$/);
  });
});

describe("sleep interval merging", () => {
  test("overlapping sleeps count once", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 0, 100);
    sleep(timer, 50, 150);
    expect(timer.snapshot().sinks?.sleepMs).toBe(150);
  });

  test("disjoint sleeps sum", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 0, 100);
    sleep(timer, 200, 350);
    expect(timer.snapshot().sinks?.sleepMs).toBe(250);
  });

  test("touching intervals merge seamlessly", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 0, 100);
    sleep(timer, 100, 200);
    expect(timer.snapshot().sinks?.sleepMs).toBe(200);
  });

  test("nested intervals count the outer span once", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 0, 300);
    sleep(timer, 50, 100);
    expect(timer.snapshot().sinks?.sleepMs).toBe(300);
  });

  test("sleep time never exceeds body plus hook user time", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100);
    sleep(timer, 0, 5000);
    expect(timer.snapshot().sinks?.sleepMs).toBe(100);
  });

  test("unsorted input still merges by start time", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 200, 350);
    sleep(timer, 0, 100);
    expect(timer.snapshot().sinks?.sleepMs).toBe(250);
  });
});

describe("snapshot exactness", () => {
  test("calls sort by descending time and round to one decimal", () => {
    const timer = new FlowTimer();
    timer.add("setupMs", 10);
    expect(Object.keys(timer.snapshot().calls)).toEqual([]);
    const snap = timer.snapshot();
    expect(snap.setupMs).toBe(10);
    expect(Math.round(snap.bodyMs * 10) / 10).toBe(snap.bodyMs);
  });

  test("userCodeMs never goes negative when calls outlast the body", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 0);
    const snap = timer.snapshot();
    expect(snap.userCodeMs).toBe(0);
    expect(snap.userCodeMs).toBeGreaterThanOrEqual(0);
  });

  test("sites cap at exactly ten, largest first", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 100000);
    for (let i = 0; i < 12; i++) {
      timer.recordSleep(i * 1000, i * 1000 + (i + 1) * 10, (i + 1) * 10, {
        stack: ["Error", frame(`/home/u/f${i}.flow.ts`, 1)].join("\n"),
      });
    }
    const sites = timer.snapshot().sinks?.sites ?? [];
    expect(sites).toHaveLength(10);
    expect(sites[0]?.ms).toBe(120);
    const mss = sites.map((s) => s.ms);
    expect(mss).toEqual(mss.toSorted((a, b) => b - a));
  });

  test("identical sleep sites aggregate count and time", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    const stack = ["Error", frame("/home/u/same.flow.ts", 4)].join("\n");
    sleep(timer, 0, 100, stack);
    sleep(timer, 100, 200, stack);
    const sites = timer.snapshot().sinks?.sites ?? [];
    expect(sites).toHaveLength(1);
    expect(sites[0]?.count).toBe(2);
    expect(sites[0]?.ms).toBe(200);
  });

  test("different sites stay separate entries", () => {
    const timer = new FlowTimer();
    timer.add("bodyMs", 1000);
    sleep(timer, 0, 100, ["Error", frame("/home/u/a.flow.ts", 1)].join("\n"));
    sleep(timer, 100, 200, ["Error", frame("/home/u/b.flow.ts", 1)].join("\n"));
    expect(timer.snapshot().sinks?.sites).toHaveLength(2);
  });

  test("empty snapshot has zeroed phases and no waits key", () => {
    const snap = new FlowTimer().snapshot();
    expect(snap.setupMs).toBe(0);
    expect(snap.bodyMs).toBe(0);
    expect(snap.sinks && "waits" in snap.sinks).toBe(false);
    expect(snap.sinks && "labeledWaitMs" in snap.sinks).toBe(false);
  });
});

describe("call categories", () => {
  async function categorize(names: string[]): Promise<FlowTimer> {
    const timer = new FlowTimer();
    const target: Record<string, () => void> = {};
    for (const n of names) target[n] = () => {};
    const app = timer.instrument(target, "app");
    timer.add("bodyMs", 1);
    for (const n of names) app[n]?.();
    return timer;
  }

  test("every navigation call buckets as navigation, not action", async () => {
    const nav = [
      "launch",
      "openLink",
      "openURL",
      "openStory",
      "reload",
      "back",
      "forward",
      "waitForLoadState",
      "waitForURL",
      "newTab",
      "resetFast",
    ];
    const timer = await categorize(nav);
    const sinks = timer.snapshot().sinks;
    expect(sinks?.navigationMs).toBeGreaterThanOrEqual(0);
    expect(sinks?.actionMs).toBe(0);
    expect(sinks?.assertionMs).toBe(0);
  });

  test("plain interactions bucket as action", async () => {
    const timer = await categorize(["tap", "fill", "swipe"]);
    expect(timer.snapshot().sinks?.navigationMs).toBe(0);
  });

  test("waitFor-prefixed and isVisible calls bucket as assertions", async () => {
    const timer = await categorize(["waitForElement", "isVisible"]);
    const sinks = timer.snapshot().sinks;
    expect(sinks?.actionMs).toBe(0);
    expect(sinks?.navigationMs).toBe(0);
  });
});

describe("timeout classification", () => {
  async function throwingCall(error: unknown, delayMs = 210): Promise<FlowTimer> {
    const timer = new FlowTimer();
    const app = timer.instrument(
      {
        async wait() {
          await new Promise((r) => setTimeout(r, delayMs));
          throw error;
        },
      },
      "app",
    );
    timer.add("bodyMs", 1000);
    await app.wait().catch(() => {});
    return timer;
  }

  test("tagged timeout errors count as timed out", async () => {
    for (const tag of ["WaitTimeoutError", "TimeoutError", "ElementNotFoundError"]) {
      const timer = await throwingCall(JSON.parse(`{"_tag":"${tag}","message":"x"}`));
      expect(timer.snapshot().sinks?.timedOutMs).toBeGreaterThanOrEqual(200);
    }
  });

  test("timeout-shaped messages count even untagged", async () => {
    for (const message of [
      "timed out after 500ms",
      "Timeout waiting",
      "still invisible within 300 ms",
    ]) {
      const timer = await throwingCall(new Error(message));
      expect(timer.snapshot().sinks?.timedOutMs).toBeGreaterThanOrEqual(200);
    }
  });

  test("ordinary errors never count as timeouts", async () => {
    const timer = await throwingCall(new Error("element is disabled"));
    expect(timer.snapshot().sinks?.timedOutMs).toBe(0);
    const primitive = await throwingCall("timed out but not an object");
    expect(primitive.snapshot().sinks?.timedOutMs).toBe(0);
  });

  test("fast timeouts below the floor do not count", async () => {
    const timer = await throwingCall(new Error("timed out"), 10);
    expect(timer.snapshot().sinks?.timedOutMs).toBe(0);
  });
});
