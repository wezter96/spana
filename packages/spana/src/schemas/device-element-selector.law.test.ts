import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import * as fc from "fast-check";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { DeviceInfo } from "./device.js";
import { Element, ViewHierarchy } from "./element.js";
import {
  and,
  byAltText,
  byCss,
  byLabel,
  byPlaceholder,
  byRole,
  byTitle,
  filterSelector,
  first,
  inFrame,
  isComposableDomSelector,
  isRelativeSelector,
  isSystemUISelector,
  isTestIDSelector,
  last,
  nth,
  or,
  systemUI,
  within,
} from "./selector.js";

const decodeDevice = uncheckedCast<(input: unknown) => unknown>(
  Schema.decodeUnknownSync(DeviceInfo),
);
const decodeElement = uncheckedCast<(input: unknown) => unknown>(
  Schema.decodeUnknownSync(uncheckedCast<never>(Element)),
);
const decodeHierarchy = uncheckedCast<(input: unknown) => unknown>(
  Schema.decodeUnknownSync(uncheckedCast<never>(ViewHierarchy)),
);

const platforms =
  "android ios harmonyos web electron electrobun macos windows linux wasm tvos android-tv".split(
    " ",
  );
const driverTypes =
  "playwright cdp bidi uiautomator2 android-agent apksim wda agent-sim harmonyos appium electron electrobun wasm macos-jxa macos-native macos-background appium-mac2 native-bridge o-negative windows-uia winappdriver android-tv tvos-wda tvos-simctl safaridriver".split(
    " ",
  );
const device = {
  platform: "web",
  deviceId: "device-1",
  name: "Browser",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

describe("DeviceInfo schema", () => {
  test("accepts every platform and driver literal exactly", () => {
    for (const platform of platforms) {
      const input = { ...device, platform };
      expect(decodeDevice(input)).toEqual(input);
    }
    for (const driverType of driverTypes) {
      const input = { ...device, driverType };
      expect(decodeDevice(input)).toEqual(input);
    }
  });

  test("preserves arbitrary valid device fields and finite boundary dimensions", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.boolean(),
        fc.integer({ min: 0, max: 20_000 }),
        fc.integer({ min: 0, max: 20_000 }),
        (deviceId, name, isEmulator, screenWidth, screenHeight) => {
          const input = { ...device, deviceId, name, isEmulator, screenWidth, screenHeight };
          expect(decodeDevice(input)).toEqual(input);
        },
      ),
    );
    for (const dimension of [0, Number.MAX_VALUE, -Number.MAX_VALUE]) {
      expect(
        decodeDevice({ ...device, screenWidth: dimension, screenHeight: dimension }),
      ).toMatchObject({
        screenWidth: dimension,
        screenHeight: dimension,
      });
    }
  });

  test("rejects missing fields, wrong primitive types, unknown literals, and non-finite dimensions", () => {
    const invalid = [
      {},
      { ...device, platform: "web2" },
      { ...device, driverType: "playwright2" },
      { ...device, deviceId: 1 },
      { ...device, name: null },
      { ...device, isEmulator: "false" },
      { ...device, screenWidth: Number.NaN },
      { ...device, screenHeight: Infinity },
      { ...device, screenWidth: -Infinity },
    ];
    for (const input of invalid) expect(() => decodeDevice(input)).toThrow();
    for (const key of Object.keys(device)) {
      const missing = { ...device } as Record<string, unknown>;
      delete missing[key];
      expect(() => decodeDevice(missing)).toThrow();
    }
  });
});

const bounds = fc.record({
  x: fc.integer({ min: -10_000, max: 10_000 }),
  y: fc.integer({ min: -10_000, max: 10_000 }),
  width: fc.integer({ min: 0, max: 10_000 }),
  height: fc.integer({ min: 0, max: 10_000 }),
});
const elementTree = fc.letrec((tie) => ({
  tree: fc.record({
    id: fc.string(),
    text: fc.string(),
    bounds,
    enabled: fc.boolean(),
    visible: fc.boolean(),
    attributes: fc.dictionary(fc.string(), fc.string()),
    children: fc.oneof(
      { depthSize: "small" },
      fc.constant([]),
      fc.array(tie("tree"), { maxLength: 2 }),
    ),
  }),
})).tree;

