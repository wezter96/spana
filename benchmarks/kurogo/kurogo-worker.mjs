// Separate process: never mix Spana's Effect version with the competitor's.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const directory = process.env.KUROGO_DIR;
if (!directory)
  throw new Error("Set KUROGO_DIR to an isolated installation of kurogo@0.1.0 and effect@4.2.0");
const load = (path) => import(pathToFileURL(resolve(directory, "node_modules", path)).href);
const { Effect, Layer } = await load("effect/dist/index.js");
const Socket = await load("effect/dist/socket/Socket.js");
const { Chromium, Locator, Page } = process.env.KUROGO_SOURCE
  ? await import(pathToFileURL(resolve(process.env.KUROGO_SOURCE)).href)
  : await load("kurogo/dist/index.js");
const { url, html, iterations, scenario } = JSON.parse(readFileSync(0, "utf8"));
const locator = Locator.find(Locator.css("#scope"), Locator.css(".target"));
const browserLayer = Chromium.layerWebSocket(url).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
);
const elapsed = await Effect.runPromise(
  Effect.gen(function* () {
    yield* Page.setContent(html);
    for (let i = 0; i < 20; i++) {
      if ((yield* Locator.innerText(locator)) !== "Inside")
        return yield* Effect.fail(new Error("Kurogo result mismatch"));
    }
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      if (scenario === "text-updates") {
        yield* Page.evaluate((value) => {
          document.getElementById("counter").textContent = String(value);
        }, i);
      }
      if ((yield* Locator.innerText(locator)) !== "Inside")
        return yield* Effect.fail(new Error("Kurogo result mismatch"));
    }
    return performance.now() - start;
  }).pipe(
    Page.withIsolated({ viewport: { width: 1280, height: 720 } }),
    Effect.provide(browserLayer),
  ),
);
console.log(elapsed);
