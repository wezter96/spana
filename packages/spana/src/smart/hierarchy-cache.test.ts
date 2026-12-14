import { ifDefined } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { describe, expect, setSystemTime, test } from "bun:test";
import { Effect } from "effect";
import { isRecord } from "../core/type-guards.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import type { DeviceInfo } from "../schemas/device.js";
import type { Element } from "../schemas/element.js";
import { createHierarchyCache } from "./hierarchy-cache.js";

const deviceInfo: DeviceInfo = {
  platform: "web",
  deviceId: "playwright",
  name: "Chromium",
  isEmulator: false,
  screenWidth: 1280,
  screenHeight: 720,
  driverType: "playwright",
};

function createElement(overrides: Partial<Element> = {}): Element {
  return {
    bounds: { x: 0, y: 0, width: 100, height: 50 },
    children: [],
    visible: true,
    clickable: true,
    ...overrides,
  };
}

function createDriver() {
  let dumpCount = 0;
  let currentHierarchy = createElement({ text: "initial" });

  const driver: RawDriverService = {
    dumpHierarchy: Effect.sync(() => {
      dumpCount++;
      return JSON.stringify(currentHierarchy);
    }),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([1, 2, 3])),
    getDeviceInfo: Effect.succeed(deviceInfo),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "unused" })),
  };

  return {
    driver,
    getDumpCount: () => dumpCount,
    setHierarchy: (el: Element) => {
      currentHierarchy = el;
    },
  };
}

function parseElement(raw: unknown): Element {
  if (!isRecord(raw)) return createElement();
  const boundsRaw = raw["bounds"];
  const bounds =
    isRecord(boundsRaw) &&
    typeof boundsRaw["x"] === "number" &&
    typeof boundsRaw["y"] === "number" &&
    typeof boundsRaw["width"] === "number" &&
    typeof boundsRaw["height"] === "number"
      ? {
          x: boundsRaw["x"],
          y: boundsRaw["y"],
          width: boundsRaw["width"],
          height: boundsRaw["height"],
        }
      : { x: 0, y: 0, width: 100, height: 50 };
  return {
    bounds,
    children: Array.isArray(raw["children"]) ? raw["children"].map(parseElement) : [],
    ...ifDefined(typeof raw["text"] === "string" ? raw["text"] : undefined, (text) => ({ text })),
    ...ifDefined(typeof raw["visible"] === "boolean" ? raw["visible"] : undefined, (visible) => ({
      visible,
    })),
    ...ifDefined(
      typeof raw["clickable"] === "boolean" ? raw["clickable"] : undefined,
      (clickable) => ({ clickable }),
    ),
  };
}

const parse = (raw: string): Element => parseElement(JSON.parse(raw));

describe("hierarchy cache", () => {
  test("returns cached result within TTL", async () => {
    const cache = createHierarchyCache({ hierarchyCacheTtl: 1000 });
    const { driver, getDumpCount } = createDriver();

    const first = await runEffectPromise(cache.get(driver, parse));
    const second = await runEffectPromise(cache.get(driver, parse));

    expect(first.text).toBe("initial");
    expect(second.text).toBe("initial");
    expect(getDumpCount()).toBe(1); // Only one actual dump
  });

  test("fetches fresh hierarchy after TTL expires", async () => {
    const cache = createHierarchyCache({ hierarchyCacheTtl: 1 });
    const { driver, getDumpCount, setHierarchy } = createDriver();

    await runEffectPromise(cache.get(driver, parse));
    expect(getDumpCount()).toBe(1);

    // Move the clock past the 1 ms TTL
    setSystemTime(new Date(Date.now() + 5));
    setHierarchy(createElement({ text: "updated" }));

    const result = await runEffectPromise(cache.get(driver, parse)).finally(() => setSystemTime());
    expect(result.text).toBe("updated");
    expect(getDumpCount()).toBe(2);
  });

  test("invalidate forces fresh fetch on next get", async () => {
    const cache = createHierarchyCache({ hierarchyCacheTtl: 10_000 });
    const { driver, getDumpCount, setHierarchy } = createDriver();

    await runEffectPromise(cache.get(driver, parse));
    expect(getDumpCount()).toBe(1);

    setHierarchy(createElement({ text: "after-mutation" }));
    cache.invalidate();

    const result = await runEffectPromise(cache.get(driver, parse));
    expect(result.text).toBe("after-mutation");
    expect(getDumpCount()).toBe(2);
  });

  test("disabling cache (ttl=0) always fetches fresh", async () => {
    const cache = createHierarchyCache({ hierarchyCacheTtl: 0 });
    const { driver, getDumpCount } = createDriver();

    await runEffectPromise(cache.get(driver, parse));
    await runEffectPromise(cache.get(driver, parse));
    await runEffectPromise(cache.get(driver, parse));

    expect(getDumpCount()).toBe(3);
  });

  test("default TTL (100ms) is used when not configured", async () => {
    const cache = createHierarchyCache();
    const { driver, getDumpCount } = createDriver();

    await runEffectPromise(cache.get(driver, parse));
    await runEffectPromise(cache.get(driver, parse));

    // Second call should be cached (within 100ms)
    expect(getDumpCount()).toBe(1);
  });
});

test("concurrent readers share one dump and parsing pass", async () => {
  const cache = createHierarchyCache();
  let dumps = 0;
  let parses = 0;
  const driver = {
    dumpHierarchy: Effect.promise(async () => {
      dumps++;
      await Promise.resolve();
      return "screen";
    }),
  };
  const decode = (text: string) => {
    parses++;
    return createElement({ text });
  };
  const roots = await Promise.all(
    Array.from({ length: 20 }, () => runEffectPromise(cache.get(driver, decode))),
  );
  expect(roots.every((root) => root.text === "screen")).toBe(true);
  expect([dumps, parses]).toEqual([1, 1]);
});

test("invalidation detaches a late dump without overwriting the next screen", async () => {
  const cache = createHierarchyCache({ hierarchyCacheTtl: 10_000 });
  const slow = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  let dumps = 0;
  const driver = {
    dumpHierarchy: Effect.promise(async () => {
      started.resolve();
      return ++dumps === 1 ? slow.promise : "new";
    }),
  };
  const decode = (text: string) => createElement({ text });
  const read = () => runEffectPromise(cache.get(driver, decode));
  const pending = read();
  await started.promise;
  cache.invalidate();
  expect((await read()).text).toBe("new");
  slow.resolve("old");
  expect((await pending).text).toBe("old");
  expect((await read()).text).toBe("new");
  expect(dumps).toBe(2);
});

test("a failed dump can retry immediately and drivers and parsers stay separate", async () => {
  const cache = createHierarchyCache();
  let tries = 0;
  const driver = {
    dumpHierarchy: Effect.suspend(() =>
      ++tries === 1
        ? Effect.fail(new DriverError({ message: "offline" }))
        : Effect.succeed("recovered"),
    ),
  };
  const decode = (text: string) => createElement({ text });
  expect(await runEffectPromise(cache.get(driver, decode)).catch(String)).toContain("offline");
  expect((await runEffectPromise(cache.get(driver, decode))).text).toBe("recovered");
  const other = { dumpHierarchy: Effect.succeed("other") };
  expect((await runEffectPromise(cache.get(other, decode))).text).toBe("other");
  expect(
    (await runEffectPromise(cache.get(other, () => createElement({ text: "custom" })))).text,
  ).toBe("custom");
});
