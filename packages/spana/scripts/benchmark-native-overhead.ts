// Native (spana-test/effect) vs Promise per-operation overhead. A focused microbenchmark, NOT
// whole-E2E throughput or a framework ranking. Run serially, never alongside browser tests.
//
// BENCH_MODE=fixture: an in-memory driver whose actions do no I/O, so the numbers are the cost of
// the API layers themselves (coordinator, step recording, tracing, permits).
// BENCH_MODE=browser: the same taps against pinned headless Chromium over Direct CDP.
// One sample per variant per process; alternate processes for rounds (see benchmarks/effect).
import { writeFileSync } from "node:fs";
import { Effect } from "effect";
import { createPromiseApp } from "../src/api/app.js";
import { resolveArtifactConfig } from "../src/core/artifacts.js";
import { createStepRecorder } from "../src/core/step-recorder.js";
import { createLightweightCdpDriver, launchDirectCdpBrowser } from "../src/drivers/cdp-browser.js";
import { parseWebHierarchy } from "../src/drivers/playwright-parser.js";
import type { RawDriverService } from "../src/drivers/raw-driver.js";
import * as Spana from "../src/effect/index.js";
import { runEffectPromise } from "../src/effect/runtime.js";
import type { Element } from "../src/schemas/element.js";

const mode = process.env["BENCH_MODE"] ?? "fixture";
if (mode !== "fixture" && mode !== "browser") throw new RangeError(`Invalid BENCH_MODE ${mode}`);
const ops = Number(process.env["BENCH_OPS"] ?? (mode === "fixture" ? 2000 : 100));
if (!Number.isSafeInteger(ops) || ops < 1) throw new RangeError("Invalid BENCH_OPS");
const label = process.env["BENCH_LABEL"] ?? "current";
const output = process.env["BENCH_OUTPUT"];

const page: Element = {
  bounds: { x: 0, y: 0, width: 400, height: 400 },
  visible: true,
  children: [
    {
      id: "go",
      text: "Go",
      bounds: { x: 10, y: 20, width: 100, height: 40 },
      visible: true,
      clickable: true,
      children: [],
    },
  ],
};

function fixtureDriver(): RawDriverService {
  const hierarchy = JSON.stringify(page);
  return {
    dumpHierarchy: Effect.succeed(hierarchy),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array()),
    getDeviceInfo: Effect.succeed({
      platform: "web",
      deviceId: "fixture",
      name: "Fixture",
      isEmulator: false,
      screenWidth: 400,
      screenHeight: 400,
      driverType: "playwright",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.void,
  };
}

const parse = (raw: string): Element => {
  const el: Element = JSON.parse(raw);
  return el;
};

interface Sample {
  readonly label: string;
  readonly mode: string;
  readonly variant: string;
  readonly ops: number;
  readonly elapsedMs: number;
  readonly perOpUs: number;
}

const selector = mode === "fixture" ? { testID: "go" } : { css: "#go" };

async function measure(
  driver: RawDriverService,
  coordinator: Spana.CoordinatorConfig,
  appId: string,
): Promise<Sample[]> {
  const recorderFor = () =>
    createStepRecorder(
      driver,
      resolveArtifactConfig({ captureSteps: false, screenshot: false }),
      "bench",
      "web",
    );
  const variants: Record<string, () => Promise<void>> = {
    "promise-recorded": async () => {
      const app = createPromiseApp(driver, appId, coordinator, recorderFor());
      for (let i = 0; i < ops; i++) await app.tap(selector);
    },
    "native-recorded": () =>
      runEffectPromise(
        Effect.gen(function* () {
          for (let i = 0; i < ops; i++) yield* Spana.tap(selector);
        }).pipe(
          Effect.provideServiceEffect(
            Spana.AppSession,
            Spana.makeAppSession(driver, {
              appId,
              platform: "web",
              coordinator,
              recorder: recorderFor(),
            }),
          ),
        ),
      ),
    "promise-bare": async () => {
      const app = createPromiseApp(driver, appId, coordinator);
      for (let i = 0; i < ops; i++) await app.tap(selector);
    },
    "native-bare": () =>
      runEffectPromise(
        Effect.gen(function* () {
          for (let i = 0; i < ops; i++) yield* Spana.tap(selector);
        }).pipe(
          Effect.provideServiceEffect(
            Spana.AppSession,
            Spana.makeAppSession(driver, { appId, platform: "web", coordinator }),
          ),
        ),
      ),
  };
  const samples: Sample[] = [];
  const names = Object.keys(variants);
  const shift = Number(process.env["BENCH_ROUND"] ?? 0) % names.length;
  const order = [...names.slice(shift), ...names.slice(0, shift)];
  // Warm every variant once (JIT, hierarchy cache) outside the timed region.
  for (const name of order) await variants[name]!();
  for (const name of order) {
    const started = performance.now();
    await variants[name]!();
    const elapsedMs = performance.now() - started;
    samples.push({
      label,
      mode,
      variant: name,
      ops,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      perOpUs: Math.round((elapsedMs / ops) * 1000 * 10) / 10,
    });
  }
  return samples;
}

let samples: Sample[];
if (mode === "fixture") {
  samples = await measure(fixtureDriver(), { parse, defaults: { timeout: 1000 } }, "fixture");
} else {
  const browser = await launchDirectCdpBrowser({ headless: true, warmBrowser: false });
  try {
    const driver = await runEffectPromise(
      createLightweightCdpDriver({ cdpUrl: browser.browserWsUrl, freshContextPerFlow: false }),
    );
    const html = `<button id="go" style="position:absolute;left:10px;top:20px;width:100px;height:40px" onclick="window.n=(window.n||0)+1">Go</button>`;
    const url = `data:text/html,${encodeURIComponent(html)}`;
    await runEffectPromise(driver.launchApp(url));
    await runEffectPromise(driver.openLink(url));
    samples = await measure(
      driver,
      { parse: parseWebHierarchy, platform: "web", defaults: { timeout: 3000 } },
      url,
    );
    const taps: unknown = await runEffectPromise(driver.evaluate("window.n"));
    // 4 variants x (warm + timed) x ops taps must all have landed.
    if (taps !== ops * 8) throw new Error(`expected ${ops * 8} taps, got ${String(taps)}`);
  } finally {
    await browser.close();
  }
}
const json = JSON.stringify(samples);
if (output) writeFileSync(output, json);
console.log(json);
