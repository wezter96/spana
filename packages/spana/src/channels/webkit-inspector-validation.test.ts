import { expect, test } from "bun:test";
import { createWebKitInspectorChannel } from "./webkit-inspector.js";

test("rejects malformed inspector timing options", () => {
  for (const timeoutMs of [Number.NaN, Infinity, -Infinity, -1, 0, 2_147_483_648]) {
    expect(() => createWebKitInspectorChannel({ timeoutMs })).toThrow(RangeError);
  }
  expect(() => createWebKitInspectorChannel({ timeoutMs: 1 })).not.toThrow();
  expect(() => createWebKitInspectorChannel({ timeoutMs: 2_147_483_647 })).not.toThrow();
});

test("rejects malformed inspector proxy ports", () => {
  for (const port of [Number.NaN, Infinity, -1, 0, 65_536, 9221.5]) {
    expect(() => createWebKitInspectorChannel({ port })).toThrow(RangeError);
  }
  expect(() => createWebKitInspectorChannel({ port: 1 })).not.toThrow();
  expect(() => createWebKitInspectorChannel({ port: 65_535 })).not.toThrow();
});

test("rejects a blank inspector endpoint URL", () => {
  expect(() => createWebKitInspectorChannel({ endpointUrl: "" })).toThrow(RangeError);
  expect(() => createWebKitInspectorChannel({ endpointUrl: "   " })).toThrow(RangeError);
});
