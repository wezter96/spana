import { describe, expect, it } from "bun:test";
import type { FlowContext } from "./flow.js";
import {
  beginManagedSuiteLifecycle,
  reconcileSuiteAfterAllCounts,
  settleSuiteFlow,
  step,
  suite,
  type SuiteBuilder,
} from "./suite.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";

const ctx = uncheckedCast<FlowContext>({ platform: "web" });

describe("suite definition contracts", () => {
  it("rejects missing definition and flow callbacks with exact TypeErrors", () => {
    expect(() => suite("Empty", uncheckedCast<(s: SuiteBuilder) => void>({}))).toThrow(
      'suite("Empty") requires a definition callback.',
    );
    expect(() =>
      suite("Bad flow", (s) => {
        s.flow("no callback", uncheckedCast<import("./flow.js").FlowFn>({}));
      }),
    ).toThrow('suite flow("no callback") requires a flow callback.');
    expect(() =>
      suite("Bad nested", (s) => {
        s.suite("nested", uncheckedCast<(nested: SuiteBuilder) => void>({}));
      }),
    ).toThrow('suite("nested") requires a definition callback.');
    expect(() =>
      suite.serial("Serial empty", uncheckedCast<(s: SuiteBuilder) => void>({})),
    ).toThrow('suite.serial("Serial empty") requires a definition callback.');
  });

  it("assigns one unique serial group per suite.serial suite and shares it across flows", () => {
    const first = suite.serial("Serial A", (s) => {
      s.flow("one", async () => {});
      s.flow("two", async () => {});
    });
    const second = suite.serial("Serial B", (s) => {
      s.flow("three", async () => {});
    });
    const [a1, a2] = first;
    const [b1] = second;
    if (!a1 || !a2 || !b1) throw new Error("expected generated flows");
    expect(a1.config.serialGroup).toBe(a2.config.serialGroup);
    expect(a1.config.serialGroup).not.toBe(b1.config.serialGroup);
    expect(String(a1.config.serialGroup)).toContain("Serial A");
  });

  it("keeps an explicit serialGroup instead of generating one", () => {
    const flows = suite.serial("Named", { serialGroup: "custom-group" }, (s) => {
      s.flow("one", async () => {});
    });
    expect(flows[0]?.config.serialGroup).toBe("custom-group");
  });

  it("merges parent and child tags exactly once in parent-first order", () => {
    const flows = suite("Tagged", { tags: ["smoke", "shared"] }, (s) => {
      s.flow("child", { tags: ["shared", "slow"] }, async () => {});
    });
    expect(flows[0]?.config.tags).toEqual(["smoke", "shared", "slow"]);
  });

  it("merges defaults and artifacts with child precedence", () => {
    const flows = suite(
      "Merged",
      { defaults: { waitTimeout: 1000, typingDelay: 20 }, artifacts: { har: true } },
      (s) => {
        s.flow(
          "child",
          { defaults: { waitTimeout: 500 }, artifacts: { screenshot: false } },
          async () => {},
        );
      },
    );
    const config = flows[0]?.config;
    expect(config?.defaults).toEqual({ waitTimeout: 500, typingDelay: 20 });
    expect(config?.artifacts).toEqual({ har: true, screenshot: false });
  });

  it("preserves explicit skip conditions over the positional modifier", () => {
    const flows = suite("Modified", (s) => {
      s.skip("with reason", { skip: false }, async () => {});
      s.skip("plain", async () => {});
      s.only("focused", async () => {});
      s.fixme("broken", async () => {});
      s.fail("expected failure", async () => {});
    });
    expect(flows[0]?.config.skip).toBe(false);
    expect(flows[1]?.config.skip).toBe(true);
    expect(flows[2]?.config.only).toBe(true);
    expect(flows[3]?.config.fixme).toBe(true);
    expect(flows[4]?.config.fail).toBe(true);
  });
});

describe("abort contracts", () => {
  it("rethrows an Error abort reason unchanged and wraps non-Error reasons", async () => {
    const flows = suite("Aborted", (s) => {
      s.flow("never runs", async () => {});
    });
    const reason = new Error("stop signal");
    const errorCtx = uncheckedCast<FlowContext>({
      platform: "web",
      signal: { aborted: true, reason },
    });
    expect(await rejectionOf(flows[0]?.fn(errorCtx) ?? Promise.resolve())).toBe("stop signal");

    const stringCtx = uncheckedCast<FlowContext>({
      platform: "web",
      signal: { aborted: true, reason: "plain string" },
    });
    expect(await rejectionOf(flows[0]?.fn(stringCtx) ?? Promise.resolve())).toBe("Flow aborted");
  });
});

