import { afterEach, describe, expect, test } from "bun:test";
import { flow, type FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { createQueuedFlowClaimer } from "./queued-flows.js";

interface ClaimCall {
  readonly path: string;
  readonly done?: string | undefined;
}

interface QueueHarness {
  readonly url: string;
  readonly calls: ClaimCall[];
  readonly close: () => void;
  push(unit: string[] | null, leaseId?: string): void;
}

function startQueue(): QueueHarness {
  const responses: Array<{ unit: string[] | null; leaseId?: string }> = [];
  const calls: ClaimCall[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      calls.push({ path: url.pathname, done: req.headers.get("x-spana-done") ?? undefined });
      if (url.pathname === "/claim") {
        const next = responses.shift() ?? { unit: null };
        return Response.json({
          ...(next.unit ? { flowNames: next.unit } : {}),
          ...(next.leaseId ? { leaseId: next.leaseId } : {}),
        });
      }
      return new Response("ok");
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    close: () => server.stop(true),
    push(unit, leaseId) {
      responses.push({ unit, ...(leaseId ? { leaseId } : {}) });
    },
  };
}

function testFlow(name: string): FlowDefinition {
  return flow(name, async () => {});
}

describe("createQueuedFlowClaimer", () => {
  const servers: Array<() => void> = [];
  afterEach(() => {
    for (const close of servers.splice(0)) close();
  });

  function harness(): QueueHarness {
    const queue = startQueue();
    servers.push(queue.close);
    return queue;
  }

  test("returns foreign units with the next claim and maps duplicate names FIFO", async () => {
    const queue = harness();
    queue.push(["foreign"], "lease-foreign");
    queue.push(["dup", "dup"], "lease-dup");
    const first = testFlow("dup");
    const second = testFlow("dup");
    const claimer = createQueuedFlowClaimer(queue.url, [first, second]);

    const unit = await claimer.claim();

    expect(unit).toEqual([first, second]);
    expect(unit?.[0]).not.toBe(unit?.[1]);
    expect(queue.calls).toEqual([
      { path: "/claim", done: undefined },
      { path: "/claim", done: "lease-foreign" },
    ]);
  });

  test("hands the finished unit's lease back on the next claim and on release", async () => {
    const queue = harness();
    queue.push(["one"], "lease-one");
    queue.push(["two"], "lease-two");
    const one = testFlow("one");
    const two = testFlow("two");
    const claimer = createQueuedFlowClaimer(queue.url, [one, two]);
    const unit = await claimer.claim();
    if (!unit) throw new Error("expected a claimed unit");

    const secondUnit = await claimer.claim(unit);
    expect(secondUnit).toEqual([two]);
    expect(queue.calls.at(-1)).toEqual({ path: "/claim", done: "lease-one" });
    if (!secondUnit) throw new Error("expected a second unit");

    await claimer.release(secondUnit);
    expect(queue.calls.at(-1)).toEqual({ path: "/release", done: "lease-two" });
  });

  test("reports failures before the worker's next queue interaction", async () => {
    const queue = harness();
    queue.push(null);
    const claimer = createQueuedFlowClaimer(queue.url, [testFlow("one")]);
    claimer.onResult(uncheckedCast<TestResult>({ status: "failed" }));
    expect(await claimer.claim()).toBeNull();
    expect(queue.calls.map((call) => call.path)).toEqual(["/bail", "/claim"]);
  });

  test("ignores passes and unknown releases", async () => {
    const queue = harness();
    queue.push(null);
    const claimer = createQueuedFlowClaimer(queue.url, [testFlow("one")]);
    claimer.onResult(uncheckedCast<TestResult>({ status: "passed" }));
    await claimer.release([testFlow("never-claimed")]);
    expect(await claimer.claim()).toBeNull();
    expect(queue.calls.map((call) => call.path)).toEqual(["/claim"]);
  });
});
