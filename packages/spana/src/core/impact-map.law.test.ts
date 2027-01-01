import { expect, test } from "bun:test";
import fc from "fast-check";
import { normalizeSourcePath, selectImpactedFlows, type ImpactMap } from "./impact-map.js";

const pathPart = fc.stringMatching(/^[a-z0-9_-]{1,10}$/);
const sourcePath = fc
  .array(pathPart, { minLength: 1, maxLength: 5 })
  .map((parts) => parts.join("/"));

test("law: normalized source paths never retain query, fragment, or leading relative/root syntax", () => {
  fc.assert(
    fc.property(
      sourcePath,
      fc.option(fc.constantFrom("?v=1", "#hash", "?v=1#hash"), { nil: undefined }),
      fc.boolean(),
      (path, suffix, leadingSlash) => {
        const input = `${leadingSlash ? "/" : ""}${path}${suffix ?? ""}`;
        const normalized = normalizeSourcePath(input);
        expect(normalized.includes("?")).toBe(false);
        expect(normalized.includes("#")).toBe(false);
        expect(normalized.startsWith("/")).toBe(false);
        expect(normalized.startsWith("./")).toBe(false);
        expect(normalized.startsWith("../")).toBe(false);
      },
    ),
  );
});

test("law: a fully covered changed file never drops a flow that recorded it", () => {
  fc.assert(
    fc.property(
      sourcePath,
      fc.boolean(),
      fc.constantFrom("flows/login.flow.ts", "flows/cart.flow.ts"),
      (changed, shared, owner) => {
        const other =
          owner === "flows/login.flow.ts" ? "flows/cart.flow.ts" : "flows/login.flow.ts";
        const map: ImpactMap = {
          version: 1,
          flows: {
            [owner]: { files: [changed] },
            [other]: { files: [shared ? changed : `other-${changed}`] },
          },
        };
        const selection = selectImpactedFlows(map, [owner, other], [changed], () => false);
        expect(selection.flows).toEqual(shared ? [owner, other].toSorted() : [owner]);
      },
    ),
  );
});
