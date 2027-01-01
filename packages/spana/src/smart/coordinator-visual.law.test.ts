import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { PNG } from "pngjs";
import { Effect } from "effect";
import type { DomChannel } from "../channels/dom-channel.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { runEffectPromise } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { DriverError } from "../errors.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { Element } from "../schemas/element.js";
import { createHierarchyCache } from "./hierarchy-cache.js";
import { assertScreenshotEffect, runAxeAuditEffect } from "./coordinator-visual.js";

function makeDriver(
  evaluate: (script: string) => unknown,
  overrides: Record<string, unknown> = {},
) {
  return uncheckedCast<RawDriverService>({
    dumpHierarchy: Effect.succeed(JSON.stringify(element())),
    evaluate: (script: string) => Effect.sync(() => evaluate(script)),
    takeScreenshot: Effect.succeed(png(2, 2)),
    ...overrides,
  });
}
function element(overrides: Partial<Element> = {}): Element {
  return Object.assign(
    { bounds: { x: 0, y: 0, width: 1, height: 1 }, children: [], visible: true },
    overrides,
  );
}
type Rgba = readonly [number, number, number, number];
function png(width: number, height: number, rgba: Rgba = [255, 0, 0, 255]) {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height * 4; i += 4) image.data.set(rgba, i);
  return PNG.sync.write(image);
}
function coordinatePng(width: number, height: number) {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      image.data.set([x, y, 0, 255], (y * width + x) * 4);
    }
  }
  return PNG.sync.write(image);
}
function pixelAt(buffer: Buffer, x: number, y: number) {
  const image = PNG.sync.read(buffer);
  return Array.from(image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
}
function pngWithPixels(
  width: number,
  height: number,
  pixels: Array<readonly [number, number, Rgba]>,
  rgba: Rgba = [0, 0, 0, 255],
) {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height * 4; i += 4) image.data.set(rgba, i);
  for (const [x, y, color] of pixels) image.data.set(color, (y * width + x) * 4);
  return PNG.sync.write(image);
}
function flipRun<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  return runEffectPromise(Effect.flip(effect));
}
function axeRun(
  driver: RawDriverService,
  options: Record<string, unknown> = {},
  state = { hasInjectedAxe: true },
  loadAxeSource = () => Promise.resolve("AXE_SOURCE"),
) {
  return runAxeAuditEffect({
    driver,
    options: uncheckedCast<never>(options),
    state,
    loadAxeSource,
    maybeWarnObscura: () => undefined,
  });
}
function makeChannel(evaluate: (script: string) => unknown, connected: () => boolean) {
  return uncheckedCast<DomChannel>({
    kind: "cdp",
    isConnected: connected,
    evaluate: (script: string) => Promise.resolve(evaluate(script)),
    query: () => Promise.reject(new Error("dom query unsupported")),
  });
}
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function testDir() {
  const dir = mkdtempSync(join(tmpdir(), "spana-visual-law-"));
  dirs.push(dir);
  return dir;
}
function shot(
  driver: RawDriverService,
  dir: string,
  options: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return assertScreenshotEffect({
    driver,
    parse: (raw) => uncheckedCast<Element>(JSON.parse(raw)),
    defaults: { timeout: 50, pollInterval: 5 },
    configPlatform: "web",
    configOutputDir: join(dir, "out"),
    cache: createHierarchyCache(),
    resolveAllBounds: () => Effect.succeed([]),
    selector: undefined,
    name: "shot",
    flowFilePath: join(dir, "flow.ts"),
    flowName: "Flow Name",
    platform: "web",
    options: uncheckedCast<never>(options),
    ...overrides,
  });
}
const baselinePath = (dir: string) => join(dir, "flow-name-web", "shot.png");
function imageDriver(image: Buffer, overrides: Record<string, unknown> = {}) {
  return makeDriver(() => undefined, { takeScreenshot: Effect.succeed(image), ...overrides });
}
function updateElementShot(driver: RawDriverService, dir: string) {
  return shot(
    driver,
    dir,
    { updateBaselines: true, baselinesDir: dir },
    { selector: { testID: "target" } },
  );
}

