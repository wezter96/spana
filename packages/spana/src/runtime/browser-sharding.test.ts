import { describe, expect, test } from "bun:test";
import { browserCountFor, resolveMaxContextsPerBrowser } from "./browser-sharding.js";

describe("browser sharding defaults", () => {
  test("Direct CDP packs up to 16 contexts into one browser by default", () => {
    // One browser ran sokhem's 468 flows at 24 workers as fast as 3 or 6 browsers once GPU
    // compositing was off (21.0 s vs 21.4 / 22.5 s), with the least CPU; more browsers only cost CPU.
    expect(resolveMaxContextsPerBrowser(undefined, "cdp")).toBe(16);
    expect(browserCountFor(16, resolveMaxContextsPerBrowser(undefined, "cdp"))).toBe(1);
    expect(browserCountFor(24, resolveMaxContextsPerBrowser(undefined, "cdp"))).toBe(2);
  });

  test("Playwright keeps 2 per browser and an explicit value wins", () => {
    expect(resolveMaxContextsPerBrowser(undefined, "playwright")).toBe(2);
    expect(resolveMaxContextsPerBrowser(4, "cdp")).toBe(4);
    expect(resolveMaxContextsPerBrowser(0, "cdp")).toBe(1);
    expect(resolveMaxContextsPerBrowser(undefined, "obscura")).toBe(1);
    expect(resolveMaxContextsPerBrowser(4, "obscura")).toBe(4);
    expect(resolveMaxContextsPerBrowser(undefined, "blood-browser")).toBe(8);
    expect(browserCountFor(0, 16)).toBe(1);
  });
});
