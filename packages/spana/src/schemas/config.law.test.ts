import { expect, test } from "bun:test";
import fc from "fast-check";
import { validateConfig } from "./config.js";
import { isSystemUISelector } from "./selector.js";

test("configuration omits absent settings and still rejects unknown keys", () => {
  expect(validateConfig({ execution: undefined })).toEqual({});
  expect(() => validateConfig({ unknownKey: undefined })).toThrow();
  fc.assert(
    fc.property(fc.boolean(), (headless) => {
      expect(validateConfig({ execution: { web: { headless, channel: undefined } } })).toEqual({
        execution: { web: { headless } },
      });
    }),
  );
});

test("an unset browser option preserves settings from prototype getters", () => {
  class WebOptions {
    channel = undefined;
    get headless() {
      return false;
    }
  }
  expect(validateConfig({ execution: { web: new WebOptions() } })).toEqual({
    execution: { web: { headless: false } },
  });
});

test("untrusted selectors enable system UI only for the boolean true", () => {
  fc.assert(
    fc.property(fc.oneof(fc.boolean(), fc.string(), fc.integer()), (flag) => {
      const selector = { text: "Continue" };
      Reflect.set(selector, "systemUI", flag);
      expect(isSystemUISelector(selector)).toBe(flag === true);
    }),
  );
});