describe("element hierarchy schemas", () => {
  test("round-trips arbitrary finite recursive element trees", () => {
    fc.assert(
      fc.property(elementTree, (input) => {
        expect(decodeElement(input)).toEqual(input);
      }),
    );
  });

  test("accepts minimal elements and rejects malformed or non-finite nested bounds", () => {
    const minimal = { bounds: { x: 0, y: 0, width: 0, height: 0 } };
    expect(decodeElement(minimal)).toEqual(minimal);
    const nested = { ...minimal, children: [{ bounds: { x: 0, y: 0, width: NaN, height: 1 } }] };
    const missingBounds = { ...minimal, children: [{ id: "child" }] };
    for (const input of [{}, nested, missingBounds, { ...minimal, bounds: null }]) {
      expect(() => decodeElement(input)).toThrow();
    }
  });

  test("view hierarchies require a valid root and finite timestamp", () => {
    const root = { bounds: { x: 1, y: 2, width: 3, height: 4 } };
    expect(decodeHierarchy({ root, timestamp: 0 })).toEqual({ root, timestamp: 0 });
    for (const timestamp of [Number.NaN, Infinity, -Infinity, "0"]) {
      expect(() => decodeHierarchy({ root, timestamp })).toThrow();
    }
    expect(() => decodeHierarchy({ timestamp: 1 })).toThrow();
  });
});

describe("selector factories", () => {
  test("string and RegExp factories preserve their value and options", () => {
    const pattern = /save/i;
    expect(byCss("form input", { within: "root", nth: 0 })).toEqual({
      css: "form input",
      within: "root",
      nth: 0,
    });
    expect(byLabel("Email", { exact: true })).toEqual({ label: "Email", exact: true });
    expect(byPlaceholder(pattern, { exact: false })).toEqual({
      placeholder: pattern,
      exact: false,
    });
    expect(byAltText("Logo")).toEqual({ altText: "Logo" });
    expect(byTitle(pattern, { hasText: "x" })).toEqual({ title: pattern, hasText: "x" });
  });

  test("byRole supports both overloads without dropping role state or modifiers", () => {
    const opts = {
      exact: true,
      level: 2,
      pressed: false,
      checked: true,
      selected: false,
      expanded: true,
      disabled: false,
      includeHidden: true,
      nth: -1,
    };
    expect(byRole("heading", "Title", opts)).toEqual({ role: "heading", name: "Title", ...opts });
    expect(byRole("heading", /Title/, opts)).toEqual({ role: "heading", name: /Title/, ...opts });
    expect(byRole("heading", { name: "Title", ...opts })).toEqual({
      role: "heading",
      name: "Title",
      ...opts,
    });
    expect(byRole("button")).toEqual({ role: "button" });
  });
});

