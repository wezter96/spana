import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import {
  compareScreenshots,
  compareVisualBytes,
  type VisualOptions,
  type VisualResult,
} from "./screenshot-compare.js";

const idle: Worker[] = [];
let active = 0;
const pending: Array<{ limit: number; start: () => void }> = [];
function wakeNext() {
  const pos = pending.findIndex((job) => active < job.limit);
  if (pos >= 0) pending.splice(pos, 1)[0]?.start();
}
const hits = new Map<string, VisualResult>();
function workerCompare(expected: Buffer, actual: Buffer, options: VisualOptions, limit: number) {
  return new Promise<VisualResult>((resolve, reject) => {
    const start = () => {
      let worker: Worker;
      try {
        const entry = import.meta.url.endsWith(".ts") ? "./visual-worker.ts" : "./visual-worker.js";
        worker = idle.pop() ?? new Worker(new URL(entry, import.meta.url));
      } catch (error) {
        reject(error);
        wakeNext();
        return;
      }
      active++;
      worker.ref();
      const finish = (reusable: boolean) => {
        worker.removeAllListeners("message");
        worker.removeAllListeners("error");
        worker.removeAllListeners("exit");
        active--;
        if (reusable) {
          worker.unref();
          idle.push(worker);
        } else void worker.terminate();
        wakeNext();
      };
      const failed = (error: unknown) => {
        finish(false);
        reject(error);
      };
      worker.once("error", failed);
      worker.once("exit", (code) => failed(new Error("Visual comparison worker exited: " + code)));
      worker.once("message", ({ result, error }: { result: VisualResult; error?: string }) => {
        finish(true);
        if (error) {
          reject(new Error(error));
          return;
        }
        if (result.diffImage) result.diffImage = Buffer.from(result.diffImage);
        if (result.maskedActual) result.maskedActual = Buffer.from(result.maskedActual);
        if (result.maskedExpected) result.maskedExpected = Buffer.from(result.maskedExpected);
        resolve(result);
      });
      try {
        worker.postMessage({ expected, actual, options }, []);
      } catch (error) {
        failed(error);
      }
    };
    if (active < limit) start();
    else pending.push({ limit, start });
  });
}

// Never cache a baseline path. Both images and every comparison option form the key.
export async function compareVisual(
  expected: Buffer,
  actual: Buffer,
  opts: VisualOptions,
  workers = 0,
): Promise<VisualResult> {
  if (!Number.isInteger(workers) || workers < 0 || workers > 8)
    throw new Error("comparisonWorkers must be between 0 and 8");
  if (expected.equals(actual)) return compareScreenshots(expected, actual, opts);
  const { mode, threshold, maxDiffPixelRatio, mask, maskColor } = opts;
  const options = { mode, threshold, maxDiffPixelRatio, mask, maskColor };
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        expected.length,
        mode,
        String(threshold),
        String(maxDiffPixelRatio),
        mask,
        maskColor,
      ]),
    )
    .update(expected)
    .update(actual)
    .digest("hex");
  const cached = hits.get(key);
  if (cached) return { ...cached };
  const result = workers
    ? await workerCompare(expected, actual, options, workers)
    : await compareVisualBytes(expected, actual, options);
  if (result.match) {
    if (hits.size >= 256) hits.delete(hits.keys().next().value ?? "");
    hits.set(key, { ...result });
  }
  return result;
}
