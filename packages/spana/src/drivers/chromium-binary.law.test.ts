import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { headlessShellParityArgs, isHeadlessShellPath } from "./chromium-binary.js";

describe("chromium binary laws", () => {
  test("shell detection is a basename contract, never a path-suffix substring", () => {
    const basename = fc.string({ maxLength: 80 }).filter((value) => !/[\\/]/.test(value));
    const prefix = fc.constantFrom("", "/opt/", "C:\\browsers\\", "nested/");
    fc.assert(
      fc.property(basename, prefix, (name, pathPrefix) => {
        const expected = /^(chrome-)?headless[-_]shell(\.exe)?$/i.test(name);
        expect(isHeadlessShellPath(`${pathPrefix}${name}`)).toBe(expected);
      }),
    );
  });

  test("site isolation parity is skipped only for an explicit shell opt-in or exact opt-out flag", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 80 }), { maxLength: 12 }), (extraArgs) => {
        const explicitOrOptedOut = extraArgs.some(
          (arg) =>
            arg === "--site-per-process" ||
            arg === "--disable-site-isolation-trials" ||
            arg.startsWith("--disable-site-isolation-trials="),
        );
        expect(headlessShellParityArgs(extraArgs)).toEqual(
          explicitOrOptedOut ? [] : ["--site-per-process"],
        );
      }),
    );
  });
});