describe("selector composition laws", () => {
  test("and/or flatten only unmodified groups of their own kind", () => {
    const a: string = "a";
    const b: string = "b";
    expect(and(and({ testID: "a" }, "b"), { testID: "c" })).toEqual({
      allOf: [{ testID: "a" }, "b", { testID: "c" }],
    });
    expect(or(or({ testID: "a" }, "b"), { testID: "c" })).toEqual({
      anyOf: [{ testID: "a" }, "b", { testID: "c" }],
    });
    const modifiedAll = { ...and(a), nth: 0 };
    const modifiedAny = { ...or(a), hasText: "" };
    expect(and(modifiedAll, b)).toEqual({ allOf: [modifiedAll, "b"] });
    expect(or(modifiedAny, b)).toEqual({ anyOf: [modifiedAny, "b"] });
    expect(and(uncheckedCast<never>({ allOf: "not-an-array" }), "b")).toEqual(
      uncheckedCast<never>({ allOf: [{ allOf: "not-an-array" }, "b"] }),
    );
    expect(or(uncheckedCast<never>({ anyOf: null }), "b")).toEqual(
      uncheckedCast<never>({ anyOf: [{ anyOf: null }, "b"] }),
    );
    for (const modifier of [
      { within: "root" },
      { frame: "frame" },
      { first: true },
      { last: true },
    ]) {
      const group = { allOf: [a], ...modifier };
      expect(and(uncheckedCast<never>(group), b)).toEqual({ allOf: [group, b] });
    }
    expect(and({ allOf: [a], first: false, last: false }, b)).toEqual({ allOf: [a, b] });
    const pointed = uncheckedCast<never>({ allOf: [a], point: { x: 0, y: 0 }, nth: 0 });
    expect(and(pointed, b)).toEqual({ allOf: [a, b] });
  });

  test("within scopes string children and chains existing scopes in nesting order", () => {
    expect(within("parent", "child")).toEqual({ text: "child", within: "parent" });
    expect(within("outer", within("inner", { testID: "leaf" }))).toEqual({
      testID: "leaf",
      within: { text: "inner", within: "outer" },
    });
  });

  test("inFrame scopes string children and chains nested frames in document order", () => {
    expect(inFrame("frame", "child")).toEqual({ text: "child", frame: "frame" });
    expect(inFrame("outer", inFrame("inner", { testID: "x" }))).toEqual({
      testID: "x",
      frame: { text: "inner", frame: "outer" },
    });
  });

  test("cyclic within and frame scopes fail clearly instead of overflowing the stack", () => {
    interface CyclicScope {
      testID: string;
      within?: CyclicScope;
      frame?: CyclicScope;
    }
    const cyclicWithin: CyclicScope = { testID: "x" };
    cyclicWithin.within = cyclicWithin;
    const cyclicFrame: CyclicScope = { testID: "x" };
    cyclicFrame.frame = cyclicFrame;
    expect(() => within("outer", uncheckedCast<never>(cyclicWithin))).toThrow(
      "selector composition exceeds 128 levels",
    );
    expect(() => inFrame("outer", uncheckedCast<never>(cyclicFrame))).toThrow(
      "selector composition exceeds 128 levels",
    );
  });

  test("composition rejects scopes at the 128-level boundary", () => {
    let withinChild = uncheckedCast<never>({ testID: "x" });
    let frameChild = uncheckedCast<never>({ testID: "x" });
    for (let i = 0; i < 128; i++) {
      withinChild = uncheckedCast<never>({ text: `w${i}`, within: withinChild });
      frameChild = uncheckedCast<never>({ text: `f${i}`, frame: frameChild });
    }
    expect(() => within("outer", withinChild)).toThrow("selector composition exceeds 128 levels");
    expect(() => inFrame("outer", frameChild)).toThrow("selector composition exceeds 128 levels");
  });

  test("point selectors are opaque to every scoping, narrowing, and filtering helper", () => {
    const point = { point: { x: 10, y: -2 } };
    const results = [
      within("parent", point),
      inFrame("frame", point),
      nth(point, 0),
      first(point),
      last(point),
      filterSelector(point, { hasText: "x" }),
    ];
    for (const result of results) expect(result).toBe(point);
  });

  test("nth, first, and last are mutually exclusive for arbitrary indexes", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100, max: 100 }), (index) => {
        expect(nth({ testID: "x", first: true, last: true }, index)).toEqual({
          testID: "x",
          nth: index,
        });
      }),
    );
    expect(first({ testID: "x", nth: 3, last: true })).toEqual({ testID: "x", first: true });
    expect(last({ testID: "x", nth: 3, first: true })).toEqual({ testID: "x", last: true });
  });

  test("filterSelector merges all filter forms without discarding existing modifiers", () => {
    const filter = {
      hasText: "yes",
      hasNotText: /no/,
      has: { text: "child" },
      hasNot: { text: "bad" },
    };
    expect(filterSelector({ testID: "x", nth: 0 }, filter)).toEqual({
      testID: "x",
      nth: 0,
      ...filter,
    });
    expect(filterSelector("text", {})).toEqual({ text: "text" });
  });
});

describe("selector classifiers", () => {
  test("systemUI marks exactly the boolean true, including through relative selectors", () => {
    const marked = systemUI({ text: "Continue", exact: true, nth: 0 });
    expect(marked).toEqual({ text: "Continue", exact: true, nth: 0, systemUI: true });
    expect(isSystemUISelector(marked)).toBe(true);
    expect(isSystemUISelector({ selector: marked, below: "anchor" })).toBe(true);
    for (const flag of [false, 1, "true", null, undefined]) {
      expect(isSystemUISelector(uncheckedCast<never>({ text: "Continue", systemUI: flag }))).toBe(
        false,
      );
    }
    expect(isSystemUISelector("Continue")).toBe(false);
    expect(isSystemUISelector({ selector: { text: "Continue" } })).toBe(false);
  });

  test("relative and testID classifiers follow object shape exactly", () => {
    expect(isRelativeSelector({ selector: "x" })).toBe(true);
    expect(isRelativeSelector({ testID: "x" })).toBe(false);
    expect(isRelativeSelector("x")).toBe(false);
    expect(isTestIDSelector({ testID: "x" })).toBe(true);
    expect(isTestIDSelector({ testID: "x", selector: "relative" })).toBe(false);
    expect(isTestIDSelector({ text: "x" })).toBe(false);
    expect(isTestIDSelector("x")).toBe(false);
  });

  test("composable DOM detection recognizes every composition key and rejects native-only shapes", () => {
    const keys =
      "role css label placeholder altText title anyOf allOf within frame hasText hasNotText has hasNot nth first last".split(
        " ",
      );
    for (const key of keys) {
      expect(isComposableDomSelector(uncheckedCast<never>({ [key]: true }))).toBe(true);
    }
    expect(isComposableDomSelector({ role: "button" })).toBe(true);
    for (const selector of ["text", { testID: "x" }, { text: "x" }, { point: { x: 0, y: 0 } }]) {
      expect(isComposableDomSelector(uncheckedCast<never>(selector))).toBe(false);
    }
    expect(isComposableDomSelector({ selector: { role: "button" } })).toBe(false);
  });
});
