import { describe, expect, test } from "bun:test";
import {
  decodeMappings,
  executedSourceIndices,
  normalizeSourcePath,
  selectImpactedFlows,
  type ImpactMap,
} from "./impact-map.js";

describe("impact map (0.22 item 8)", () => {
  test("decodes source map mappings into generated column and source index", () => {
    // Line 0 from source 0; line 1 from source 1 (C = +1); line 2 two segments, the 2nd at col 8 back in source 0.
    expect(decodeMappings("AAAA;ACAA;AAAA,QDAA")).toEqual([
      [[0, 0]],
      [[0, 1]],
      [
        [0, 1],
        [8, 0],
      ],
    ]);
  });

  test("a function that never ran does not count its source as executed", () => {
    const script = "function a(){return 1}\nfunction b(){return 2}\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [
        { ranges: [{ startOffset: 0, endOffset: script.length, count: 1 }] },
        { ranges: [{ startOffset: 0, endOffset: 22, count: 1 }] },
        { ranges: [{ startOffset: 23, endOffset: 45, count: 0 }] },
      ],
    };
    const map = { sources: ["src/a.ts", "src/b.ts"], mappings: "AAAA;ACAA" };
    expect([...executedSourceIndices(script, coverage, map)]).toEqual([0]);
  });

  test("source paths lose bundler prefixes and query strings", () => {
    expect(normalizeSourcePath("webpack://app/./src/App.tsx")).toBe("src/App.tsx");
    expect(normalizeSourcePath("../src/a.ts?v=3")).toBe("src/a.ts");
    expect(normalizeSourcePath("/src/main.tsx")).toBe("src/main.tsx");
  });

  const map: ImpactMap = {
    version: 1,
    flows: {
      "flows/login.flow.ts": { files: ["flows/login.flow.ts", "src/Login.tsx", "src/api.ts"] },
      "flows/cart.flow.ts": { files: ["flows/cart.flow.ts", "src/Cart.tsx", "src/api.ts"] },
    },
  };
  const flows = ["flows/login.flow.ts", "flows/cart.flow.ts", "flows/new.flow.ts"];

  test("runs the flows that touch a changed file, plus flows not in the map", () => {
    const sel = selectImpactedFlows(map, flows, ["src/Cart.tsx"]);
    expect(sel.flows).toEqual(["flows/cart.flow.ts", "flows/new.flow.ts"]);
    expect(selectImpactedFlows(map, flows, ["src/api.ts"]).flows).toEqual(flows.toSorted());
  });

  test("an app in a subfolder needs sourceRoot; a same-named file elsewhere is not covered", () => {
    const sub = selectImpactedFlows(map, flows, ["apps/web/src/Cart.tsx"], undefined, "apps/web");
    expect(sub.flows).toEqual(["flows/cart.flow.ts", "flows/new.flow.ts"]);
    expect(selectImpactedFlows(map, flows, ["apps/web/src/Cart.tsx"]).flows).toBeUndefined();
    expect(selectImpactedFlows(map, flows, ["server/src/api.ts"]).flows).toBeUndefined();
  });

  test("a change no map covers runs every flow; docs alone run none", () => {
    const sel = selectImpactedFlows(map, flows, ["server/routes.ts", "src/Login.tsx"]);
    expect(sel.flows).toBeUndefined();
    expect(sel.reason).toMatch(/server\/routes\.ts/);
    expect(selectImpactedFlows(map, flows, ["README.md"]).flows).toEqual([]);
    expect(selectImpactedFlows(undefined, flows, ["src/a.ts"]).flows).toBeUndefined();
  });

  test("a flow that ran a script of unknown sources runs on any change (3.37)", () => {
    const withUnknown: ImpactMap = {
      version: 1,
      flows: {
        ...map.flows,
        "flows/feature.flow.ts": { files: ["url:/assets/feature.js", "flows/feature.flow.ts"] },
      },
    };
    const all = [...flows, "flows/feature.flow.ts"];
    expect(selectImpactedFlows(withUnknown, all, ["src/Cart.tsx"]).flows).toEqual([
      "flows/cart.flow.ts",
      "flows/feature.flow.ts",
      "flows/new.flow.ts",
    ]);
  });
});
