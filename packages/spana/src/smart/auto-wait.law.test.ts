import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import fc from "fast-check";
import { runEffectPromise } from "../effect/runtime.js";
import { DriverError } from "../errors.js";
import type {
  DomChannel,
  DomElementMatch,
  DomWaitForSelectorOptions,
} from "../channels/dom-channel.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import { isRecord } from "../core/type-guards.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { waitForActionElement, waitForElement, waitForNotVisible } from "./auto-wait.js";
const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "playwright",
  name: "Chromium",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

const root: Element = {
  bounds: { x: 0, y: 0, width: 100, height: 50 },
  children: [],
  visible: true,
  clickable: true,
};

function isElement(value: unknown): value is Element {
  return isRecord(value) && isRecord(value["bounds"]);
}

const parse = (raw: string): Element => {
  const parsed: unknown = JSON.parse(raw);
  if (!isElement(parsed)) throw new Error("invalid hierarchy");
  return parsed;
};

function createDriver(): { driver: RawDriverService; getDumpCount: () => number } {
  let dumpCount = 0;
  const driver: RawDriverService = {
    dumpHierarchy: Effect.sync(() => {
      dumpCount += 1;
      return JSON.stringify(root);
    }),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "not implemented" })),
  };
  return { driver, getDumpCount: () => dumpCount };
}

function createDomChannel(overrides: Partial<DomChannel>): DomChannel {
  return {
    kind: "playwright",
    isConnected: () => true,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    evaluate: () => Promise.reject(new Error("not implemented")),
    query: () => Promise.resolve([]),
    tapDom: () => Promise.resolve(false),
    ...overrides,
  };
}

function createMatch(): DomElementMatch {
  return {
    id: "cta",
    tag: "button",
    text: "Ready",
    rect: { x: 1, y: 2, width: 30, height: 20 },
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    viewportWidth: 1280,
    viewportHeight: 720,
    visible: true,
    enabled: true,
    clickable: true,
  };
}

describe("auto wait reactive hidden laws", () => {
  test("a true hidden answer resolves in one reactive round trip", async () => {
    const calls: number[] = [];
    const { driver, getDumpCount } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForHidden: (_selector, opts) => {
          calls.push(opts?.timeoutMs ?? -1);
          return Promise.resolve(true);
        },
      }),
    };

    await runEffectPromise(
      waitForNotVisible(driverWithDom, { testID: "loading" }, parse, {
        timeout: 100,
        platform: "web",
      }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBeGreaterThan(0);
    expect(calls[0]).toBeLessThanOrEqual(100);
    expect(getDumpCount()).toBe(0);
  });

  test("false hidden answers at the deadline produce the exact visibility timeout", async () => {
    let calls = 0;
    const { driver, getDumpCount } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForHidden: async (_selector, opts) => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, opts?.timeoutMs ?? 0));
          return false;
        },
      }),
    };

    const message = await rejectionOf(
      runEffectPromise(
        waitForNotVisible(driverWithDom, { testID: "loading" }, parse, {
          timeout: 20,
          pollInterval: 1000,
          initialPollInterval: 1000,
          platform: "web",
        }),
      ),
    );
    expect(message).toBe('Element still visible after 20ms — selector: testID: "loading"');
    expect(calls).toBeGreaterThan(0);
    expect(getDumpCount()).toBe(0);
  });

  test("context closure is non-retryable and does not fall back to native polling", async () => {
    let calls = 0;
    const { driver, getDumpCount } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForHidden: () => {
          calls += 1;
          return Promise.reject(new Error("Execution context closed"));
        },
      }),
    };

    const message = await rejectionOf(
      runEffectPromise(
        waitForNotVisible(driverWithDom, { testID: "loading" }, parse, {
          timeout: 100,
          platform: "web",
        }),
      ),
    );
    expect(message).toBe("Execution context closed");
    expect(calls).toBe(1);
    expect(getDumpCount()).toBe(0);
  });

  test("ordinary hidden-channel errors exhaust the reactive path before polling fallback", async () => {
    let calls = 0;
    let queries = 0;
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        query: () => {
          queries += 1;
          return Promise.resolve([]);
        },
        waitForHidden: () => {
          calls += 1;
          return Promise.reject(new Error("temporary channel failure"));
        },
      }),
    };

    await runEffectPromise(
      waitForNotVisible(driverWithDom, { testID: "missing" }, parse, {
        timeout: 100,
        pollInterval: 100,
        initialPollInterval: 100,
        platform: "web",
      }),
    );

    expect(calls).toBeGreaterThan(1);
    expect(queries).toBe(1);
  });

  test("invalid timing options never invoke hidden waits or hierarchy dumps", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant(Number.NaN), fc.constant(Infinity), fc.integer({ max: -1 })),
        async (timeout) => {
          let hiddenCalls = 0;
          const { driver, getDumpCount } = createDriver();
          const driverWithDom = {
            ...driver,
            domChannel: createDomChannel({
              waitForHidden: () => {
                hiddenCalls += 1;
                return Promise.resolve(true);
              },
            }),
          };
          const message = await rejectionOf(
            runEffectPromise(
              waitForNotVisible(driverWithDom, { testID: "loading" }, parse, {
                timeout,
                platform: "web",
              }),
            ),
          );
          expect(message).toContain("timeout must be a non-negative finite number");
          expect(hiddenCalls).toBe(0);
          expect(getDumpCount()).toBe(0);
        },
      ),
    );
  });
});

