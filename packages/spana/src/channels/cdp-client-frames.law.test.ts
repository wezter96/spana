import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  buildFrameScriptExpression,
  composeFrameTransform,
  extractEvalResponseValue,
  extractFrameSelectorHints,
  filterChildSessionsBySpecs,
  flattenCdpFrameTree,
  isContextDestroyedMessage,
  matchesCdpSession,
  matchInfoToFrame,
  pushUniqueResolvedFrame,
  raceFirstNonEmptyMatches,
  selectCdpTarget,
  type FlatCdpFrame,
} from "./cdp-client-frames.js";
import type {
  CdpChildSessionInfo,
  CdpFrameTreeNode,
  CdpTargetDescriptor,
} from "./cdp-client-types.js";
import type { DomElementMatch } from "./dom-channel.js";

const domMatch = (id: string): DomElementMatch => ({
  id,
  rect: { x: 0, y: 0, width: 10, height: 10 },
  scrollX: 0,
  scrollY: 0,
  devicePixelRatio: 1,
  viewportWidth: 100,
  viewportHeight: 100,
  visible: true,
  enabled: true,
  clickable: true,
});

const frame = (id: string, extra: Partial<FlatCdpFrame> = {}): FlatCdpFrame => ({
  id,
  url: "",
  name: "",
  ...extra,
});

const cdpTarget = (id: string, type: string, visible?: boolean): CdpTargetDescriptor => ({
  id,
  type,
  title: id,
  url: `https://a.test/${id}`,
  webSocketDebuggerUrl: `ws://${id}`,
  ...(visible === undefined ? {} : { description: JSON.stringify({ visible }) }),
});

