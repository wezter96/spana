import { describe, expect, test } from "bun:test";
import { parseHdcTargets } from "./harmony.js";

describe("parseHdcTargets", () => {
  test("trims CRLF output and skips empty, failure, and blank records", () => {
    expect(
      parseHdcTargets(
        "\r\n[Empty]\r\n[Fail] no devices found\r\n127.0.0.1:5555 \r\n\tFMR0224100012345\t\n\n",
      ),
    ).toEqual(["127.0.0.1:5555", "FMR0224100012345"]);
  });

  test("returns an empty list for empty and failure-only output", () => {
    expect(parseHdcTargets("")).toEqual([]);
    expect(parseHdcTargets("\n[Empty]\n[Fail] offline\n")).toEqual([]);
  });
});
