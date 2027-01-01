import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseAppiumCredentials, readOptionRecord } from "./common.js";

describe("cloud common laws", () => {
  test("percent-encoded credential round-trips preserve exact unicode userinfo", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 24 }).filter((value) => value.isWellFormed()),
        fc.string({ minLength: 1, maxLength: 24 }).filter((value) => value.isWellFormed()),
        (username, password) => {
          const parsed = parseAppiumCredentials(
            `https://${encodeURIComponent(username)}:${encodeURIComponent(password)}@hub.example.test/wd/hub`,
            "Law Cloud",
          );
          expect(parsed.username).toBe(username);
          expect(parsed.password).toBe(password);
        },
      ),
    );
  });

  test("JSON-shaped option records are accepted by identity", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 3 }), { maxKeys: 8 }),
        (value) => {
          expect(readOptionRecord(value, "law:options")).toBe(value);
        },
      ),
    );
  });
});