describe("cdp frame helper laws and adversarial contracts", () => {
  test("context-destruction classification is exact", () => {
    expect(isContextDestroyedMessage("Execution context was destroyed")).toBe(true);
    expect(isContextDestroyedMessage("Cannot find context with specified id")).toBe(true);
    expect(isContextDestroyedMessage("Inspected target navigated or closed")).toBe(true);
    expect(isContextDestroyedMessage("Execution context was paused")).toBe(false);
  });

  test("session matching treats absent ids as the main session but keeps distinct ids apart", () => {
    expect(matchesCdpSession(undefined, null)).toBe(true);
    expect(matchesCdpSession(undefined, "")).toBe(true);
    expect(matchesCdpSession("", null)).toBe(true);
    expect(matchesCdpSession("a", "a")).toBe(true);
    expect(matchesCdpSession("a", "b")).toBe(false);
    expect(matchesCdpSession(undefined, "b")).toBe(false);
  });

  test("evaluation responses prefer exception details and otherwise return exact values", () => {
    expect(extractEvalResponseValue({ result: { value: 0 } })).toBe(0);
    expect(extractEvalResponseValue({ result: { value: false } })).toBe(false);
    expect(() =>
      extractEvalResponseValue({
        result: { value: 1, description: "fallback" },
        exceptionDetails: { exception: { description: "boom\nstack" } },
      }),
    ).toThrow("CDP evaluate failed: boom\nstack");
    expect(() =>
      extractEvalResponseValue({
        result: { value: 1, description: "legacy throw" },
        wasThrown: true,
      }),
    ).toThrow("CDP evaluate failed: legacy throw");
  });

  test("frame trees flatten in preorder with inherited parents and malformed defaults", () => {
    const tree: CdpFrameTreeNode[] = [
      {
        frame: { id: "a", url: "https://a.test" },
        childFrames: [
          { frame: { id: "b", name: "bee" } },
          { childFrames: [{ frame: { id: "orphan" } }] },
        ],
      },
      { frame: { id: "c", parentId: "explicit" } },
    ];

    expect(flattenCdpFrameTree(tree, "top")).toEqual([
      { id: "a", parentId: "top", url: "https://a.test", name: "" },
      { id: "b", parentId: "a", url: "", name: "bee" },
      { id: "orphan", url: "", name: "" },
      { id: "c", parentId: "explicit", url: "", name: "" },
    ]);
  });

  test("deep frame trees flatten without recursive stack growth", () => {
    let node: CdpFrameTreeNode = { frame: { id: "f5000" } };
    for (let i = 4_999; i >= 1; i -= 1) {
      node = { frame: { id: `f${i}` }, childFrames: [node] };
    }

    const flat = flattenCdpFrameTree([node], "top");
    expect(flat).toHaveLength(5_000);
    expect(flat[0]?.id).toBe("f1");
    expect(flat.at(-1)?.id).toBe("f5000");
  });

  test("cyclic malformed frame trees terminate instead of recursing forever", () => {
    const child: { frame: { id: string }; childFrames?: CdpFrameTreeNode[] } = {
      frame: { id: "child" },
    };
    const root: CdpFrameTreeNode = { frame: { id: "root" }, childFrames: [child] };
    child.childFrames = [root];

    expect(flattenCdpFrameTree([root], "top").map((f) => f.id)).toEqual(["root", "child"]);

    const malformedNested: CdpFrameTreeNode = JSON.parse(
      '{"frame":{"id":"outer"},"childFrames":[{"frame":{"id":"inner"},"childFrames":{}}]}',
    );
    expect(
      flattenCdpFrameTree([malformedNested], "top")
        .map((f) => f.id)
        .join(","),
    ).toBe("outer,inner");
    const malformedRoot: CdpFrameTreeNode[] = JSON.parse("{}");
    expect(flattenCdpFrameTree(malformedRoot, "top")).toEqual([]);
  });

  test("exact frame ids win before srcdoc, name, url, and origin fallbacks", () => {
    const exact = frame("exact", { url: "https://other.test/exact" });
    const named = frame("named", { name: "same" });
    expect(matchInfoToFrame({ frameId: "exact", src: "", name: "same" }, [named, exact])).toBe(
      exact,
    );
    expect(
      matchInfoToFrame({ src: "", name: "same", isSrcdoc: true }, [
        frame("srcdoc-other", { url: "about:srcdoc", name: "other" }),
        frame("srcdoc", { url: "about:srcdoc", name: "same" }),
      ])?.id,
    ).toBe("srcdoc");
  });

  test("URL path prefixes do not confuse sibling iframe paths", () => {
    const wrong = frame("wrong", { url: "https://app.test/embed2" });
    const right = frame("right", { url: "https://app.test/embed" });

    expect(matchInfoToFrame({ src: "https://app.test/embed", name: "" }, [wrong, right])?.id).toBe(
      "right",
    );

    const firstSibling = frame("first", { url: "https://app.test/first" });
    const secondSibling = frame("second", { url: "https://app.test/second" });
    expect(
      matchInfoToFrame({ src: "https://app.test/missing", name: "" }, [
        firstSibling,
        secondSibling,
      ]),
    ).toBeUndefined();
    expect(
      matchInfoToFrame({ src: "https://app.test/missing", name: "" }, [secondSibling])?.id,
    ).toBe("second");

    const sessions: CdpChildSessionInfo[] = [
      { sessionId: "wrong", targetId: "wrong", url: "https://app.test/embed2" },
      { sessionId: "right", targetId: "right", url: "https://app.test/embed" },
    ];
    expect(
      (filterChildSessionsBySpecs(sessions, new Set(), ["https://app.test/embed"], []) ?? []).map(
        (s) => s.sessionId,
      ),
    ).toEqual(["right"]);
  });

  test("session filters prefer exact target ids and then URL hints in order", () => {
    const sessions: CdpChildSessionInfo[] = [
      { sessionId: "one", targetId: "frame-one", url: "https://a.test/one" },
      { sessionId: "two", targetId: "frame-two", url: "https://a.test/two" },
    ];
    expect(
      (filterChildSessionsBySpecs(sessions, new Set(["frame-two"]), [], []) ?? []).map(
        (s) => s.sessionId,
      ),
    ).toEqual(["two"]);
    const hintMatches = filterChildSessionsBySpecs(sessions, new Set(["missing"]), [], ["two"]);
    expect(hintMatches?.map((session) => session.sessionId)).toEqual(["two"]);
    expect(filterChildSessionsBySpecs(sessions, new Set(), [], [])).toBeNull();
  });

  test("frame transforms compose parent scale and child scale multiplicatively", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1_000, max: 1_000, noNaN: true }),
        fc.double({ min: -1_000, max: 1_000, noNaN: true }),
        fc.double({ min: -100, max: 100, noNaN: true }),
        fc.double({ min: -100, max: 100, noNaN: true }),
        fc.double({ min: -1_000, max: 1_000, noNaN: true }),
        fc.double({ min: -1_000, max: 1_000, noNaN: true }),
        fc.double({ min: -100, max: 100, noNaN: true }),
        fc.double({ min: -100, max: 100, noNaN: true }),
        (px, py, psx, psy, cx, cy, csx, csy) => {
          expect(
            composeFrameTransform(
              { x: px, y: py, scaleX: psx, scaleY: psy },
              { x: cx, y: cy, scaleX: csx, scaleY: csy },
            ),
          ).toEqual({
            x: px + cx * psx,
            y: py + cy * psy,
            scaleX: psx * csx,
            scaleY: psy * csy,
          });
        },
      ),
    );
  });

  test("duplicate resolved frames keep their first offset", () => {
    const out: Parameters<typeof pushUniqueResolvedFrame>[0] = [];
    const match = frame("same", { url: "https://a.test" });
    pushUniqueResolvedFrame(out, match, { x: 1, y: 2 });
    pushUniqueResolvedFrame(out, match, { x: 9, y: 9 });
    pushUniqueResolvedFrame(out, undefined, { x: 3, y: 4 });
    expect(out).toEqual([{ frameId: "same", url: "https://a.test", offset: { x: 1, y: 2 } }]);
  });

  test("selector hints preserve field order and drop empty strings", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.string(),
        fc.string(),
        (css, testID, label, text) => {
          expect(
            extractFrameSelectorHints({ css, testID, accessibilityLabel: label, text }),
          ).toEqual([css, testID, label, text].filter((value) => value.length > 0));
        },
      ),
    );
    expect(extractFrameSelectorHints("iframe[name=x]")).toEqual(["iframe[name=x]"]);
    expect(extractFrameSelectorHints(null)).toEqual([]);
  });

  test("frame scripts serialize functions with document, window, then user args", () => {
    const expression = buildFrameScriptExpression(
      (doc: unknown, win: unknown, first: unknown, second: unknown) => [doc, win, first, second],
      [1, "two"],
    );
    expect(expression).toContain("(document, window, 1,");
    expect(expression).toContain('"two"');
    expect(buildFrameScriptExpression("document.title", [])).toContain("document.title");
  });

  test("empty and rejected selector racers settle as no matches", async () => {
    const state = { done: false };
    const empty = await raceFirstNonEmptyMatches([], state);
    expect(empty).toEqual([]);
    expect(state.done).toBe(true);

    const rejectedState = { done: false };
    const rejected = await raceFirstNonEmptyMatches(
      [Promise.reject(new Error("frame disappeared"))],
      rejectedState,
    );
    expect(rejected).toEqual([]);
    expect(rejectedState.done).toBe(true);
  });

  test("the first non-empty race result wins over empty completions", async () => {
    const hit = [domMatch("hit")];
    const state = { done: false };
    const raced = await raceFirstNonEmptyMatches(
      [Promise.resolve([]), Promise.resolve(hit), Promise.resolve([domMatch("late")])],
      state,
    );
    expect(raced).toBe(hit);
    expect(state.done).toBe(true);
  });

  test("target selection honors matching filters, falls back to visible pages, and clones stateful regexes", () => {
    const targets = [
      cdpTarget("worker", "service_worker"),
      cdpTarget("hidden", "page", false),
      cdpTarget("visible", "page", true),
    ];
    expect(selectCdpTarget(targets)?.id).toBe("visible");
    expect(selectCdpTarget(targets, "missing")?.id).toBe("visible");
    expect(selectCdpTarget(targets, "worker")?.id).toBe("worker");
  });
});
