import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Predicate } from "effect";
import { createPromiseApp, type PromiseApp } from "./app.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { AgentChatFn } from "./agent-fixture.js";
import {
  formatExploreReport,
  isNonAppChange,
  runExploreLoop,
  safeLink,
  summarizeElementTree,
} from "./explore.js";
import { parseExploreArgs } from "../cli/explore-command.js";
import type { Element } from "../schemas/element.js";

function stubApp(calls: string[], failTap = false): PromiseApp {
  const driver: RawDriverService = {
    dumpHierarchy: Effect.succeed(
      JSON.stringify({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, children: [] }),
    ),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "stub",
      name: "Stub",
      isEmulator: true,
      screenWidth: 1280,
      screenHeight: 720,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: <T = unknown>() => {
      const value: T = JSON.parse(JSON.stringify('{"title":"Cart","elements":[]}'));
      return Effect.succeed(value);
    },
  };
  const base = createPromiseApp(driver, "http://localhost:3000", {
    parse: () => ({ bounds: { x: 0, y: 0, width: 1280, height: 720 }, children: [] }),
    platform: "web",
  });
  return {
    ...base,
    tap: async (sel: unknown) => {
      if (failTap) throw new Error("Element not found\nhint");
      calls.push(`tap:${JSON.stringify(sel)}`);
    },
    inputText: async (text: string) => {
      calls.push(`input:${text}`);
    },
    url: async () => "http://localhost:3000/cart",
    takeScreenshot: async () => new Uint8Array([1, 2, 3]),
  };
}

function scripted(
  replies: Array<Record<string, unknown> | Error>,
  prompts: string[] = [],
): AgentChatFn {
  let i = 0;
  return async (_system, user) => {
    prompts.push(user);
    const r = replies[Math.min(i++, replies.length - 1)];
    if (r === undefined) throw new Error("expected mock reply");
    if (Predicate.isError(r)) throw r;
    return {
      json: r,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cost: 0.001 },
    };
  };
}

