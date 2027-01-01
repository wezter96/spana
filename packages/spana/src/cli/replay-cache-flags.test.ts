import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { readReplayCacheFlag, type ReplayCacheFlags } from "./replay-cache-flags.js";

function read(arg: string, next?: string) {
  const flags: ReplayCacheFlags = {};
  const used = readReplayCacheFlag(arg, next, flags);
  return { flags, used };
}

describe("readReplayCacheFlag", () => {
  test("exact flags consume exactly their arguments", () => {
    expect(read("--strict-cache")).toEqual({ flags: { strictCache: true }, used: 1 });
    expect(read("--no-cache")).toEqual({ flags: { noCache: true }, used: 1 });
    expect(read("--cache-dir", "out")).toEqual({ flags: { cacheDir: "out" }, used: 2 });
  });

  test("--cache-dir without a value consumes nothing and sets nothing", () => {
    expect(read("--cache-dir")).toEqual({ flags: {}, used: 0 });
    expect(read("--cache-dir", undefined)).toEqual({ flags: {}, used: 0 });
  });

  test("lookalike and concatenated flags are never recognized", () => {
    for (const arg of [
      "--cache-dir=out",
      "--strict-cache=true",
      "--no-caching",
      "--strict-cachex",
      "-cache-dir",
      "--CACHE-DIR",
      "",
    ]) {
      expect(read(arg, "next").used).toBe(0);
      expect(read(arg, "next").flags).toEqual({});
    }
  });

  test("empty cache-dir values are consumed without discarding an earlier directory", () => {
    expect(read("--cache-dir", "")).toEqual({ flags: {}, used: 2 });
    const flags: ReplayCacheFlags = {};
    expect(readReplayCacheFlag("--cache-dir", "real-dir", flags)).toBe(2);
    expect(readReplayCacheFlag("--cache-dir", "", flags)).toBe(2);
    expect(flags.cacheDir).toBe("real-dir");
  });

  test("law: only exact flags consume arguments, and consumption never exceeds 2", () => {
    fc.assert(
      fc.property(fc.string(), fc.option(fc.string(), { nil: undefined }), (arg, next) => {
        const flags: ReplayCacheFlags = {};
        const used = readReplayCacheFlag(arg, next, flags);
        const recognized =
          arg === "--strict-cache" ||
          arg === "--no-cache" ||
          (arg === "--cache-dir" && next !== undefined);
        expect(used).toBe(recognized ? (arg === "--cache-dir" ? 2 : 1) : 0);
        const expected: ReplayCacheFlags = {};
        if (arg === "--strict-cache") expected.strictCache = true;
        if (arg === "--no-cache") expected.noCache = true;
        if (arg === "--cache-dir" && next) expected.cacheDir = next;
        expect(flags).toEqual(expected);
      }),
    );
  });
});
