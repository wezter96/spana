// Separate process: never mix Spana's Effect version with the competitor's.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @template [A=void]
 * @typedef {object} KurogoEffect
 * @property {(...fns: ReadonlyArray<(self: KurogoEffect<A>) => KurogoEffect<A>>) => KurogoEffect<A>} pipe
 * @property {() => Generator<KurogoEffect<A>, A, never>} [Symbol.iterator]
 */

/**
 * @typedef {object} KurogoLayer
 * @property {(...fns: ReadonlyArray<(self: KurogoLayer) => KurogoLayer>) => KurogoLayer} pipe
 */

/**
 * @typedef {object} KurogoLocator
 * @property {string} [tag]
 */

/**
 * @typedef {object} KurogoEffectModule
 * @property {<A>(effect: KurogoEffect<A>) => Promise<A>} runPromise
 * @property {<A>(f: () => Generator<KurogoEffect<void>, A, void>) => KurogoEffect<A>} gen
 * @property {<A, B>(effect: KurogoEffect<A>, f: (value: A) => KurogoEffect<B>) => KurogoEffect<B>} flatMap
 * @property {KurogoEffect<void>} void
 * @property {(error: Error) => KurogoEffect<void>} fail
 * @property {<Item>(items: ReadonlyArray<Item>, f: (item: Item) => KurogoEffect<void>, options: { concurrency: number; discard: boolean }) => KurogoEffect<void>} forEach
 * @property {(next: KurogoEffect<void>) => (self: KurogoEffect<void>) => KurogoEffect<void>} andThen
 * @property {(layer: KurogoLayer) => <A>(self: KurogoEffect<A>) => KurogoEffect<A>} provide
 */

/**
 * @typedef {object} KurogoLayerModule
 * @property {(layer: KurogoLayer) => (self: KurogoLayer) => KurogoLayer} provide
 */

/**
 * @typedef {object} KurogoSocketModule
 * @property {KurogoLayer} layerWebSocketConstructorGlobal
 */

/**
 * @typedef {object} KurogoChromiumModule
 * @property {(wsUrl: string) => KurogoLayer} layerWebSocket
 */

/**
 * @typedef {object} KurogoLocatorModule
 * @property {(selector: string) => KurogoLocator} css
 * @property {(parent: KurogoLocator, child: KurogoLocator) => KurogoLocator} find
 * @property {(locator: KurogoLocator) => KurogoEffect<string>} innerText
 */

/**
 * @typedef {object} KurogoPageModule
 * @property {(markup: string) => KurogoEffect<void>} setContent
 * @property {<Arg>(fn: (value: Arg) => void, arg: Arg) => KurogoEffect<void>} evaluate
 * @property {(options: { viewport: { width: number; height: number } }) => <A>(self: KurogoEffect<A>) => KurogoEffect<A>} withIsolated
 */

/**
 * @typedef {object} KurogoEffectIndexModule
 * @property {KurogoEffectModule} Effect
 * @property {KurogoLayerModule} Layer
 */

/**
 * @typedef {object} KurogoIndexModule
 * @property {KurogoChromiumModule} Chromium
 * @property {KurogoLocatorModule} Locator
 * @property {KurogoPageModule} Page
 */

/**
 * @typedef {object} KurogoWorkerInput
 * @property {string} url
 * @property {string} html
 * @property {number} iterations
 * @property {string} scenario
 */

/**
 * @param {string} href
 * @returns {Promise<object>}
 */
async function importModule(href) {
  /** @type {unknown} */
  const loaded = await import(href);
  if (typeof loaded !== "object" || loaded === null) {
    throw new Error(`Module did not load as an object: ${href}`);
  }
  return loaded;
}

/**
 * @param {object} mod
 * @returns {mod is KurogoEffectIndexModule}
 */
function isEffectIndexModule(mod) {
  return "Effect" in mod && "Layer" in mod;
}