describe("auto wait reactive selector laws", () => {
  test("action waits forward exact actionability options to the in-page fast path", async () => {
    const seen: DomWaitForSelectorOptions[] = [];
    const { driver, getDumpCount } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: (_selector, opts) => {
          seen.push({ ...opts });
          return Promise.resolve([createMatch()]);
        },
      }),
    };

    const element = await runEffectPromise(
      waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
        timeout: 500,
        platform: "web",
        checkHitTest: false,
        failFastWhenIdle: true,
        idleQuietMs: 77,
        idleStreams: "quiet-after-message",
        actionStableFrames: 3,
        armTapGuard: true,
      }),
    );

    expect(element.id).toBe("cta");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      forAction: true,
      checkHitTest: false,
      failFastWhenIdle: true,
      idleQuietMs: 77,
      idleStreams: "quiet-after-message",
      stableFrames: 3,
      armTapGuard: true,
    });
    expect(seen[0]?.force).toBeUndefined();
    expect(seen[0]?.timeoutMs).toBeGreaterThan(0);
    expect(seen[0]?.timeoutMs).toBeLessThanOrEqual(500);
    expect(getDumpCount()).toBe(0);
  });

  test("force mode disables hit testing and stability without arming the tap guard", async () => {
    const seen: DomWaitForSelectorOptions[] = [];
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: (_selector, opts) => {
          seen.push({ ...opts });
          return Promise.resolve([createMatch()]);
        },
      }),
    };

    await runEffectPromise(
      waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
        timeout: 500,
        platform: "web",
        force: true,
        checkHitTest: true,
        actionStableFrames: 9,
        armTapGuard: true,
      }),
    );

    expect(seen[0]).toMatchObject({
      forAction: true,
      force: true,
      checkHitTest: false,
      stableFrames: 0,
    });
    expect(seen[0]?.armTapGuard).toBeUndefined();
  });

  test("settleTimeout disables the web fast path even when a reactive channel exists", async () => {
    let reactiveCalls = 0;
    const target = createMatch();
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        query: () => Promise.resolve([target]),
        waitForSelector: () => {
          reactiveCalls += 1;
          return Promise.resolve([target]);
        },
      }),
    };

    const element = await runEffectPromise(
      waitForElement(driverWithDom, { testID: "cta" }, parse, {
        timeout: 100,
        settleTimeout: 1,
        platform: "web",
      }),
    );

    expect(element.id).toBe("cta");
    expect(reactiveCalls).toBe(0);
  });
});