describe("managed suite lifecycle reconciliation", () => {
  it("excludes skip and fixme flows from afterAll expectations", async () => {
    const events: string[] = [];
    const flows = suite("Reconciled", (s) => {
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("runs", async () => {
        events.push("flow");
      });
      s.skip("skipped", async () => {});
      s.fixme("broken", async () => {});
    });
    const [runnable] = flows;
    if (!runnable) throw new Error("expected flows");
    reconcileSuiteAfterAllCounts(flows, "web");
    beginManagedSuiteLifecycle(flows, "web");
    await runnable.fn(ctx);
    await settleSuiteFlow(runnable, "web");
    expect(events).toEqual(["flow", "afterAll"]);
  });

  it("does not fire afterAll in managed mode until every selected flow settles", async () => {
    const events: string[] = [];
    const flows = suite("Two settle", (s) => {
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("one", async () => {
        events.push("one");
      });
      s.flow("two", async () => {
        events.push("two");
      });
    });
    const [one, two] = flows;
    if (!one || !two) throw new Error("expected two flows");
    reconcileSuiteAfterAllCounts(flows, "web");
    beginManagedSuiteLifecycle(flows, "web");
    await one.fn(ctx);
    await settleSuiteFlow(one, "web");
    expect(events).toEqual(["one"]);
    await two.fn(ctx);
    await settleSuiteFlow(two, "web");
    expect(events).toEqual(["one", "two", "afterAll"]);
  });

  it("ignores settle calls for foreign flows and unmanaged suites", async () => {
    const events: string[] = [];
    const flows = suite("Unmanaged", (s) => {
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("one", async () => {});
    });
    await settleSuiteFlow({}, "web");
    const [one] = flows;
    if (!one) throw new Error("expected flow");
    await settleSuiteFlow(one, "web");
    expect(events).toEqual([]);
  });
});

describe("standalone step contracts", () => {
  it("passes through without an active recorder and preserves the return value", async () => {
    const result = await step("work", async () => 42);
    expect(result).toBe(42);
  });
});

describe("additional suite boundary contracts", () => {
  it("counts only runnable flows toward unmanaged afterAll teardown", async () => {
    const events: string[] = [];
    const flows = suite("Unmanaged count", (s) => {
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("runs", async () => {
        events.push("flow");
      });
      s.skip("skipped", async () => {});
      s.fixme("broken", async () => {});
    });
    const [runnable] = flows;
    if (!runnable) throw new Error("expected flow");
    await runnable.fn(ctx);
    expect(events).toEqual(["flow", "afterAll"]);
  });

  it("supports both nested suite forms with parent config merging", async () => {
    const events: string[] = [];
    const flows = suite("Outer", { tags: ["outer"] }, (s) => {
      s.suite("plain", (nested) => {
        nested.flow("fn form", async () => {
          events.push("fn");
        });
      });
      s.suite("configured", { tags: ["inner"] }, (nested) => {
        nested.flow("config form", async () => {
          events.push("cfg");
        });
      });
    });
    expect(flows.map((f) => f.name)).toEqual([
      "Outer > plain > fn form",
      "Outer > configured > config form",
    ]);
    expect(flows[0]?.config.tags).toEqual(["outer"]);
    expect(flows[1]?.config.tags).toEqual(["outer", "inner"]);
    for (const flow of flows) await flow.fn(ctx);
    expect(events).toEqual(["fn", "cfg"]);
  });

  it("uses child tags alone when the parent has none", () => {
    const flows = suite("Untagged parent", (s) => {
      s.flow("child", { tags: ["only-child"] }, async () => {});
    });
    expect(flows[0]?.config.tags).toEqual(["only-child"]);
  });

  it("resets every platform lifecycle when reconciling without a platform", async () => {
    const events: string[] = [];
    const flows = suite("Global reconcile", (s) => {
      s.afterAll(async () => {
        events.push("afterAll");
      });
      s.flow("one", async () => {
        events.push("flow");
      });
      s.skip("skipped", async () => {});
    });
    const [one] = flows;
    if (!one) throw new Error("expected flow");
    reconcileSuiteAfterAllCounts(flows);
    beginManagedSuiteLifecycle(flows, "web");
    await one.fn(ctx);
    await settleSuiteFlow(one, "web");
    expect(events).toEqual(["flow", "afterAll"]);
  });
});
