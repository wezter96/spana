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
    expect(blocked("https://app.test/assets/logo.pngx", ["image"])).toBe(false);
    expect(blocked("https://app.test/assets/logo.pngx?v=3", ["image"])).toBe(false);
  });

  test("deduplicates repeated types and ignores unknown resource names", () => {
    expect(resourceBlockPatterns(["image", "image", "unknown"])).toEqual(
      resourceBlockPatterns(["image"]),
    );
  });

  test("escapes query separators and follows Chromium's zero-or-one question wildcard", () => {
    expect(matchesBlockPattern("logo.png?v=1", "*.png\\?*")).toBe(true);
    expect(matchesBlockPattern("logo.pngx", "*.png\\?*")).toBe(false);
    expect(matchesBlockPattern("ab", "a?b")).toBe(true);
    expect(matchesBlockPattern("acb", "a?b")).toBe(true);
    expect(matchesBlockPattern("acdb", "a?b")).toBe(false);
  });

  test("emits exact base, query, and fragment patterns for every supported extension", () => {
    const cases = {
      image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif", "bmp"],
      font: ["woff", "woff2", "ttf", "otf", "eot"],
      media: ["mp4", "webm", "ogg", "mp3", "wav", "m4a", "mov"],
      stylesheet: ["css"],
    } as const;
    for (const [type, extensions] of Object.entries(cases)) {
      expect(resourceBlockPatterns([type])).toEqual(
        extensions.flatMap((ext) => [`*.${ext}`, `*.${ext}\\?*`, `*.${ext}#*`]),
      );
    }
  });

  test("matches long URLs iteratively without recursion limits", () => {
    const input = `/${"a".repeat(20_000)}.png`;
    expect(matchesBlockPattern(input, "/*.png")).toBe(true);
    expect(matchesBlockPattern(input, "/*.css")).toBe(false);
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
