import { describe, expect, test } from "bun:test";
import { parseActivePortContents } from "./cdp-browser-launch.js";

describe("parseActivePortContents", () => {
  test("parses Chromium DevToolsActivePort contents", () => {
    expect(parseActivePortContents("9222\n/devtools/browser/abc-123\n")).toEqual({
      port: 9222,
      wsPath: "/devtools/browser/abc-123",
    });
    expect(parseActivePortContents("1\r\n/devtools/browser/min\r\n")).toEqual({
      port: 1,
      wsPath: "/devtools/browser/min",
    });
    expect(parseActivePortContents("65535\n/devtools/browser/max")).toEqual({
      port: 65535,
      wsPath: "/devtools/browser/max",
    });
  });

  test("rejects malformed numeric ports instead of accepting a numeric prefix", () => {
    for (const portLine of ["123abc", "123.5", "1e3", "+123", "-123", "NaN", "Infinity"]) {
      expect(parseActivePortContents(`${portLine}\n/devtools/browser/abc`)).toBeNull();
    }
  });

  test("rejects missing and out-of-range ports", () => {
    for (const portLine of ["", "0", "65536", "999999999999999999999"]) {
      expect(parseActivePortContents(`${portLine}\n/devtools/browser/abc`)).toBeNull();
    }
  });

  test("rejects missing or non-absolute websocket paths", () => {
    expect(parseActivePortContents("9222")).toBeNull();
    expect(parseActivePortContents("9222\ndevtools/browser/abc")).toBeNull();
  });
});
