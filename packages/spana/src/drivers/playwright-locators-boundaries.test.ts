import { describe, expect, test } from "bun:test";
import {
  isDomElementMatch,
  isDomWaitForMatchResult,
  parseDialogType,
  parseDomElementMatches,
  resolvePlaywrightLocator,
  selectorToFrameCss,
  splitFrameSelector,
  type PlaywrightLocatorScope,
} from "./playwright-locators.js";
import { uncheckedCast } from "../core/unchecked-generic.js";

function sel(input: unknown): Parameters<typeof selectorToFrameCss>[0] {
  return uncheckedCast<Parameters<typeof selectorToFrameCss>[0]>(input);
}

describe("selectorToFrameCss shape boundaries", () => {
  test("string selectors pass through verbatim", () => {
    expect(selectorToFrameCss(sel("iframe.main"))).toBe("iframe.main");
  });

  test("css/testID/accessibilityLabel map to their css forms", () => {
    expect(selectorToFrameCss(sel({ css: "iframe#x" }))).toBe("iframe#x");
    expect(selectorToFrameCss(sel({ testID: "fid" }))).toBe('[data-testid="fid"]');
    expect(selectorToFrameCss(sel({ accessibilityLabel: "al" }))).toBe(
      '[aria-label="al"], iframe[title="al"]',
    );
  });

  test("unmatched shapes fall back to bare iframe", () => {
    expect(selectorToFrameCss(sel({ text: "x" }))).toBe("iframe");
    expect(selectorToFrameCss(sel({ point: { x: 1, y: 2 } }))).toBe("iframe");
    expect(selectorToFrameCss(sel({}))).toBe("iframe");
  });

  test("double quotes in attribute values cannot break out of the selector", () => {
    const evil = '"] , body[data-ok="yes';
    const wellFormedAttrString = /^(?:iframe)?\[[a-z-]+="(?:[^"\\]|\\.)*"\]$/;
    const testid = selectorToFrameCss(sel({ testID: evil }));
    expect(wellFormedAttrString.test(testid)).toBe(true);
    const label = selectorToFrameCss(sel({ accessibilityLabel: evil }));
    const pairForm = /^\[aria-label="(?:[^"\\]|\\.)*"\], iframe\[title="(?:[^"\\]|\\.)*"\]$/;
    expect(pairForm.test(label)).toBe(true);
  });

  test("backslashes are escaped before quotes in frame attribute values", () => {
    expect(selectorToFrameCss(sel({ testID: 'a\\"b' }))).toBe(String.raw`[data-testid="a\\\"b"]`);
    expect(selectorToFrameCss(sel({ testID: "x\\" }))).toBe(String.raw`[data-testid="x\\"]`);
    expect(selectorToFrameCss(sel({ accessibilityLabel: 'a\\"b' }))).toBe(
      String.raw`[aria-label="a\\\"b"], iframe[title="a\\\"b"]`,
    );
    expect(selectorToFrameCss(sel({ accessibilityLabel: "x\\" }))).toBe(
      String.raw`[aria-label="x\\"], iframe[title="x\\"]`,
    );
  });

  test("role css fallback escapes backslashes before quotes", () => {
    const selectors: string[] = [];
    const scope = uncheckedCast<PlaywrightLocatorScope>({
      locator: (selector: string) => {
        selectors.push(selector);
        return {};
      },
    });
    resolvePlaywrightLocator(scope, { role: 'custom"role\\' });
    expect(selectors).toEqual([String.raw`[role="custom\"role\\"]`]);
  });
});

describe("parseDialogType exhaustive mapping", () => {
  test("the four real dialog types pass through", () => {
    for (const t of ["alert", "beforeunload", "confirm", "prompt"] as const) {
      expect(parseDialogType(t)).toBe(t);
    }
  });

  test("unknown and hostile types collapse to alert", () => {
    expect(parseDialogType("")).toBe("alert");
    expect(parseDialogType("ALERT")).toBe("alert");
    expect(parseDialogType("javascript")).toBe("alert");
    expect(parseDialogType("beforeUnload")).toBe("alert");
  });
});

describe("splitFrameSelector boundaries", () => {
  test("frame-bearing selectors split into frame plus remainder", () => {
    const out = splitFrameSelector(sel({ text: "x", frame: { css: "iframe" } }));
    expect(out).not.toBeNull();
    expect(out?.frame).toEqual({ css: "iframe" });
    expect(out?.inner).toEqual({ text: "x" });
    expect(out && typeof out.inner === "object" && !("frame" in out.inner)).toBe(true);
  });

  test("string, frameless and falsy-frame selectors return null", () => {
    expect(splitFrameSelector(sel("plain"))).toBeNull();
    expect(splitFrameSelector(sel({ text: "x" }))).toBeNull();
    expect(splitFrameSelector(sel({ text: "x", frame: "" }))).toBeNull();
  });

  test("other modifiers survive into the inner selector", () => {
    const out = splitFrameSelector(sel({ testID: "a", nth: 2, frame: "iframe" }));
    expect(out?.inner).toEqual({ testID: "a", nth: 2 });
  });
});

describe("isDomElementMatch / parseDomElementMatches hostile shapes", () => {
  test("rect requires all four numeric fields plus boolean visible and enabled", () => {
    expect(
      isDomElementMatch({
        rect: { x: 0, y: 0, width: 1, height: 1 },
        visible: true,
        enabled: false,
      }),
    ).toBe(true);
    expect(
      isDomElementMatch({ rect: { x: 0, y: 0, width: 1 }, visible: true, enabled: true }),
    ).toBe(false);
    expect(
      isDomElementMatch({
        rect: { x: "0", y: 0, width: 1, height: 1 },
        visible: true,
        enabled: true,
      }),
    ).toBe(false);
    expect(
      isDomElementMatch({
        rect: { x: 0, y: 0, width: 1, height: 1 },
        visible: "yes",
        enabled: true,
      }),
    ).toBe(false);
  });

  test("nulls, arrays and primitives are never matches", () => {
    expect(isDomElementMatch(null)).toBe(false);
    expect(isDomElementMatch([])).toBe(false);
    expect(isDomElementMatch("x")).toBe(false);
    expect(isDomElementMatch({ rect: null })).toBe(false);
  });

  test("parseDomElementMatches drops every malformed member", () => {
    const good = { rect: { x: 0, y: 0, width: 1, height: 1 }, visible: true, enabled: true };
    const mixed: unknown = [good, null, { rect: {} }, "junk", good];
    const out = parseDomElementMatches(
      uncheckedCast<Parameters<typeof parseDomElementMatches>[0]>(mixed),
    );
    expect(out.length).toBe(2);
    expect(out[0]?.rect).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(out[1]?.enabled).toBe(true);
  });

  test("non-array inputs produce empty results", () => {
    expect(parseDomElementMatches(null)).toEqual([]);
    expect(parseDomElementMatches({})).toEqual([]);
    expect(parseDomElementMatches("x")).toEqual([]);
    expect(parseDomElementMatches(true)).toEqual([]);
    expect(parseDomElementMatches(undefined)).toEqual([]);
  });
});

describe("isDomWaitForMatchResult boundaries", () => {
  test("requires a boolean matched field", () => {
    expect(isDomWaitForMatchResult({ matched: true })).toBe(true);
    expect(isDomWaitForMatchResult({ matched: false, extra: 1 })).toBe(true);
    expect(isDomWaitForMatchResult({ matched: 1 })).toBe(false);
    expect(isDomWaitForMatchResult({})).toBe(false);
    expect(isDomWaitForMatchResult(null)).toBe(false);
  });
});