describe("accessibility audit laws", () => {
  test("axe results map exact fields, severity fallback, WCAG tags, and joined targets", async () => {
    const str = fc.string();
    const impact = fc.oneof(
      fc.constantFrom("critical", "serious", "moderate", "minor"),
      str,
      fc.constant(null),
    );
    const node = fc.record({ target: fc.array(str), html: str, failureSummary: str });
    const violation = fc.record({
      id: str,
      impact,
      description: str,
      helpUrl: str,
      tags: fc.array(str),
      nodes: fc.array(node),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(violation), async (violations) => {
        const driver = makeDriver(() => ({ violations }));
        const actual = await runEffectPromise(axeRun(driver));
        expect(uncheckedCast<unknown>(actual)).toEqual(
          violations.map((v) => ({
            ruleId: v.id,
            severity: ["critical", "serious", "moderate", "minor"].includes(v.impact ?? "")
              ? v.impact
              : "minor",
            description: v.description,
            helpUrl: v.helpUrl,
            wcagCriteria: v.tags.filter((tag) => tag.startsWith("wcag")),
            elements: v.nodes.map((n) => ({
              selector: n.target.join(", "),
              html: n.html,
              failureSummary: n.failureSummary,
            })),
          })),
        );
      }),
    );
  });

  test("context and options serialize exact include, exclude, rule, and tag contracts", async () => {
    const scripts: string[] = [];
    const driver = makeDriver((script) => {
      scripts.push(script);
      return { violations: [] };
    });
    await runEffectPromise(
      axeRun(driver, {
        targetSelector: "#target",
        includeSelectors: [".keep"],
        excludeSelectors: [".ads"],
        rules: ["a", "conflict"],
        disableRules: ["conflict", "b"],
        tags: ["wcag2a"],
      }),
    );
    expect(scripts[0]).toContain('"include":[["#target"],[".keep"]]');
    expect(scripts[0]).toContain('"exclude":[[".ads"]]');
    expect(scripts[0]).toContain('"resultTypes":["violations"]');
    expect(scripts[0]).toContain(
      '"rules":{"a":{"enabled":true},"conflict":{"enabled":false},"b":{"enabled":false}}',
    );
    expect(scripts[0]).toContain('"runOnly":{"type":"tag","values":["wcag2a"]}');
  });

  test("injection is lazy, the fast path avoids resending source, and need-axe reinjects", async () => {
    const scripts: string[] = [];
    const result = { violations: [] };
    const driver = makeDriver((script) => {
      scripts.push(script);
      return scripts.length === 2 ? { __spanaNeedAxe: true } : result;
    });
    let loads = 0;
    const state = { hasInjectedAxe: false };
    const load = () => {
      loads += 1;
      return Promise.resolve("AXE_SOURCE");
    };
    await runEffectPromise(axeRun(driver, {}, state, load));
    await runEffectPromise(axeRun(driver, {}, state, load));
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toContain("AXE_SOURCE");
    expect(scripts[1]).not.toContain("AXE_SOURCE");
    expect(scripts[2]).toContain("AXE_SOURCE");
    expect(loads).toBe(2);
    expect(state.hasInjectedAxe).toBe(true);
  });

  test("connected DOM channels evaluate axe and disconnected channels fall back to the driver", async () => {
    const channelScripts: string[] = [];
    let driverScripts = 0;
    let connected = true;
    const channel = makeChannel(
      (script) => {
        channelScripts.push(script);
        return { violations: [] };
      },
      () => connected,
    );
    const driver = makeDriver(
      () => {
        driverScripts += 1;
        return { violations: [] };
      },
      { domChannel: channel },
    );
    await runEffectPromise(axeRun(driver));
    connected = false;
    await runEffectPromise(axeRun(driver));
    expect(channelScripts).toHaveLength(1);
    expect(driverScripts).toBe(1);
  });

  test("DOM evaluation failures become accessibility driver errors", async () => {
    const channel = makeChannel(
      () => {
        throw new Error("boom");
      },
      () => true,
    );
    const driver = makeDriver(() => ({ violations: [] }), { domChannel: channel });
    const error = await runEffectPromise(Effect.flip(axeRun(driver)));
    expect(error).toBeInstanceOf(DriverError);
    expect(error.message).toBe("Accessibility audit failed: boom");
  });
  test("omitted axe rules do not create synthetic rule configuration", async () => {
    const scripts: string[] = [];
    const driver = makeDriver((script) => {
      scripts.push(script);
      return { violations: [] };
    });
    await runEffectPromise(axeRun(driver));
    expect(scripts[0]).not.toContain('"rules"');
    expect(scripts[0]).not.toContain("Stryker was here");
  });

  test("empty axe filters collapse to document and omit empty rule/tag objects", async () => {
    const scripts: string[] = [];
    const driver = makeDriver((script) => {
      scripts.push(script);
      return { violations: [] };
    });
    await runEffectPromise(
      axeRun(driver, {
        includeSelectors: [],
        excludeSelectors: [],
        rules: [],
        disableRules: [],
        tags: [],
      }),
    );
    expect(scripts[0]).toContain("axe.run(document,");
    expect(scripts[0]).not.toContain('"include"');
    expect(scripts[0]).not.toContain('"exclude"');
    expect(scripts[0]).not.toContain('"rules"');
    expect(scripts[0]).not.toContain('"runOnly"');
  });

  test("malformed axe fast-path payloads neither inject nor crash", async () => {
    for (const malformed of [true, null]) {
      const driver = makeDriver(() => malformed);
      let loads = 0;
      const violations = await runEffectPromise(
        axeRun(driver, {}, { hasInjectedAxe: true }, () => {
          loads += 1;
          return Promise.resolve("AXE_SOURCE");
        }),
      );
      expect(violations).toEqual([]);
      expect(loads).toBe(0);
    }
  });

  test("missing axe violations map to empty and WCAG criteria require the prefix", async () => {
    const missing = await runEffectPromise(axeRun(makeDriver(() => undefined)));
    expect(missing).toEqual([]);
    const driver = makeDriver(() => ({
      violations: [
        {
          id: "rule",
          impact: "serious",
          description: "description",
          helpUrl: "help",
          tags: ["wcag2a", "xwcag2aa", "best-practice"],
          nodes: [{ target: ["html", "body"], html: "<body>", failureSummary: "fix" }],
        },
      ],
    }));
    const violations = await runEffectPromise(axeRun(driver));
    expect(violations[0]?.wcagCriteria).toEqual(["wcag2a"]);
    expect(violations[0]?.elements[0]?.selector).toBe("html, body");
  });
});