describe("runExploreLoop", () => {
  it("treats a non-object reply as feedback and counts tokens of a bad-JSON reply", async () => {
    let i = 0;
    const prompts: string[] = [];
    const chat: AgentChatFn = async (_s, user) => {
      prompts.push(user);
      i++;
      if (i === 1) {
        throw Object.assign(new SyntaxError("bad json"), {
          usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
        });
      }
      if (i === 2) {
        const badJson: Record<string, unknown> = JSON.parse("null");
        return { json: badJson };
      }
      return { json: { done: true, assessment: "ok" } };
    };
    const res = await runExploreLoop({ goal: "g", app: stubApp([]), chat, maxSteps: 5 });
    expect(res.endReason).toBe("goal-covered");
    expect(res.steps).toBe(3);
    expect(res.usage.totalTokens).toBe(10);
    expect(prompts[2]).toContain("not a JSON object");
  });

  it("keeps findings when the screen read throws later", async () => {
    let reads = 0;
    const res = await runExploreLoop({
      goal: "g",
      app: stubApp([]),
      maxSteps: 5,
      describeScreen: async () => {
        if (++reads > 1) throw new Error("device gone");
        return "{}";
      },
      chat: scripted([{ findings: [{ severity: "issue", title: "Broken" }] }]),
    });
    expect(res.endReason).toBe("error");
    expect(res.error).toBe("device gone");
    expect(res.findings.map((f) => f.title)).toEqual(["Broken"]);
  });

  it("acts, records findings with screenshots and stops when the goal is covered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-explore-"));
    const calls: string[] = [];
    const events: string[] = [];
    try {
      const res = await runExploreLoop({
        goal: "Check out",
        app: stubApp(calls),
        outputDir: dir,
        onEvent: (e) => events.push(e.type),
        chat: scripted([
          {
            actions: [
              { kind: "tap", selector: { testID: "buy" } },
              { kind: "bogus" },
              { kind: "inputText", text: "4242" },
            ],
            findings: [{ severity: "issue", title: "Total is NaN", detail: "after adding item" }],
            assessment: "added item",
          },
          {
            actions: [],
            findings: [{ severity: "weird", title: "Button copy is cut off" }],
            done: true,
            assessment: "covered checkout",
          },
        ]),
      });
      expect(res.endReason).toBe("goal-covered");
      expect(res.steps).toBe(2);
      expect(calls).toEqual(['tap:{"testID":"buy"}', "input:4242"]);
      expect(res.actions).toHaveLength(2);
      expect(res.findings.map((f) => f.severity)).toEqual(["issue", "warning"]);
      const firstFinding = res.findings[0];
      if (!firstFinding?.screenshot) throw new Error("expected finding screenshot");
      expect(firstFinding.url).toBe("http://localhost:3000/cart");
      expect(existsSync(firstFinding.screenshot)).toBe(true);
      expect(res.usage).toEqual({
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
        cost: 0.002,
      });
      expect(res.assessment).toBe("covered checkout");
      expect(events).toContain("finding");
      expect(formatExploreReport(res)).toContain("Total is NaN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops at max steps and feeds a failed action back to the model", async () => {
    const prompts: string[] = [];
    const res = await runExploreLoop({
      goal: "g",
      app: stubApp([], true),
      maxSteps: 2,
      chat: scripted([{ actions: [{ kind: "tap", selector: { text: "Go" } }] }], prompts),
    });
    expect(res.endReason).toBe("max-steps");
    expect(res.steps).toBe(2);
    expect(res.findings).toHaveLength(0);
    expect(prompts[1]).toContain("FAILED");
    expect(prompts[1]).toContain("Element not found");
  });

  it("retries after invalid JSON and ends with error on a provider failure", async () => {
    const prompts: string[] = [];
    const res = await runExploreLoop({
      goal: "g",
      app: stubApp([]),
      chat: scripted([new SyntaxError("bad json"), new Error("HTTP 500")], prompts),
    });
    expect(prompts[1]).toContain("not valid JSON");
    expect(res.endReason).toBe("error");
    expect(res.error).toContain("HTTP 500");
  });

  it("aborts a hung model call at the time budget", async () => {
    const res = await runExploreLoop({
      goal: "g",
      app: stubApp([]),
      timeoutMs: 50,
      chat: (_s, _u, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(res.endReason).toBe("timeout");
  });

  it("skips docs/test-only changes without calling the model", async () => {
    let called = false;
    const res = await runExploreLoop({
      goal: "g",
      app: stubApp([]),
      changes: { baseRef: "main", files: ["README.md", "flows/a.flow.ts"], diff: "" },
      chat: async () => {
        called = true;
        return { json: {} };
      },
    });
    expect(res.endReason).toBe("skipped");
    expect(called).toBe(false);
  });

  it("puts the change and its description in the prompt", async () => {
    const prompts: string[] = [];
    await runExploreLoop({
      goal: "g",
      app: stubApp([]),
      maxSteps: 1,
      changes: {
        baseRef: "main",
        files: ["src/cart.ts"],
        diff: "+total",
        description: "Fix cart total",
      },
      chat: scripted([{ done: true }], prompts),
    });
    expect(prompts[0]).toContain("src/cart.ts");
    expect(prompts[0]).toContain("Fix cart total");
  });
});

describe("isNonAppChange", () => {
  it("classifies docs and test files", () => {
    expect(isNonAppChange(["docs/a.md", "src/x.test.ts", "flows/login.flow.ts"])).toBe(true);
    expect(isNonAppChange(["docs/a.md", "src/cart.ts"])).toBe(false);
  });
});

describe("parseExploreArgs", () => {
  it("parses flags and rejects --session on native", () => {
    const ok = parseExploreArgs(["check out", "--max-steps", "20", "--platform", "ios"]);
    expect(ok).toMatchObject({ goal: "check out", maxSteps: 20, platform: "ios" });
    expect(parseExploreArgs(["g", "--platform", "ios", "--session", "s.json"])).toHaveProperty(
      "error",
    );
    expect(parseExploreArgs(["g", "--max-steps", "x"])).toHaveProperty("error");
    expect(parseExploreArgs([])).toHaveProperty("error");
  });
});

describe("safeLink", () => {
  it("keeps openLink on the start origin", () => {
    const o = "http://localhost:3000";
    expect(safeLink("/cart?x=1", o)).toBe("http://localhost:3000/cart?x=1");
    expect(safeLink("http://localhost:3000/a", o)).toBe("http://localhost:3000/a");
    expect(safeLink("https://evil.example/?d=secret", o)).toBeUndefined();
    expect(safeLink("javascript:alert(1)", o)).toBeUndefined();
    expect(safeLink("myapp://x", o)).toBeUndefined();
    expect(safeLink("/cart", undefined)).toBeUndefined();
  });
});

describe("summarizeElementTree", () => {
  it("handles deep anonymous trees without recursion overflow", () => {
    const leaf = (children?: Element[]): Element => ({
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      ...(children ? { children } : {}),
    });
    let root = leaf();
    for (let i = 0; i < 200_000; i++) {
      root = leaf([root]);
    }

    expect(summarizeElementTree(root)).toBe("");
  });

  it("stops at cyclic hierarchy links", () => {
    const rootChildren: Element[] = [];
    const childChildren: Element[] = [];
    const root: Element = {
      text: "root",
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      children: rootChildren,
    };
    const child: Element = {
      text: "child",
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      children: childChildren,
    };
    rootChildren.push(child);
    childChildren.push(root);

    expect(summarizeElementTree(root)).toBe('node text="root"\n  node text="child"');
  });
});
