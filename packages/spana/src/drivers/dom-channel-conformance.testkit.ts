import { expect } from "bun:test";
import { byCss, byRole, inFrame, within, type Selector } from "../schemas/selector.js";
import {
  buildDomFillScript,
  buildDomFocusScript,
  buildDomQueryScript,
  buildDomScrollIntoViewScript,
  buildDomTapScript,
  buildDomWaitForHiddenScript,
  buildDomWaitForMatchScript,
  buildDomWaitForSelectorScript,
  type DomChannel,
  type DomElementMatch,
} from "../channels/dom-channel.js";

/** Transport-neutral adapter used by the mocked DOM channel conformance suite. */
export interface DomChannelConformanceAdapter {
  readonly channel: DomChannel;
  /** Queue the value returned by the next real DOM-operation evaluation. */
  queueResult(value: unknown): void;
  /** Exact in-page scripts sent to the transport, in send order. */
  evaluations(): readonly string[];
  /** Raw outbound transport payload text, for methods that do not use in-page evaluation. */
  outboundText(): string;
  close(): Promise<void>;
}

type ConformanceTestRegistrar = (name: string, fn: () => void | Promise<void>) => void;
type AdapterFactory = () => Promise<DomChannelConformanceAdapter>;

const CONFORMANCE_MATCH: DomElementMatch = {
  id: "save-button",
  text: "Save changes",
  textContent: "Save changes",
  value: "save",
  accessibilityLabel: "Save changes",
  accessibleDescription: "Persist the checkout form",
  tag: "button",
  role: "button",
  rect: { x: 12, y: 24, width: 96, height: 32 },
  scrollX: 0,
  scrollY: 0,
  devicePixelRatio: 2,
  viewportWidth: 390,
  viewportHeight: 844,
  enabled: true,
  visible: true,
  clickable: true,
  focused: false,
  checked: false,
  editable: false,
  empty: false,
  className: "primary action",
  attributes: {
    "data-testid": "save-button",
    "aria-label": "Save changes",
  },
  inShadowDom: true,
  inIframe: true,
};

async function withAdapter(
  makeAdapter: AdapterFactory,
  run: (adapter: DomChannelConformanceAdapter) => Promise<void>,
): Promise<void> {
  const adapter = await makeAdapter();
  try {
    await run(adapter);
  } finally {
    await adapter.close();
  }
}

function missingMethod(channel: DomChannel, name: string): never {
  throw new Error(`DOM channel "${channel.kind}" is missing required conformance method ${name}`);
}

function expectEvaluation(adapter: DomChannelConformanceAdapter, expected: string): void {
  expect(adapter.evaluations()).toContain(expected);
}

/**
 * Shared protocol-level conformance cases for DOM channels. The adapters fake only the transport
 * boundary (CDP/BiDi/bridge socket); the channel implementation and generated in-page scripts are real.
 */
export function registerDomChannelConformanceTests(
  test: ConformanceTestRegistrar,
  makeAdapter: AdapterFactory,
): void {
  test("serializes composable selectors and preserves element matches", async () => {
    await withAdapter(makeAdapter, async (adapter) => {
      const selector = inFrame(
        byCss("iframe.payment"),
        within(byCss("form.checkout"), byRole("button", { name: /save changes/i, exact: true })),
      );
      adapter.queueResult([CONFORMANCE_MATCH]);

      const result = await adapter.channel.query(selector);

      expect(result).toEqual([CONFORMANCE_MATCH]);
      const expectedScript = buildDomQueryScript(selector);
      expectEvaluation(adapter, expectedScript);
      expect(expectedScript).toContain("__spanaRegex");
      expect(expectedScript).toContain("within");
      expect(expectedScript).toContain("frame");
    });
  });

  test("uses the same one-round-trip DOM action scripts", async () => {
    await withAdapter(makeAdapter, async (adapter) => {
      const selector: Selector = within(byCss("form.checkout"), byCss("input[type='email']"));
      const fillOptions = { timeoutMs: 654, verifyDelayMs: 25, checkHitTest: false };

      adapter.queueResult(true);
      expect(await adapter.channel.tapDom(selector)).toBe(true);
      expectEvaluation(adapter, buildDomTapScript(selector));

      if (!adapter.channel.fillDom) missingMethod(adapter.channel, "fillDom");
      const fillDom = adapter.channel.fillDom.bind(adapter.channel);
      adapter.queueResult(true);
      expect(await fillDom(selector, "person@example.com", fillOptions)).toBe(true);
      expectEvaluation(adapter, buildDomFillScript(selector, "person@example.com", fillOptions));

      if (!adapter.channel.focusDom) missingMethod(adapter.channel, "focusDom");
      const focusDom = adapter.channel.focusDom.bind(adapter.channel);
      adapter.queueResult(true);
      expect(await focusDom(selector)).toBe(true);
      expectEvaluation(adapter, buildDomFocusScript(selector));

      adapter.queueResult(CONFORMANCE_MATCH);
      expect(await adapter.channel.scrollIntoView?.(selector)).toEqual(CONFORMANCE_MATCH);
      expectEvaluation(adapter, buildDomScrollIntoViewScript(selector));
    });
  });

  test("uses the same reactive wait and assertion scripts", async () => {
    await withAdapter(makeAdapter, async (adapter) => {
      const selector: Selector = within(byCss("form.checkout"), byCss("input[type='email']"));
      const waitOptions = {
        timeoutMs: 432,
        forAction: true,
        stableFrames: 0,
        checkHitTest: false,
        waitForAppReady: false,
      };
      if (!adapter.channel.waitForSelector) missingMethod(adapter.channel, "waitForSelector");
      const waitForSelector = adapter.channel.waitForSelector.bind(adapter.channel);
      adapter.queueResult([CONFORMANCE_MATCH]);
      expect(await waitForSelector(selector, waitOptions)).toEqual([CONFORMANCE_MATCH]);
      expectEvaluation(adapter, buildDomWaitForSelectorScript(selector, waitOptions));

      if (!adapter.channel.waitForHidden) missingMethod(adapter.channel, "waitForHidden");
      const waitForHidden = adapter.channel.waitForHidden.bind(adapter.channel);
      const hiddenOptions = { timeoutMs: 321 };
      adapter.queueResult(true);
      expect(await waitForHidden(selector, hiddenOptions)).toBe(true);
      expectEvaluation(adapter, buildDomWaitForHiddenScript(selector, hiddenOptions));

      if (!adapter.channel.waitForMatch) missingMethod(adapter.channel, "waitForMatch");
      const waitForMatch = adapter.channel.waitForMatch.bind(adapter.channel);
      const matchOptions = {
        timeoutMs: 432,
        kind: "matchesText" as const,
        patternSource: "^save",
        patternFlags: "i",
        visibleOnly: true,
      };
      const matchResult = { matched: true, actual: "Save changes" };
      adapter.queueResult(matchResult);
      expect(await waitForMatch(selector, matchOptions)).toEqual(matchResult);
      expectEvaluation(adapter, buildDomWaitForMatchScript(selector, matchOptions));
    });
  });

  test("rejects malformed query results consistently", async () => {
    await withAdapter(makeAdapter, async (adapter) => {
      adapter.queueResult({ not: "an array" });
      expect(await adapter.channel.query(byCss("button"))).toEqual([]);
    });
  });

  test("cleanup is idempotent", async () => {
    await withAdapter(makeAdapter, async (adapter) => {
      await adapter.close();
      await adapter.close();
    });
  });
}
