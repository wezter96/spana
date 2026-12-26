import type { WebContextIsolation } from "../schemas/config.js";

/**
 * Default worker contexts per Chromium process when `maxContextsPerBrowser` is unset.
 *
 * Direct CDP: 16. With page compositing on the CPU software path (see
 * `softwareGlArgs` in `drivers/wasm-utils.ts`) one browser process is no longer the bottleneck: on a
 * 468-flow suite at 24 workers one browser was as fast as 3 or 6 (21.0 s vs 21.4 / 22.5 s) and used
 * the least CPU, since each extra browser brings its own GPU, network and browser processes.
 * 16 keeps runs up to 16 workers in one browser and splits larger ones.
 * Direct CDP with `contextIsolation: "fresh"`: 2. Every flow creates a browser context, a page and a
 * first navigation, and one browser process does those one at a time: 200 flows at 16 workers took
 * 6.1 s with 16 contexts per browser, 4.2 s with 4 and 4.1 s with 2.
 * Playwright: 2 (each context costs a Node↔browser pipe round trip).
 * obscura: 1 (its CDP connections run in parallel, the contexts of one connection do not).
 * blood-browser: 8 (each target runs in its own OS page process; 8 per front process balances
 * front-process WebSocket multiplexing against front-process startup overhead).
 */
export function resolveMaxContextsPerBrowser(
  configured: number | undefined,
  engine: string | undefined,
  contextIsolation?: WebContextIsolation,
): number {
  if (configured !== undefined) return Math.max(1, configured);
  // obscura runs each CDP connection on its own thread, but Spana multiplexes a browser's contexts
  // over one WebSocket: one obscura per worker keeps workers parallel (8 flows: 1.03 s -> 0.5 s).
  if (engine === "obscura") return 1;
  if (engine === "blood-browser") return 8;
  if (engine === "playwright") return 2;
  return contextIsolation === "fresh" ? 2 : 16;
}

/** Browser processes needed for `workers` contexts at `perBrowser` contexts each (at least 1). */
export function browserCountFor(workers: number, perBrowser: number): number {
  return Math.ceil(Math.max(1, workers) / Math.max(1, perBrowser));
}
