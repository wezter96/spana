import { describe, expect, test } from "bun:test";
import { matchesBlockPattern, resourceBlockPatterns } from "./resource-block.js";

const blocked = (url: string, types: string[]) =>
  resourceBlockPatterns(types).some((p) => matchesBlockPattern(url, p));

describe("blockResources patterns", () => {
  test("cover asset URLs with a query string or fragment (cache-busted bundler output)", () => {
    expect(blocked("https://app.test/assets/logo.png", ["image"])).toBe(true);
    expect(blocked("https://app.test/assets/logo.png?v=3", ["image"])).toBe(true);
    expect(blocked("https://app.test/fonts/inter.woff2?h=1a2b", ["font"])).toBe(true);
    expect(blocked("https://app.test/icons.svg#home", ["image"])).toBe(true);
  });

  test("leave documents, scripts and API calls alone", () => {
    for (const url of [
      "https://app.test/",
      "https://app.test/app.js",
      "https://app.test/api/users?sort=name",
      "https://app.test/api/images",
    ]) {
      expect(blocked(url, ["image", "font", "media", "stylesheet"])).toBe(false);
    }
  });
});
