// Measure just the host-side conversion, independent of WDA and network latency.
import { decodeScreenshot } from "../src/core/screenshot-format.js";

for (const size of [64 * 1024, 1024 * 1024]) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 256;
  const encoded = bytes.toString("base64");
  const oldTimes: number[] = [];
  const newTimes: number[] = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    const old = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const mid = performance.now();
    const decoded = decodeScreenshot(encoded);
    const end = performance.now();
    if (!bytes.equals(old) || !bytes.equals(decoded)) throw new Error("Screenshot bytes changed");
    if (i >= 2) {
      oldTimes.push(mid - start);
      newTimes.push(end - mid);
    }
  }
  const median = (ns: number[]) => ns.toSorted((a, b) => a - b)[4];
  console.log({ size, previousMs: median(oldTimes), bulkMs: median(newTimes) });
}
