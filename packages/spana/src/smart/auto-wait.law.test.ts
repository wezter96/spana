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
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  waitForActionElement,
  waitForElement,
  waitForNotVisible,
  waitForResolvedElementResult,
} from "./auto-wait.js";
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

describe("auto wait web diagnostics laws", () => {
  function driverForActionabilityDiag(diag: unknown) {
    const { driver, getDumpCount } = createDriver();
    let diagnosticEvaluations = 0;
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: () => Promise.resolve([]),
        evaluate: () => {
          diagnosticEvaluations += 1;
          return Promise.resolve(uncheckedCast<never>(diag));
        },
      }),
    };
    return { driverWithDom, getDumpCount, getDiagnosticEvaluations: () => diagnosticEvaluations };
  }

  test("actionability failures use exact pointer, obstruction, and disabled messages", async () => {
    const cases = [
      [
        { found: true, pointerEventsNone: true },
        'Element has pointer-events: none (not actionable within 20ms) — selector: testID: "cta"',
      ],
      [
        { found: true, obstructedBy: ".overlay" },
        'Element is covered by .overlay (not actionable within 20ms) — selector: testID: "cta"',
      ],
      [
        { found: true, visible: true, enabled: false },
        'Element is disabled (not actionable within 20ms) — selector: testID: "cta"',
      ],
    ] as const;
    for (const [diag, expected] of cases) {
      const { driverWithDom } = driverForActionabilityDiag(diag);
      const message = await rejectionOf(
        runEffectPromise(
          waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
            timeout: 20,
            platform: "web",
          }),
        ),
      );
      expect(message).toBe(expected);
    }
  });

  test("non-action waits do not misuse actionability failures and include all diagnostic hints", async () => {
    const { driverWithDom } = driverForActionabilityDiag({
      found: true,
      visible: false,
      matchCount: 2,
      visibleCount: 1,
      hiddenReason: "aria-hidden",
      lastActionFailure: "target moved",
      detachedAfterScroll: true,
    });
    const message = await rejectionOf(
      runEffectPromise(
        waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
          timeout: 20,
          platform: "web",
        }),
      ),
    );
    expect(message).toContain(
      "Matched 2 element(s) (1 visible); picked match is hidden (aria-hidden)",
    );
    expect(message).toContain("Actionability check failed: target moved");
    expect(message).toContain("Element detached from the DOM after scrolling");

    const nonAction = driverForActionabilityDiag({ found: true, pointerEventsNone: true });
    const nonActionMessage = await rejectionOf(
      runEffectPromise(
        waitForElement(nonAction.driverWithDom, { testID: "cta" }, parse, {
          timeout: 20,
          platform: "web",
        }),
      ),
    );
    expect(nonActionMessage).not.toContain("pointer-events: none (not actionable");
  });

  test("diagnostic evaluation failures are reported as DOM channel hints", async () => {
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: () => Promise.resolve([]),
        evaluate: () => Promise.reject(new Error("diagnostic crashed")),
      }),
    };
    const message = await rejectionOf(
      runEffectPromise(
        waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
          timeout: 20,
          platform: "web",
        }),
      ),
    );
    expect(message).toContain(
      "Last DOM channel error: DOM actionability diagnostic failed: diagnostic crashed",
    );
  });

  test("diagnoseOnTimeout false returns the bare fast-path error without evaluation or dumps", async () => {
    const { driverWithDom, getDumpCount, getDiagnosticEvaluations } = driverForActionabilityDiag({
      found: true,
    });
    const message = await rejectionOf(
      runEffectPromise(
        waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
          timeout: 20,
          platform: "web",
          diagnoseOnTimeout: false,
        }),
      ),
    );
    expect(message).toBe('Element not found within 20ms — selector: testID: "cta"');
    expect(getDiagnosticEvaluations()).toBe(0);
    expect(getDumpCount()).toBe(0);
  });

  test("the fast path uses the final DOM match and reports missing iframes immediately", async () => {
    const first = createMatch();
    const last = { ...createMatch(), id: "last-match", text: "Last" };
    const { driver } = createDriver();
    const matchedDriver = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: () => Promise.resolve([first, last]),
      }),
    };
    const resolved = await runEffectPromise(
      waitForResolvedElementResult(matchedDriver, { testID: "cta" }, parse, true, {
        timeout: 50,
        platform: "web",
      }),
    );
    expect(resolved.element.id).toBe("last-match");

    let iframeCalls = 0;
    const iframeDriver = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: () => {
          iframeCalls += 1;
          return Promise.reject(new Error("Iframe matching inner-frame not found"));
        },
      }),
    };
    const message = await rejectionOf(
      runEffectPromise(
        waitForActionElement(iframeDriver, { testID: "cta" }, parse, {
          timeout: 100,
          platform: "web",
        }),
      ),
    );
    expect(message).toBe('Iframe matching inner-frame not found — selector: testID: "cta"');
    expect(iframeCalls).toBe(1);
  });
});