describe("accessibility audit edge laws", () => {
  test("runs the Obscura warning exactly once per audit", async () => {
    let warnings = 0;
    const driver = makeDriver(() => ({ violations: [] }));
    await runEffectPromise(
      runAxeAuditEffect({
        driver,
        options: uncheckedCast<never>({}),
        state: { hasInjectedAxe: true },
        loadAxeSource: () => Promise.resolve("AXE_SOURCE"),
        maybeWarnObscura: () => {
          warnings += 1;
        },
      }),
    );
    expect(warnings).toBe(1);
  });

  test("axe source loading failures keep the exact driver error message", async () => {
    const driver = makeDriver(() => ({ violations: [] }));
    const message = await rejectionOf(
      runEffectPromise(
        runAxeAuditEffect({
          driver,
          options: uncheckedCast<never>({}),
          state: { hasInjectedAxe: false },
          loadAxeSource: () => Promise.reject(new Error("axe bundle missing")),
          maybeWarnObscura: () => undefined,
        }),
      ),
    );
    expect(message).toBe("axe bundle missing");
  });
});

describe("screenshot assertion laws", () => {
  test("capture selection prefers visual screenshots, or full-page capture when requested", async () => {
    const dir = testDir();
    const visual = png(2, 2, [1, 2, 3, 255]);
    const full = png(2, 2, [4, 5, 6, 255]);
    const driver = makeDriver(() => undefined, {
      takeFullPageScreenshot: () => Effect.succeed(full),
      takeVisualScreenshot: Effect.succeed(visual),
      takeScreenshot: Effect.succeed(png(2, 2, [9, 9, 9, 255])),
    });
    await runEffectPromise(shot(driver, dir, { updateBaselines: true, baselinesDir: dir }));
    expect(readFileSync(baselinePath(dir)).equals(visual)).toBe(true);
    await runEffectPromise(
      shot(driver, dir, { updateBaselines: true, baselinesDir: dir, fullPage: true }),
    );
    expect(readFileSync(baselinePath(dir)).equals(full)).toBe(true);
  });

  test("a missing baseline writes the actual artifact, then can be recorded explicitly", async () => {
    const dir = testDir();
    const image = png(2, 2);
    const driver = imageDriver(image);
    const error = await runEffectPromise(Effect.flip(shot(driver, dir, { baselinesDir: dir })));
    const actual = join(dir, "out", "flow-name-web-shot-actual.png");
    expect(error.message).toBe(
      `Screenshot baseline for "shot" does not exist: ${baselinePath(dir)}. Wrote the actual to ${actual}. Re-run with --update-baselines to record it (or set visualRegression.missingBaseline: "write").`,
    );
    expect(readFileSync(actual).equals(image)).toBe(true);
    await runEffectPromise(shot(driver, dir, { baselinesDir: dir, missingBaseline: "write" }));
    expect(readFileSync(baselinePath(dir)).equals(image)).toBe(true);
  });

  test("mismatches write expected, actual, and diff artifacts with exact ratios", async () => {
    const dir = testDir();
    const expected = png(2, 2, [0, 0, 0, 255]);
    const actualImage = png(2, 2, [255, 255, 255, 255]);
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), expected);
    const driver = imageDriver(actualImage);
    const error = await runEffectPromise(
      Effect.flip(shot(driver, dir, { baselinesDir: dir, outputDir: dir })),
    );
    const prefix = join(dir, "flow-name-web-shot");
    expect(error.message).toBe(
      `Screenshot mismatch for "shot": 4 differing pixels (ratio: 100.00%). Expected: ${prefix}-expected.png, Actual: ${prefix}-actual.png, Diff: ${prefix}-diff.png`,
    );
    expect(existsSync(`${prefix}-expected.png`)).toBe(true);
    expect(existsSync(`${prefix}-actual.png`)).toBe(true);
    expect(existsSync(`${prefix}-diff.png`)).toBe(true);
  });

  test("static and selector masks cover changed pixels before comparison", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(2, 2, [0, 0, 0, 255]));
    const driver = makeDriver(() => undefined, {
      takeScreenshot: Effect.succeed(png(2, 2, [255, 255, 255, 255])),
    });
    const boundsCalls: unknown[] = [];
    await runEffectPromise(
      shot(
        driver,
        dir,
        { baselinesDir: dir, maskSelectors: [{ testID: "dynamic" }] },
        {
          resolveAllBounds: (selector: unknown) => {
            boundsCalls.push(selector);
            return Effect.succeed([{ x: 0, y: 0, width: 2, height: 2 }]);
          },
        },
      ),
    );
    expect(boundsCalls).toEqual([{ testID: "dynamic" }]);
  });

  test("element screenshots scale logical bounds, crop the source, and write the cropped image", async () => {
    const dir = testDir();
    const target = element({
      id: "target",
      bounds: { x: 1, y: 1, width: 1, height: 1 },
    });
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      captureMetrics: Effect.succeed({ x: 0, y: 0, width: 2 }),
      takeScreenshot: Effect.succeed(png(4, 4)),
    });
    await runEffectPromise(updateElementShot(driver, dir));
    const written = PNG.sync.read(readFileSync(baselinePath(dir)));
    expect({ width: written.width, height: written.height }).toEqual({ width: 2, height: 2 });
  });

  test("direct clipped capture bypasses the full screenshot path and preserves clip bounds", async () => {
    const dir = testDir();
    const target = element({
      id: "target",
      bounds: { x: 3, y: 4, width: 1, height: 1 },
    });
    const clips: unknown[] = [];
    let fullCaptures = 0;
    const clipped = Buffer.from("not a png");
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeClippedScreenshot: (clip: unknown) => {
        clips.push(clip);
        return Effect.succeed(clipped);
      },
      takeScreenshot: Effect.sync(() => {
        fullCaptures += 1;
        return png(4, 4);
      }),
    });
    await runEffectPromise(updateElementShot(driver, dir));
    expect(clips).toEqual([{ x: 3, y: 4, width: 1, height: 1 }]);
    expect(fullCaptures).toBe(0);
    expect(readFileSync(baselinePath(dir)).equals(clipped)).toBe(true);
  });

  test("web metrics scale crop origins and use exact viewport or full-page scripts", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 1, y: 1, width: 1, height: 1 } });
    const scripts: string[] = [];
    const channel = makeChannel(
      (script) => {
        scripts.push(script);
        return { x: 1, y: 1, width: 4 };
      },
      () => true,
    );
    const source = coordinatePng(8, 8);
    const driver = makeDriver(() => undefined, {
      domChannel: channel,
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeScreenshot: Effect.succeed(source),
    });
    await runEffectPromise(updateElementShot(driver, dir));
    const written = readFileSync(baselinePath(dir));
    expect({ width: PNG.sync.read(written).width, height: PNG.sync.read(written).height }).toEqual({
      width: 2,
      height: 2,
    });
    expect(pixelAt(written, 0, 0)).toEqual([4, 4, 0, 255]);
    expect(scripts).toEqual(["({ x: 0, y: 0, width: innerWidth })"]);

    scripts.length = 0;
    const fullDriver = makeDriver(() => undefined, {
      domChannel: channel,
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeFullPageScreenshot: () => Effect.succeed(source),
      takeScreenshot: Effect.succeed(png(8, 8)),
    });
    await runEffectPromise(
      shot(
        fullDriver,
        dir,
        { updateBaselines: true, baselinesDir: dir, fullPage: true },
        {
          selector: { testID: "target" },
        },
      ),
    );
    expect(scripts).toEqual([
      "({ x: scrollX, y: scrollY, width: Math.max(innerWidth, document.documentElement.scrollWidth) })",
    ]);
  });

  test("ios capture metrics come from device screen width when no explicit metrics exist", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      getDeviceInfo: Effect.succeed({ screenWidth: 4 }),
      takeScreenshot: Effect.succeed(coordinatePng(8, 8)),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { updateBaselines: true, baselinesDir: dir },
        {
          platform: "ios",
          selector: { testID: "target" },
        },
      ),
    );
    const written = PNG.sync.read(readFileSync(join(dir, "flow-name-ios", "shot.png")));
    expect({ width: written.width, height: written.height }).toEqual({ width: 2, height: 2 });
  });

  test("capture metrics are not read for unmasked full-screen screenshots", async () => {
    const dir = testDir();
    let metricReads = 0;
    const driver = imageDriver(png(2, 2), {
      captureMetrics: Effect.sync(() => {
        metricReads += 1;
        return { x: 0, y: 0, width: 2 };
      }),
    });
    await runEffectPromise(shot(driver, dir, { updateBaselines: true, baselinesDir: dir }));
    expect(metricReads).toBe(0);
  });

  test("full-page requests without a full-page capture use viewport metrics", async () => {
    const dir = testDir();
    const scripts: string[] = [];
    const domChannel = makeChannel(
      (script) => {
        scripts.push(script);
        return { x: 0, y: 0, width: 2 };
      },
      () => true,
    );
    const driver = imageDriver(png(2, 2), {
      domChannel,
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ id: "target" }))),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { updateBaselines: true, baselinesDir: dir, fullPage: true },
        { selector: { testID: "target" } },
      ),
    );
    expect(scripts).toEqual(["({ x: 0, y: 0, width: innerWidth })"]);
  });

  test("capture metric failures keep the exact screenshot driver error", async () => {
    const dir = testDir();
    const domChannel = makeChannel(
      () => {
        throw new Error("metrics broken");
      },
      () => true,
    );
    const driver = imageDriver(png(2, 2), {
      domChannel,
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ id: "target" }))),
    });
    const message = await rejectionOf(
      runEffectPromise(
        shot(
          driver,
          dir,
          { updateBaselines: true, baselinesDir: dir },
          { selector: { testID: "target" } },
        ),
      ),
    );
    expect(message).toContain("Screenshot metrics failed: metrics broken");
  });

  test("hostile flow names sanitize to exact artifact prefixes", async () => {
    const dir = testDir();
    const driver = imageDriver(png(2, 2));
    const message = await rejectionOf(
      runEffectPromise(
        shot(driver, dir, { baselinesDir: dir, outputDir: dir }, { flowName: "!!Flow__ Name??" }),
      ),
    );
    const expected = join(dir, "flow-name-web-shot-actual.png");
    expect(message).toContain(`Wrote the actual to ${expected}`);
    expect(existsSync(expected)).toBe(true);
  });

  test("direct clipped screenshots scale dynamic masks into cropped coordinates", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(4, 4, [0, 0, 0, 255]));
    const target = element({ id: "target", bounds: { x: 1, y: 1, width: 2, height: 2 } });
    const clipped = pngWithPixels(4, 4, [[2, 2, [255, 255, 255, 255]]], [0, 0, 0, 255]);
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeClippedScreenshot: () => Effect.succeed(clipped),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { baselinesDir: dir, maskSelectors: [{ testID: "dynamic" }] },
        {
          selector: { testID: "target" },
          resolveAllBounds: () => Effect.succeed([{ x: 2, y: 2, width: 1, height: 1 }]),
        },
      ),
    );
  });

  test("non-web platforms never read DOM capture metrics", async () => {
    const dir = testDir();
    const scripts: string[] = [];
    const domChannel = makeChannel(
      (script) => {
        scripts.push(script);
        return { x: 0, y: 0, width: 2 };
      },
      () => true,
    );
    const driver = imageDriver(png(2, 2), {
      domChannel,
      dumpHierarchy: Effect.succeed(JSON.stringify(element({ id: "target" }))),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { updateBaselines: true, baselinesDir: dir },
        { selector: { testID: "target" }, platform: "android" },
      ),
    );
    expect(scripts).toEqual([]);
  });

  test("dynamic mask selectors resolve sequentially before comparison", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(2, 2, [0, 0, 0, 255]));
    const driver = imageDriver(png(2, 2, [0, 0, 0, 255]));
    const started: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const running = runEffectPromise(
      shot(
        driver,
        dir,
        { baselinesDir: dir, maskSelectors: [{ testID: "first" }, { testID: "second" }] },
        {
          resolveAllBounds: (maskSelector: unknown) => {
            const maskTestID = uncheckedCast<{ testID?: string }>(maskSelector).testID;
            started.push(String(maskTestID));
            if (maskTestID === "first") {
              firstStarted();
              return Effect.promise(() => firstRelease).pipe(
                Effect.map(() => [{ x: 0, y: 0, width: 1, height: 1 }]),
              );
            }
            return Effect.succeed([{ x: 1, y: 1, width: 1, height: 1 }]);
          },
        },
      ),
    );
    await firstStartedPromise;
    expect(started).toEqual(["first"]);
    releaseFirst();
    await running;
    expect(started).toEqual(["first", "second"]);
  });

  test("element resolution passes the configured non-web platform into waiting", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    const channel = uncheckedCast<DomChannel>({
      ...makeChannel(
        () => undefined,
        () => true,
      ),
      query: () => Promise.resolve([]),
      waitForSelector: () => Promise.resolve([]),
    });
    const driver = makeDriver(() => undefined, {
      domChannel: channel,
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      getDeviceInfo: Effect.succeed({ screenWidth: 2 }),
      takeScreenshot: Effect.succeed(png(2, 2)),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { updateBaselines: true, baselinesDir: dir },
        { selector: { testID: "target" }, configPlatform: "ios", platform: "ios" },
      ),
    );
    expect(existsSync(join(dir, "flow-name-ios", "shot.png"))).toBe(true);
  });

  test("element resolution propagates the configured wait defaults", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    let dumps = 0;
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.sync(() => {
        dumps += 1;
        return JSON.stringify(dumps === 1 ? element() : target);
      }),
      takeScreenshot: Effect.succeed(png(2, 2)),
    });
    const error = await flipRun(
      shot(
        driver,
        dir,
        { updateBaselines: true, baselinesDir: dir },
        {
          selector: { testID: "target" },
          defaults: { timeout: 0, pollInterval: 1 },
        },
      ),
    );
    expect(error.message).toContain('Element not found within 0ms — selector: testID: "target"');
  });

  test("crop failures keep the original image parser error context", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeScreenshot: Effect.succeed(Buffer.from("not a png")),
    });
    const message = await rejectionOf(
      runEffectPromise(
        shot(
          driver,
          dir,
          { updateBaselines: true, baselinesDir: dir },
          { selector: { testID: "target" }, parse: () => target },
        ),
      ),
    );
    expect(message).toBe("unrecognised content at end of stream");
  });

  test("a truthy non-function clipped capture member is not callable as a fast path", async () => {
    const dir = testDir();
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    let fullCaptures = 0;
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeClippedScreenshot: true,
      takeScreenshot: Effect.sync(() => {
        fullCaptures += 1;
        return png(2, 2);
      }),
    });
    await runEffectPromise(updateElementShot(driver, dir));
    expect(fullCaptures).toBe(1);
  });

  test("review artifacts use the documented default output directory", async () => {
    const dir = testDir();
    const flowName = `Default Output ${dir}`;
    const safeFlowName = flowName
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-|-$/g, "");
    const outputRoot = join(process.cwd(), "spana-output");
    const outputRootExisted = existsSync(outputRoot);
    const relativeArtifact = join("spana-output", `${safeFlowName}-web-shot-actual.png`);
    const artifact = join(process.cwd(), relativeArtifact);
    expect(existsSync(artifact)).toBe(false);
    try {
      const error = await flipRun(
        shot(
          imageDriver(png(2, 2)),
          dir,
          { baselinesDir: dir },
          { configOutputDir: undefined, flowName },
        ),
      );
      expect(error.message).toContain(`Wrote the actual to ${relativeArtifact}`);
      expect(readFileSync(artifact).equals(png(2, 2))).toBe(true);
    } finally {
      rmSync(artifact, { force: true });
      if (!outputRootExisted) rmSync(outputRoot, { recursive: true, force: true });
    }
  });

  test("direct clipped capture is limited to element screenshots that are not full-page", async () => {
    const dir = testDir();
    const clips: unknown[] = [];
    const driver = makeDriver(() => undefined, {
      takeClippedScreenshot: (clip: unknown) => {
        clips.push(clip);
        return Effect.succeed(png(1, 1));
      },
    });
    await runEffectPromise(shot(driver, dir, { updateBaselines: true, baselinesDir: dir }));
    expect(clips).toEqual([]);

    let fullCaptures = 0;
    const target = element({ id: "target", bounds: { x: 0, y: 0, width: 1, height: 1 } });
    const fullDriver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeClippedScreenshot: (clip: unknown) => {
        clips.push(clip);
        return Effect.succeed(png(1, 1));
      },
      takeFullPageScreenshot: () => {
        fullCaptures += 1;
        return Effect.succeed(png(2, 2));
      },
    });
    await runEffectPromise(
      shot(
        fullDriver,
        dir,
        { updateBaselines: true, baselinesDir: dir, fullPage: true },
        {
          selector: { testID: "target" },
        },
      ),
    );
    expect(fullCaptures).toBe(1);
    expect(clips).toEqual([]);
  });

  test("every dynamic mask match is covered before comparison", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(4, 4, [0, 0, 0, 255]));
    const white: Rgba = [255, 255, 255, 255];
    const driver = imageDriver(
      pngWithPixels(4, 4, [
        [0, 0, white],
        [3, 3, white],
      ]),
    );
    await runEffectPromise(
      shot(
        driver,
        dir,
        { baselinesDir: dir, maskSelectors: [{ testID: "dynamic" }] },
        {
          resolveAllBounds: () =>
            Effect.succeed([
              { x: 0, y: 0, width: 1, height: 1 },
              { x: 3, y: 3, width: 1, height: 1 },
            ]),
        },
      ),
    );
  });

  test("element masks are adjusted into cropped coordinates before comparison", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(2, 2, [0, 0, 0, 255]));
    const target = element({ id: "target", bounds: { x: 1, y: 1, width: 2, height: 2 } });
    const white: Rgba = [255, 255, 255, 255];
    const driver = makeDriver(() => undefined, {
      dumpHierarchy: Effect.succeed(JSON.stringify(target)),
      takeScreenshot: Effect.succeed(pngWithPixels(4, 4, [[2, 2, white]])),
    });
    await runEffectPromise(
      shot(
        driver,
        dir,
        { baselinesDir: dir, maskSelectors: [{ testID: "dynamic" }] },
        {
          selector: { testID: "target" },
          resolveAllBounds: () => Effect.succeed([{ x: 2, y: 2, width: 1, height: 1 }]),
        },
      ),
    );
  });

  test("baseline writes apply static masks with the requested color", async () => {
    const dir = testDir();
    const driver = imageDriver(png(2, 2, [255, 255, 255, 255]));
    await runEffectPromise(
      shot(driver, dir, {
        updateBaselines: true,
        baselinesDir: dir,
        mask: [{ x: 0, y: 0, width: 1, height: 1 }],
        maskColor: "#010203",
      }),
    );
    const written = readFileSync(baselinePath(dir));
    expect(pixelAt(written, 0, 0)).toEqual([1, 2, 3, 255]);
    expect(pixelAt(written, 1, 0)).toEqual([255, 255, 255, 255]);
  });

  test("size mismatches and corrupt comparisons keep distinct error contracts", async () => {
    const dir = testDir();
    mkdirSync(join(dir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(dir), png(2, 2));
    const sizeError = await flipRun(
      shot(imageDriver(png(3, 3)), dir, { baselinesDir: dir, outputDir: dir }),
    );
    const sizePrefix = join(dir, "flow-name-web-shot");
    expect(sizeError.message).toBe(
      `Screenshot mismatch for "shot": image dimensions differ. Expected: ${sizePrefix}-expected.png, Actual: ${sizePrefix}-actual.png`,
    );
    expect(existsSync(join(dir, "flow-name-web-shot-expected.png"))).toBe(true);
    expect(existsSync(join(dir, "flow-name-web-shot-actual.png"))).toBe(true);

    const corruptDir = testDir();
    mkdirSync(join(corruptDir, "flow-name-web"), { recursive: true });
    writeFileSync(baselinePath(corruptDir), Buffer.from("not a png"));
    const corruptError = await flipRun(
      shot(imageDriver(png(2, 2)), corruptDir, { baselinesDir: corruptDir }),
    );
    expect(corruptError).toBeInstanceOf(DriverError);
    expect(corruptError.message).toContain("Screenshot comparison failed:");
  });

  test("nested screenshot names create parent directories for review artifacts", async () => {
    const dir = testDir();
    const error = await flipRun(
      shot(imageDriver(png(2, 2)), dir, { baselinesDir: dir }, { name: "nested/shot" }),
    );
    const nestedBaseline = join(dir, "flow-name-web", "nested", "shot.png");
    const actual = join(dir, "out", "flow-name-web-nested", "shot-actual.png");
    expect(error.message).toContain(
      `Screenshot baseline for "nested/shot" does not exist: ${nestedBaseline}`,
    );
    expect(readFileSync(actual).equals(png(2, 2))).toBe(true);
  });
});

describe("visual mutation boundary contracts", () => {
  test("omitted axe filters do not synthesize phantom rules or tags", async () => {
    const scripts: string[] = [];
    const driver = makeDriver((script) => {
      scripts.push(script);
      return { violations: [] };
    });
    await runEffectPromise(axeRun(driver, {}));
    expect(scripts[0]).not.toContain('"rules"');
    expect(scripts[0]).not.toContain('"runOnly"');
    expect(scripts[0]).toContain("axe.run(document,");
  });

  test("an already available axe result is not mistaken for the reinjection sentinel", async () => {
    const scripts: string[] = [];
    let loads = 0;
    const driver = makeDriver((script) => {
      scripts.push(script);
      return { violations: [] };
    });
    await runEffectPromise(
      axeRun(driver, {}, { hasInjectedAxe: true }, () => {
        loads += 1;
        return Promise.resolve("AXE_SOURCE");
      }),
    );
    expect(scripts).toHaveLength(1);
    expect(loads).toBe(0);
  });
});
