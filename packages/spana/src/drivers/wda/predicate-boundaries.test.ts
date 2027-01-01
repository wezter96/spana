import { describe, expect, test } from "bun:test";
import {
  buildWdaNativePredicate,
  buildWdaSystemUIPredicate,
  wdaInlineElementToElement,
  canFastResetLaunch,
} from "./driver.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

type Selector = Parameters<typeof buildWdaNativePredicate>[0];

function sel(input: unknown): Selector {
  return uncheckedCast<Selector>(input);
}

describe("wda predicate injection boundaries", () => {
  test("single quotes in text are escaped", () => {
    const predicate = buildWdaNativePredicate(sel({ text: "it's a 'test'" }));
    expect(predicate).toContain("it\\'s a \\'test\\'");
  });

  test("backslashes double before quote escaping", () => {
    const predicate = buildWdaNativePredicate(sel({ text: "a\\b'c" }));
    expect(predicate).toContain("a\\\\b\\'c");
  });

  test("testID quotes cannot break out of the predicate string", () => {
    const predicate = buildWdaNativePredicate(sel({ testID: "x' OR label == 'y" }));
    expect(predicate).toBe("name == 'x\\' OR label == \\'y'");
  });

  test("accessibilityLabel escapes identically", () => {
    const predicate = buildWdaNativePredicate(sel({ accessibilityLabel: "don't" }));
    expect(predicate).toBe("label == 'don\\'t'");
  });
});

describe("buildWdaNativePredicate shape boundaries", () => {
  test("plain string selectors become non-exact text predicates over label and value", () => {
    const predicate = buildWdaNativePredicate(sel("hello"));
    expect(predicate).toBe("label CONTAINS 'hello' OR value CONTAINS 'hello'");
  });

  test("exact text uses equality operators on both sides", () => {
    const predicate = buildWdaNativePredicate(sel({ text: "hi", exact: true }));
    expect(predicate).toBe("label == 'hi' OR value == 'hi'");
  });

  test("point selectors and complex modifiers return null", () => {
    expect(buildWdaNativePredicate(sel({ point: { x: 1, y: 2 } }))).toBeNull();
    expect(buildWdaNativePredicate(sel({ text: "x", has: { text: "y" } }))).toBeNull();
    expect(buildWdaNativePredicate(sel({ text: "x", hasText: "y" }))).toBeNull();
    expect(buildWdaNativePredicate(sel({ text: "x", within: { text: "y" } }))).toBeNull();
    expect(buildWdaNativePredicate(sel({ text: "x", frame: 0 }))).toBeNull();
  });

  test("systemUI selectors prefer the system predicate", () => {
    const predicate = buildWdaNativePredicate(sel({ systemUI: true, type: "button" }));
    expect(predicate).toBe("type == 'XCUIElementTypeButton'");
  });

  test("type predicates expand multi-type groups", () => {
    const predicate = buildWdaNativePredicate(sel({ type: "textField" }));
    expect(predicate).toContain("XCUIElementTypeSearchField");
  });

  test("unmatched selector shapes return null", () => {
    expect(buildWdaNativePredicate(sel({}))).toBeNull();
  });
});

describe("buildWdaSystemUIPredicate boundaries", () => {
  test("non-systemUI selectors never produce a system predicate", () => {
    expect(buildWdaSystemUIPredicate(sel({ type: "button" }))).toBeNull();
    expect(buildWdaSystemUIPredicate(sel("text"))).toBeNull();
  });

  test("systemUI with complex modifiers falls back to null", () => {
    expect(
      buildWdaSystemUIPredicate(sel({ systemUI: true, type: "button", hasText: "x" })),
    ).toBeNull();
  });
});

describe("wdaInlineElementToElement conversion boundaries", () => {
  test("text fields expose value; non-text types expose text", () => {
    const field = wdaInlineElementToElement(
      uncheckedCast<never>({
        type: "XCUIElementTypeTextField",
        value: "typed",
        rect: { x: 0, y: 0, width: 1, height: 1 },
      }),
    );
    expect(field.value).toBe("typed");
    const button = wdaInlineElementToElement(
      uncheckedCast<never>({
        type: "XCUIElementTypeButton",
        value: "caption",
        rect: { x: 0, y: 0, width: 1, height: 1 },
      }),
    );
    expect(button.text).toBe("caption");
    expect("value" in button).toBe(false);
  });

  test("attribute/value takes precedence over value", () => {
    const el = wdaInlineElementToElement(
      uncheckedCast<never>({
        type: "XCUIElementTypeTextField",
        "attribute/value": "primary",
        value: "secondary",
        rect: { x: 0, y: 0, width: 1, height: 1 },
      }),
    );
    expect(el.value).toBe("primary");
  });

  test("rect coordinates round to integers", () => {
    const el = wdaInlineElementToElement(
      uncheckedCast<never>({ rect: { x: 1.4, y: 2.6, width: 10.5, height: 9.5 } }),
    );
    expect(el.bounds).toEqual({ x: 1, y: 3, width: 11, height: 10 });
  });

  test("missing rect falls back to zero bounds", () => {
    const el = wdaInlineElementToElement(uncheckedCast<never>({}));
    expect(el.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  test("visible defaults true unless explicitly false", () => {
    expect(wdaInlineElementToElement(uncheckedCast<never>({})).visible).toBe(true);
    expect(wdaInlineElementToElement(uncheckedCast<never>({ visible: false })).visible).toBe(false);
    expect(wdaInlineElementToElement(uncheckedCast<never>({ visible: true })).visible).toBe(true);
  });

  test("clickable membership is exact per type", () => {
    const button = wdaInlineElementToElement(
      uncheckedCast<never>({ type: "XCUIElementTypeButton" }),
    );
    expect(button.clickable).toBe(true);
    const text = wdaInlineElementToElement(
      uncheckedCast<never>({ type: "XCUIElementTypeStaticText" }),
    );
    expect(text.clickable).toBe(false);
    const unknown = wdaInlineElementToElement(uncheckedCast<never>({}));
    expect("clickable" in unknown).toBe(false);
  });
});

describe("canFastResetLaunch decision boundaries", () => {
  const base = {
    hasLaunchedOnce: true,
    appStopped: false,
    domConnected: true,
  };

  test("fast path requires launch history, live app, and dom connection", () => {
    expect(canFastResetLaunch(base)).toBe(true);
    expect(canFastResetLaunch({ ...base, hasLaunchedOnce: false })).toBe(false);
    expect(canFastResetLaunch({ ...base, appStopped: true })).toBe(false);
    expect(canFastResetLaunch({ ...base, domConnected: false })).toBe(false);
  });

  test("explicit opt-out wins", () => {
    expect(canFastResetLaunch({ ...base, fastWebViewReset: false })).toBe(false);
    expect(canFastResetLaunch({ ...base, fastWebViewReset: true })).toBe(true);
  });

  test("deep links, keychain clears, device state and launch args force native launch", () => {
    expect(canFastResetLaunch({ ...base, opts: uncheckedCast<never>({ deepLink: "x" }) })).toBe(
      false,
    );
    expect(
      canFastResetLaunch({ ...base, opts: uncheckedCast<never>({ clearKeychain: true }) }),
    ).toBe(false);
    expect(
      canFastResetLaunch({ ...base, opts: uncheckedCast<never>({ launchArguments: { A: "1" } }) }),
    ).toBe(false);
    expect(
      canFastResetLaunch({ ...base, opts: uncheckedCast<never>({ launchArguments: {} }) }),
    ).toBe(true);
  });
});
