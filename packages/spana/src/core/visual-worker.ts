import { parentPort } from "node:worker_threads";
import { compareVisualBytes, type VisualOptions } from "./screenshot-compare.js";
parentPort?.on(
  "message",
  async ({
    expected,
    actual,
    options,
  }: {
    expected: Uint8Array;
    actual: Uint8Array;
    options: VisualOptions;
  }) => {
    try {
      parentPort?.postMessage({ result: await compareVisualBytes(expected, actual, options) }, []);
    } catch (error) {
      parentPort?.postMessage({ error: String(error) }, []);
    }
  },
);
