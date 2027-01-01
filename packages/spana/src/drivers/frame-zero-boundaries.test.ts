import { describe, expect, test } from "bun:test";
import { buildAndroidAgentQuery } from "./android-agent/driver.js";
import { buildUiAutomator2Locator } from "./uiautomator2/driver.js";
import { hasSelectorModifiers } from "./playwright-helpers.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

type Selector = Parameters<typeof buildAndroidAgentQuery>[0];

function sel(input: unknown): Selector {
  return uncheckedCast<Selector>(input);
}

describe("frame zero is a complex modifier across every driver", () => {
  test("android-agent: frame 0 selectors reject the fast path", () => {
    expect(buildAndroidAgentQuery(sel({ text: "x", frame: 0 }))).toBeNull();
    expect(buildAndroidAgentQuery(sel({ text: "x", frame: 1 }))).toBeNull();
    expect(buildAndroidAgentQuery(sel({ text: "x" }))).not.toBeNull();
  });

  test("uiautomator2: frame 0 selectors reject the fast path", () => {
    expect(buildUiAutomator2Locator(sel({ testID: "a", frame: 0 }))).toBeNull();
    expect(buildUiAutomator2Locator(sel({ testID: "a" }))).not.toBeNull();
  });

  test("playwright: frame 0 counts as a selector modifier", () => {
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x", frame: 0 }))).toBe(true);
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x" }))).toBe(false);
  });
});

describe("buildAndroidAgentQuery shape boundaries", () => {
  test("string selectors become non-exact text queries", () => {
    expect(buildAndroidAgentQuery(sel("hello"))).toEqual({ text: "hello", exact: false });
  });

  test("exact text only when explicitly true", () => {
    expect(buildAndroidAgentQuery(sel({ text: "a", exact: true }))).toEqual({
      text: "a",
      exact: true,
    });
    expect(buildAndroidAgentQuery(sel({ text: "a" }))).toEqual({ text: "a", exact: false });
  });

  test("accessibilityLabel, testID and type map to their query shapes", () => {
    expect(buildAndroidAgentQuery(sel({ accessibilityLabel: "al" }))).toEqual({
      accessibilityLabel: "al",
    });
    expect(buildAndroidAgentQuery(sel({ testID: "tid" }))).toEqual({ id: "tid" });
    const typed = buildAndroidAgentQuery(sel({ type: "button" }));
    expect(typed).toHaveProperty("classNames");
  });

  test("point selectors and complex modifiers return null", () => {
    expect(buildAndroidAgentQuery(sel({ point: { x: 1, y: 1 } }))).toBeNull();
    expect(buildAndroidAgentQuery(sel({ text: "x", within: { text: "y" } }))).toBeNull();
    expect(buildAndroidAgentQuery(sel({ text: "x", hasText: "y" }))).toBeNull();
  });
});

describe("buildUiAutomator2Locator shape and injection boundaries", () => {
  test("testID maps to id strategy, accessibilityLabel to accessibility id", () => {
    expect(buildUiAutomator2Locator(sel({ testID: "x" }))).toEqual({ strategy: "id", value: "x" });
    expect(buildUiAutomator2Locator(sel({ accessibilityLabel: "y" }))).toEqual({
      strategy: "accessibility id",
      value: "y",
    });
  });

  test("only exact text produces a UiSelector automator query", () => {
    expect(buildUiAutomator2Locator(sel({ text: "a" }))).toBeNull();
    const exact = buildUiAutomator2Locator(sel({ text: "a", exact: true }));
    expect(exact?.strategy).toBe("-android uiautomator");
    expect(exact?.value).toBe('new UiSelector().text("a")');
  });

  test("double quotes and backslashes in text are escaped against UiSelector injection", () => {
    const exact = buildUiAutomator2Locator(sel({ text: 'a"b\\c', exact: true }));
    expect(exact?.value).toBe('new UiSelector().text("a\\"b\\\\c")');
  });

  test("a quote-bearing payload cannot terminate the string early", () => {
    const evil = '"); new UiSelector().text("x';
    const exact = buildUiAutomator2Locator(sel({ text: evil, exact: true }));
    // every embedded quote must be escaped, so the payload stays inside one string literal
    expect(exact?.value).toBe(`new UiSelector().text("\\"); new UiSelector().text(\\"x")`);
  });
});

describe("hasSelectorModifiers playwright boundaries", () => {
  test("nth zero counts as a modifier", () => {
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x", nth: 0 }))).toBe(true);
  });

  test("within/has/first/last count; plain selectors do not", () => {
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x", first: true }))).toBe(true);
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x", last: true }))).toBe(true);
    expect(hasSelectorModifiers(uncheckedCast<never>({ text: "x", within: {} }))).toBe(true);
    expect(hasSelectorModifiers(uncheckedCast<never>({ testID: "a" }))).toBe(false);
  });
});