describe("auto wait cross-channel reactive laws", () => {
  test("electron-family platforms use bounded reactive waits without web fail-fast", async () => {
    for (const platform of ["electron", "electrobun", "wasm"] as const) {
      const target = createMatch();
      const seen: DomWaitForSelectorOptions[] = [];
      let queryCalls = 0;
      const { driver } = createDriver();
      const driverWithDom = {
        ...driver,
        domChannel: createDomChannel({
          query: () => {
            queryCalls += 1;
            return Promise.resolve(queryCalls === 1 ? [] : [target]);
          },
          waitForSelector: (_selector, opts) => {
            seen.push({ ...opts });
            return Promise.resolve(platform === "electron" ? [target] : []);
          },
        }),
      };
      const element = await runEffectPromise(
        waitForActionElement(driverWithDom, { testID: "cta" }, parse, {
          timeout: 5000,
          pollInterval: 1,
          initialPollInterval: 1,
          platform,
          force: true,
          checkHitTest: true,
          actionStableFrames: 4,
          armTapGuard: true,
          failFastWhenIdle: true,
        }),
      );
      expect(element.id).toBe("cta");
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toMatchObject({
        timeoutMs: 1000,
        forAction: true,
        stableFrames: 4,
        checkHitTest: false,
      });
      expect(seen[0]?.armTapGuard).toBeUndefined();
    }
  });

  test("malformed reactive results do not mount or fail fast before native polling", async () => {
    const target = createMatch();
    let queryCalls = 0;
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        query: () => {
          queryCalls += 1;
          return Promise.resolve(queryCalls === 1 ? [] : [target]);
        },
        waitForSelector: () =>
          Promise.resolve(uncheckedCast<DomElementMatch[]>({ malformed: true })),
      }),
    };
    const element = await runEffectPromise(
      waitForElement(driverWithDom, { testID: "cta" }, parse, {
        timeout: 100,
        pollInterval: 1,
        initialPollInterval: 1,
        platform: "electron",
        failFastWhenIdle: true,
      }),
    );
    expect(element.id).toBe("cta");
    expect(queryCalls).toBeGreaterThan(1);
  });

  test("reactive polling errors reach timeout diagnostics with their exact cause", async () => {
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        waitForSelector: () => Promise.reject(new Error("socket reset")),
      }),
    };
    const message = await rejectionOf(
      runEffectPromise(
        waitForElement(driverWithDom, { testID: "missing" }, parse, {
          timeout: 20,
          pollInterval: 1,
          initialPollInterval: 1,
          platform: "electron",
        }),
      ),
    );
    expect(message).toContain("Last DOM channel error: DOM waitForSelector failed: socket reset");
  });

  test("bridge idle is awaited once with a 1500ms cap before native resolution", async () => {
    const target: Element = {
      id: "late",
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      children: [],
      visible: true,
      clickable: true,
    };
    let mounted = false;
    const idleTimeouts: number[] = [];
    const { driver } = createDriver();
    const driverWithDom = {
      ...driver,
      dumpHierarchy: Effect.sync(() =>
        JSON.stringify(mounted ? { ...root, children: [target] } : root),
      ),
      domChannel: createDomChannel({
        waitForIdle: (opts) => {
          idleTimeouts.push(opts?.timeout ?? -1);
          mounted = true;
          return Promise.resolve();
        },
      }),
    };
    const element = await runEffectPromise(
      waitForElement(driverWithDom, { testID: "late" }, parse, {
        timeout: 2000,
        pollInterval: 1,
        initialPollInterval: 1,
        platform: "electron",
      }),
    );
    expect(element.id).toBe("late");
    expect(idleTimeouts).toEqual([1500]);
  });

  test("malformed hidden answers fall through to native visibility polling", async () => {
    const { driver } = createDriver();
    let queries = 0;
    const driverWithDom = {
      ...driver,
      domChannel: createDomChannel({
        query: () => {
          queries += 1;
          return Promise.resolve([]);
        },
        waitForHidden: () => Promise.resolve(uncheckedCast<boolean>(undefined)),
      }),
    };
    await runEffectPromise(
      waitForNotVisible(driverWithDom, { testID: "missing" }, parse, {
        timeout: 50,
        pollInterval: 1,
        initialPollInterval: 1,
        platform: "web",
      }),
    );
    expect(queries).toBeGreaterThan(0);
  });
});