/**
 * @param {object} mod
 * @returns {mod is KurogoSocketModule}
 */
function isSocketModule(mod) {
  return "layerWebSocketConstructorGlobal" in mod;
}

/**
 * @param {object} mod
 * @returns {mod is KurogoIndexModule}
 */
function isKurogoIndexModule(mod) {
  return "Chromium" in mod && "Locator" in mod && "Page" in mod;
}

/**
 * @param {object} obj
 * @param {string} key
 * @returns {string}
 */
function readStringField(obj, key) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || typeof desc.value !== "string") {
    throw new Error("Invalid kurogo worker input payload");
  }
  return desc.value;
}

/**
 * @param {object} obj
 * @param {string} key
 * @returns {number}
 */
function readNumberField(obj, key) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || typeof desc.value !== "number") {
    throw new Error("Invalid kurogo worker input payload");
  }
  return desc.value;
}

/**
 * @param {unknown} parsed
 * @returns {KurogoWorkerInput}
 */
function validate(parsed) {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Invalid kurogo worker input payload");
  }
  return {
    url: readStringField(parsed, "url"),
    html: readStringField(parsed, "html"),
    iterations: readNumberField(parsed, "iterations"),
    scenario: readStringField(parsed, "scenario"),
  };
}

/**
 * @param {string} raw
 * @returns {KurogoWorkerInput}
 */
function parseWorkerInput(raw) {
  return validate(JSON.parse(raw));
}

const directory = process.env.KUROGO_DIR;
if (!directory)
  throw new Error("Set KUROGO_DIR to an isolated installation of kurogo@0.1.0 and effect@4.2.0");

/**
 * @param {string} relPath
 * @returns {Promise<object>}
 */
const load = (relPath) =>
  importModule(pathToFileURL(resolve(directory, "node_modules", relPath)).href);

const effectMod = await load("effect/dist/index.js");
if (!isEffectIndexModule(effectMod)) {
  throw new Error("Effect module missing expected exports");
}
const { Effect, Layer } = effectMod;

const socketMod = await load("effect/dist/socket/Socket.js");
if (!isSocketModule(socketMod)) {
  throw new Error("Socket module missing expected exports");
}
const Socket = socketMod;

const kurogoSource = process.env.KUROGO_SOURCE;
const kurogoMod = kurogoSource
  ? await importModule(pathToFileURL(resolve(kurogoSource)).href)
  : await load("kurogo/dist/index.js");
if (!isKurogoIndexModule(kurogoMod)) {
  throw new Error("Kurogo module missing expected exports");
}
const { Chromium, Locator, Page } = kurogoMod;

const { url, html, iterations, scenario } = parseWorkerInput(readFileSync(0, "utf8"));
const locator = Locator.find(Locator.css("#scope"), Locator.css(".target"));
const browserLayer = Chromium.layerWebSocket(url).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
);
const elapsed = await Effect.runPromise(
  Effect.gen(function* () {
    yield* Page.setContent(html);
    const checkText = Effect.flatMap(Locator.innerText(locator), (text) =>
      text === "Inside" ? Effect.void : Effect.fail(new Error("Kurogo result mismatch")),
    );
    yield* Effect.forEach(
      Array.from({ length: 20 }, (_, i) => i),
      () => checkText,
      {
        concurrency: 1,
        discard: true,
      },
    );
    const start = performance.now();
    yield* Effect.forEach(
      Array.from({ length: iterations }, (_, i) => i),
      (i) =>
        (scenario === "text-updates"
          ? Page.evaluate((value) => {
              const counter = document.getElementById("counter");
              if (counter) counter.textContent = String(value);
            }, i)
          : Effect.void
        ).pipe(Effect.andThen(checkText)),
      { concurrency: 1, discard: true },
    );
    return performance.now() - start;
  }).pipe(
    Page.withIsolated({ viewport: { width: 1280, height: 720 } }),
    Effect.provide(browserLayer),
  ),
);
console.log(elapsed);
