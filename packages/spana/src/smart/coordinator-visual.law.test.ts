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
});
