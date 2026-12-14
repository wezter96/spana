import { expect, test } from "bun:test";
import { decodeScreenshot } from "./screenshot-format.js";

test("bulk screenshot decoding preserves every byte and rejects malformed input", () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  expect(bytes.equals(decodeScreenshot(bytes.toString("base64")))).toBe(true);
  expect(() => decodeScreenshot("%%%")).toThrow();
});
