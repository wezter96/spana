import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { resolveAndroidKeyCode, resolveIOSKey } from "./native-keys.js";

describe("native key mapping laws", () => {
  test("iOS supported aliases resolve case-insensitively through exact public contracts", () => {
    expect(resolveIOSKey(" Enter ")).toEqual({ kind: "text", text: "\n" });
    expect(resolveIOSKey("return")).toEqual({ kind: "text", text: "\n" });
    expect(resolveIOSKey("TAB")).toEqual({ kind: "text", text: "\t" });
    expect(resolveIOSKey("backspace")).toEqual({ kind: "text", text: "\b" });
    expect(resolveIOSKey("space")).toEqual({ kind: "text", text: " " });
    expect(resolveIOSKey("home")).toEqual({ kind: "button", button: "home" });
    expect(resolveIOSKey("volumeUp")).toEqual({ kind: "button", button: "volumeUp" });
    expect(resolveIOSKey("VOLUMEDOWN")).toEqual({ kind: "button", button: "volumeDown" });
  });

  test("Android supported aliases resolve case-insensitively and numeric strings stay exact", () => {
    expect(resolveAndroidKeyCode(" Enter ")).toBe(66);
    expect(resolveAndroidKeyCode("return")).toBe(66);
    expect(resolveAndroidKeyCode("TAB")).toBe(61);
    expect(resolveAndroidKeyCode("Backspace")).toBe(67);
    expect(resolveAndroidKeyCode("delete")).toBe(112);
    expect(resolveAndroidKeyCode("escape")).toBe(111);
    expect(resolveAndroidKeyCode("arrowup")).toBe(19);
    expect(resolveAndroidKeyCode("down")).toBe(20);
    expect(resolveAndroidKeyCode("LEFT")).toBe(21);
    expect(resolveAndroidKeyCode("arrowright")).toBe(22);
    expect(resolveAndroidKeyCode("home")).toBe(3);
    expect(resolveAndroidKeyCode("back")).toBe(4);
    expect(resolveAndroidKeyCode("power")).toBe(26);
    expect(resolveAndroidKeyCode("volumeup")).toBe(24);
    expect(resolveAndroidKeyCode("VOLUMEDOWN")).toBe(25);
    expect(resolveAndroidKeyCode("066")).toBe(66);
  });

  test("Object.prototype key names never become inherited pseudo-mappings", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      expect(() => resolveIOSKey(key)).toThrow(`Unsupported key "${key}" on iOS`);
      expect(() => resolveAndroidKeyCode(key)).toThrow(`Unsupported key "${key}" on Android`);
    }
  });

  test("every arbitrary iOS key either throws or returns exactly typed text/button data", () => {
    fc.assert(
      fc.property(fc.string(), (key) => {
        try {
          const action = resolveIOSKey(key);
          return action.kind === "button"
            ? typeof action.button === "string"
            : action.kind === "text" && typeof action.text === "string";
        } catch {
          return true;
        }
      }),
    );
  });

  test("every positive safe integer string round-trips as the same Android keycode", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (code) => {
        expect(resolveAndroidKeyCode(String(code))).toBe(code);
      }),
    );
  });

  test("zero, negative, fractional, overflowing, and non-numeric Android keys throw", () => {
    for (const key of ["", "0", "-1", "1.5", `${Number.MAX_SAFE_INTEGER + 1}`, "abc"]) {
      expect(() => resolveAndroidKeyCode(key)).toThrow("Unsupported key");
    }
  });
});
