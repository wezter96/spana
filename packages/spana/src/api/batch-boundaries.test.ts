import { describe, expect, test } from "bun:test";
import type { BatchStepOp } from "../channels/dom-channel.js";
import { createBatchBuilder, resolveBatchOps } from "./batch.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

const sel = uncheckedCast<never>({ testID: "login" });

describe("createBatchBuilder exact op shapes", () => {
  test("evaluate without label omits the key; with label includes it", () => {
    const ops = createBatchBuilder().evaluate("1+1").evaluate("2+2", "sum").build();
    expect(ops).toEqual([
      { op: "evaluate", expr: "1+1" },
      { op: "evaluate", expr: "2+2", label: "sum" },
    ]);
    expect("label" in ops[0]!).toBe(false);
  });

  test("tap without timeout omits timeoutMs; zero timeout is kept", () => {
    const ops = createBatchBuilder().tap(sel).tap(sel, 0).build();
    expect(ops).toEqual([
      { op: "tap", selector: sel },
      { op: "tap", selector: sel, timeoutMs: 0 },
    ]);
    expect("timeoutMs" in ops[0]!).toBe(false);
    expect("timeoutMs" in ops[1]!).toBe(true);
  });

  test("fill carries text verbatim including empty strings", () => {
    const ops = createBatchBuilder().fill(sel, "").build();
    expect(ops).toEqual([{ op: "fill", selector: sel, text: "" }]);
  });

  test("pressKey without selector omits it; with selector includes it", () => {
    const ops = createBatchBuilder().pressKey("Enter").pressKey("Tab", sel).build();
    expect(ops).toEqual([
      { op: "pressKey", key: "Enter" },
      { op: "pressKey", key: "Tab", selector: sel },
    ]);
    expect("selector" in ops[0]!).toBe(false);
  });

  test("expectText exact false is kept, not dropped as falsy", () => {
    const ops = createBatchBuilder().expectText(sel, "hi", { exact: false }).build();
    expect(ops).toEqual([{ op: "expectText", selector: sel, text: "hi", exact: false }]);
  });

  test("expectText with both opts keys includes both", () => {
    const ops = createBatchBuilder().expectText(sel, "hi", { exact: true, timeoutMs: 500 }).build();
    expect(ops).toEqual([
      { op: "expectText", selector: sel, text: "hi", exact: true, timeoutMs: 500 },
    ]);
  });

  test("expectText without opts has neither key", () => {
    const ops = createBatchBuilder().expectText(sel, "hi").build();
    expect(ops).toEqual([{ op: "expectText", selector: sel, text: "hi" }]);
    expect("exact" in ops[0]!).toBe(false);
    expect("timeoutMs" in ops[0]!).toBe(false);
  });

  test("every assertion op carries its payload and conditional timeout", () => {
    const ops = createBatchBuilder()
      .expectVisible(sel, 100)
      .expectHidden(sel)
      .expectEnabled(sel, 0)
      .expectDisabled(sel)
      .expectValue(sel, "v", 5)
      .expectCount(sel, 3)
      .build();
    expect(ops).toEqual([
      { op: "expectVisible", selector: sel, timeoutMs: 100 },
      { op: "expectHidden", selector: sel },
      { op: "expectEnabled", selector: sel, timeoutMs: 0 },
      { op: "expectDisabled", selector: sel },
      { op: "expectValue", selector: sel, value: "v", timeoutMs: 5 },
      { op: "expectCount", selector: sel, count: 3 },
    ]);
    expect("timeoutMs" in ops[1]!).toBe(false);
    expect("timeoutMs" in ops[3]!).toBe(false);
    expect("timeoutMs" in ops[5]!).toBe(false);
  });

  test("ops accumulate in call order across chained calls", () => {
    const ops = createBatchBuilder().tap(sel).fill(sel, "x").tap(sel).build();
    expect(ops.map((o) => o.op)).toEqual(["tap", "fill", "tap"]);
  });

  test("chaining methods return the same builder instance", () => {
    const builder = createBatchBuilder();
    expect(builder.tap(sel)).toBe(builder);
    expect(builder.evaluate("x")).toBe(builder);
    expect(builder.expectCount(sel, 1)).toBe(builder);
  });

  test("build returns a copy: mutating it does not affect subsequent builds", () => {
    const builder = createBatchBuilder().tap(sel);
    const first = builder.build();
    first.push(uncheckedCast<BatchStepOp>({ op: "tap", selector: sel }));
    expect(builder.build()).toHaveLength(1);
  });

  test("empty builder produces an empty array", () => {
    expect(createBatchBuilder().build()).toEqual([]);
  });
});

describe("resolveBatchOps boundaries", () => {
  test("array input is copied, not aliased", () => {
    const input = [uncheckedCast<BatchStepOp>({ op: "tap", selector: sel })];
    const ops = resolveBatchOps(input);
    expect(ops).toEqual(input);
    expect(ops).not.toBe(input);
    ops.push(uncheckedCast<BatchStepOp>({ op: "fill", selector: sel, text: "x" }));
    expect(input).toHaveLength(1);
  });

  test("function input receives a builder and its accumulated ops are returned", () => {
    const ops = resolveBatchOps((b) => {
      b.tap(sel);
      b.fill(sel, "text", 50);
    });
    expect(ops).toEqual([
      { op: "tap", selector: sel },
      { op: "fill", selector: sel, text: "text", timeoutMs: 50 },
    ]);
  });

  test("function returning void still yields the recorded ops", () => {
    const ops = resolveBatchOps((b) => {
      b.pressKey("Enter");
    });
    expect(ops).toEqual([{ op: "pressKey", key: "Enter" }]);
  });

  test("function returning the chained builder yields the same ops", () => {
    const ops = resolveBatchOps((b) => b.tap(sel).expectVisible(sel));
    expect(ops.map((o) => o.op)).toEqual(["tap", "expectVisible"]);
  });

  test("empty array input yields empty ops", () => {
    expect(resolveBatchOps([])).toEqual([]);
  });
});
