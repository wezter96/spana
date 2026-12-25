import { describe, expect, test } from "bun:test";
import { expandMatrixCases, flowMatrix } from "./matrix.js";
import { suite } from "./suite.js";
import { runParallel } from "../core/parallel.js";
import { Effect } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { RawDriverService } from "../drivers/raw-driver.js";

function makeStubDriver(): RawDriverService {
  return {
    dumpHierarchy: Effect.succeed("{}"),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    evaluate: () => Effect.succeed(uncheckedCast(undefined)),
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "stub",
      name: "Stub",
      isEmulator: true,
      screenWidth: 800,
      screenHeight: 600,
      driverType: "cdp",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
  };
}

describe("expandMatrixCases & flowMatrix", () => {
  test("computes exact cartesian product with where and exclude filters", () => {
    const cases = expandMatrixCases(
      {
        role: ["owner", "admin", "member", "viewer"],
        plan: ["free", "pro"],
        theme: ["light", "dark"],
      },
      {
        where: (c) => c.role !== "owner" || c.plan === "pro",
        exclude: (c) => c.role === "viewer" && c.theme === "dark",
      },
    );
    // 4*2*2 = 16 minus (owner,free,*) [2] minus (viewer,*,dark) [2] = 12
    expect(cases).toHaveLength(12);
    expect(cases.some((c) => c.role === "owner" && c.plan === "free")).toBe(false);
    expect(cases.some((c) => c.role === "viewer" && c.theme === "dark")).toBe(false);
  });

  test("pairwise covering array covers 100% of valid pairs in far fewer cases than cartesian", () => {
    const axes = {
      role: ["owner", "admin", "member", "viewer"],
      plan: ["free", "pro", "enterprise"],
      region: ["us", "eu", "ap"],
      theme: ["light", "dark"],
      locale: ["en", "sv", "de"],
    } as const;
    const all = expandMatrixCases(axes, {
      exclude: (c) => c.role === "viewer" && c.plan === "enterprise",
    });
    const pairCases = expandMatrixCases(axes, {
      strategy: "pairwise",
      exclude: (c) => c.role === "viewer" && c.plan === "enterprise",
    });

    expect(pairCases.length).toBeLessThan(all.length / 4);

    // Prove 100% 2-wise coverage over every pair present in `all`.
    const keys = ["role", "plan", "region", "theme", "locale"] as const;
    const expectedPairs = new Set<string>();
    for (const row of all) {
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          const ki = keys[i];
          const kj = keys[j];
          if (!ki || !kj) continue;
          expectedPairs.add(`${ki}=${row[ki]}|${kj}=${row[kj]}`);
        }
      }
    }
    const coveredPairs = new Set<string>();
    for (const row of pairCases) {
      expect(row.role === "viewer" && row.plan === "enterprise").toBe(false);
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          const ki = keys[i];
          const kj = keys[j];
          if (!ki || !kj) continue;
          coveredPairs.add(`${ki}=${row[ki]}|${kj}=${row[kj]}`);
        }
      }
    }
    expect(coveredPairs.size).toBe(expectedPairs.size);
  });

  test("attaches automatic tags, annotations, default affinity, and inherits suite hooks", async () => {
    const events: string[] = [];
    const flows = suite("Permissions", { tags: ["rbac"] }, (s) => {
      s.beforeEach(async () => {
        events.push("beforeEach");
      });
      s.matrix(
        "Context Manager",
        {
          axes: {
            role: ["admin", "member", "viewer", "guest"],
            tab: ["overview", "sources"],
          },
        },
        async (ctx) => {
          events.push(`${ctx.case.role}:${ctx.case.tab}`);
        },
      );
    });

    expect(flows).toHaveLength(8);
    expect(flows[0]?.config.affinity).toBe("role=admin");
    expect(flows[0]?.config.tags).toContain("rbac");
    expect(flows[0]?.config.tags).toContain("matrix:context-manager");
    expect(flows[0]?.config.annotations?.[0]?.type).toBe("matrix");

    const seenByWorker = new Map<string, string[]>();
    const res = await runParallel({
      workers: [
        {
          id: "w1",
          name: "W1",
          driver: makeStubDriver(),
          engineConfig: {
            appId: "stub",
            platform: "web",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({
                id: "r",
                elementType: "div",
                bounds: { x: 0, y: 0, width: 1, height: 1 },
                children: [],
              }),
            },
          },
        },
        {
          id: "w2",
          name: "W2",
          driver: makeStubDriver(),
          engineConfig: {
            appId: "stub",
            platform: "web",
            autoLaunch: false,
            coordinatorConfig: {
              parse: () => ({
                id: "r",
                elementType: "div",
                bounds: { x: 0, y: 0, width: 1, height: 1 },
                children: [],
              }),
            },
          },
        },
      ],
      flows,
      onFlowStart: (name, workerName) => {
        const list = seenByWorker.get(workerName) ?? [];
        list.push(name);
        seenByWorker.set(workerName, list);
      },
    });

    expect(res.passed).toBe(8);
    expect(res.failed).toBe(0);
    expect(events.filter((e) => e === "beforeEach")).toHaveLength(8);
  });

  test("flowMatrix supports custom caseName and affinityBy function", () => {
    const flows = flowMatrix(
      "Billing",
      {
        axes: { org: ["a", "b"], tier: ["free", "pro"] },
        affinityBy: (c) => `org:${c.org}`,
        caseName: (c, i) => `billing-${i}-${c.org}-${c.tier}`,
      },
      async () => {},
    );
    expect(flows[0]?.name).toBe("billing-0-a-free");
    expect(flows[0]?.config.affinity).toBe("org:a");
  });
});
