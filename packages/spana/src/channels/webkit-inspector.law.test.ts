import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseWebKitTargetListing } from "./webkit-inspector.js";

const optionalText = fc.option(fc.string({ maxLength: 40 }), { nil: undefined });
const targetRecord = fc.record({
  id: fc.oneof(fc.string({ minLength: 1, maxLength: 30 }), fc.integer({ min: -1000, max: 1000 })),
  title: optionalText,
  url: optionalText,
  type: optionalText,
  webSocketDebuggerUrl: optionalText,
  appId: optionalText,
});

describe("WebKit Inspector target parsing laws", () => {
  test("valid direct target records round-trip through normalization", () => {
    fc.assert(
      fc.property(fc.array(targetRecord, { maxLength: 12 }), (targets) => {
        const jsonTargets: Array<Record<string, unknown>> = JSON.parse(JSON.stringify(targets));
        const parsed = parseWebKitTargetListing(jsonTargets);
        expect(parsed).toEqual(
          targets.map((target) => ({
            id: String(target.id),
            ...(target.title === undefined ? {} : { title: target.title }),
            ...(target.url === undefined ? {} : { url: target.url }),
            type: target.type ?? "page",
            ...(target.webSocketDebuggerUrl === undefined
              ? {}
              : { webSocketDebuggerUrl: target.webSocketDebuggerUrl }),
            ...(target.appId === undefined ? {} : { appId: target.appId }),
          })),
        );
      }),
    );
  });

  test("arbitrary malformed input never produces empty ids or throws", () => {
    fc.assert(
      fc.property(fc.json(), (payload) => {
        const parsed = parseWebKitTargetListing(JSON.parse(payload));
        expect(parsed.length).toBeLessThanOrEqual(
          Array.isArray(JSON.parse(payload)) ? JSON.parse(payload).length : 0,
        );
        for (const target of parsed) {
          expect(target.id.length).toBeGreaterThan(0);
          expect(typeof target.type).toBe("string");
        }
      }),
    );
  });
});
