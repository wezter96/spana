import { parentPort } from "node:worker_threads";
import { compareScreenshots, type CompareOptions } from "./screenshot-compare.js";
parentPort?.on(
  "message",
  ({
    expected,
    actual,
    options,
  }: {
    expected: Uint8Array;
    actual: Uint8Array;
    options: CompareOptions;
  }) => {
    try {
      parentPort?.postMessage({ result: compareScreenshots(expected, actual, options) }, []);
    } catch (error) {
      parentPort?.postMessage({ error: String(error) }, []);
    }
  },
);
