import type { BatchStepOp } from "../channels/dom-channel.js";
import type { Selector } from "../schemas/selector.js";

/** Fluent builder for compiling 1-RTT `app.batch((b) => ...)` sequences. */
export interface BatchBuilder<T extends string = string> {
  evaluate(expr: string, label?: string): BatchBuilder<T>;
  tap(selector: Selector<T>, timeoutMs?: number): BatchBuilder<T>;
  fill(selector: Selector<T>, text: string, timeoutMs?: number): BatchBuilder<T>;
  pressKey(key: string, selector?: Selector<T>): BatchBuilder<T>;
  expectVisible(selector: Selector<T>, timeoutMs?: number): BatchBuilder<T>;
  expectHidden(selector: Selector<T>, timeoutMs?: number): BatchBuilder<T>;
  expectText(
    selector: Selector<T>,
    text: string,
    opts?: { exact?: boolean; timeoutMs?: number },
  ): BatchBuilder<T>;
  expectEnabled(selector: Selector<T>, timeoutMs?: number): BatchBuilder<T>;
  expectDisabled(selector: Selector<T>, timeoutMs?: number): BatchBuilder<T>;
  expectValue(selector: Selector<T>, value: string, timeoutMs?: number): BatchBuilder<T>;
  expectCount(selector: Selector<T>, count: number, timeoutMs?: number): BatchBuilder<T>;
  build(): BatchStepOp[];
}

export function createBatchBuilder<T extends string = string>(): BatchBuilder<T> {
  const ops: BatchStepOp[] = [];
  const builder: BatchBuilder<T> = {
    evaluate(expr, label) {
      ops.push({ op: "evaluate", expr, ...(label !== undefined ? { label } : {}) });
      return builder;
    },
    tap(selector, timeoutMs) {
      ops.push({ op: "tap", selector, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      return builder;
    },
    fill(selector, text, timeoutMs) {
      ops.push({ op: "fill", selector, text, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      return builder;
    },
    pressKey(key, selector) {
      ops.push({ op: "pressKey", key, ...(selector !== undefined ? { selector } : {}) });
      return builder;
    },
    expectVisible(selector, timeoutMs) {
      ops.push({
        op: "expectVisible",
        selector,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    expectHidden(selector, timeoutMs) {
      ops.push({
        op: "expectHidden",
        selector,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    expectText(selector, text, opts) {
      ops.push({
        op: "expectText",
        selector,
        text,
        ...(opts?.exact !== undefined ? { exact: opts.exact } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      return builder;
    },
    expectEnabled(selector, timeoutMs) {
      ops.push({
        op: "expectEnabled",
        selector,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    expectDisabled(selector, timeoutMs) {
      ops.push({
        op: "expectDisabled",
        selector,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    expectValue(selector, value, timeoutMs) {
      ops.push({
        op: "expectValue",
        selector,
        value,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    expectCount(selector, count, timeoutMs) {
      ops.push({
        op: "expectCount",
        selector,
        count,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return builder;
    },
    build() {
      return ops.slice();
    },
  };
  return builder;
}

export type BatchInput<T extends string = string> =
  | readonly BatchStepOp[]
  | ((b: BatchBuilder<T>) => BatchBuilder<T> | void);

export function resolveBatchOps<T extends string = string>(input: BatchInput<T>): BatchStepOp[] {
  if (typeof input !== "function") return Array.from(input);
  const builder = createBatchBuilder<T>();
  input(builder);
  return builder.build();
}
