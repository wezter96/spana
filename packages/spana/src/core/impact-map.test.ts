import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  executedSourceFiles,
  siteOf,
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

  test("rejects unterminated and overflowing VLQ mapping fields", () => {
    expect(() => decodeMappings("g")).toThrow("Unterminated");
    expect(() => decodeMappings("////////////A")).toThrow("too large");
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

describe("impact map: map-less third-party scripts (3.40)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let port = 0;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname === "/malformed.js") {
          const map = Buffer.from(
            JSON.stringify({ sources: ["src/a.ts"], mappings: "g" }),
          ).toString("base64");
          return new Response(
            `function f(){}; f();\n//# sourceMappingURL=data:application/json;base64,${map}`,
          );
        }
        return new Response("function f(){}; f();");
      },
    });
    if (server.port === undefined) throw new Error("expected server port");
    port = server.port;
  });
  afterAll(() => server.stop(true));
  const ran = (url: string) => ({
    url,
    functions: [{ ranges: [{ startOffset: 0, endOffset: 20, count: 1 }] }],
  });

  test("a map-less script from another site is vendor:, the app's own and same-site ones stay url:", async () => {
    const files = await executedSourceFiles(
      [
        ran(`http://app.localhost:${port}/assets/app.js`),
        ran(`http://assets.app.localhost:${port}/chunk.js`),
        ran(`http://127.0.0.1:${port}/tag.js`),
      ],
      new Map(),
      { appOrigins: [`http://app.localhost:${port}`] },
    );
    expect(files).toEqual([
      "url:/assets/app.js",
      "url:/chunk.js",
      `vendor:http://127.0.0.1:${port}/tag.js`,
    ]);
  });

  test("a malformed source map degrades to unknown sources instead of failing the flow", async () => {
    const files = await executedSourceFiles(
      [ran(`http://app.localhost:${port}/malformed.js`)],
      new Map(),
      { appOrigins: [`http://app.localhost:${port}`] },
    );
    expect(files).toEqual(["url:/malformed.js"]);
  });

  test("a malformed cross-site source map is unknown rather than trusted as vendor code", async () => {
    const files = await executedSourceFiles(
      [ran(`http://127.0.0.1:${port}/malformed.js`)],
      new Map(),
      { appOrigins: [`http://app.localhost:${port}`] },
    );
    expect(files).toEqual(["url:/malformed.js"]);
  });

  test("ignoreScripts leaves a script out", async () => {
    const files = await executedSourceFiles(
      [
        ran(`http://app.localhost:${port}/assets/app.js`),
        ran(`http://app.localhost:${port}/vendor/widget.js`),
      ],
      new Map(),
      { appOrigins: [`http://app.localhost:${port}`], ignoreScripts: ["/vendor/*.js"] },
    );
    expect(files).toEqual(["url:/assets/app.js"]);
  });

  test("a vendor: entry does not make a flow run on every change", () => {
    const map = {
      version: 1 as const,
      flows: {
        "a.flow.ts": { files: ["src/a.ts", "vendor:https://cdn.example/tag.js"] },
        "b.flow.ts": { files: ["src/b.ts", "vendor:https://cdn.example/tag.js"] },
      },
    };
    expect(selectImpactedFlows(map, ["a.flow.ts", "b.flow.ts"], ["src/a.ts"]).flows).toEqual([
      "a.flow.ts",
    ]);
  });

  test("siteOf", () => {
    expect(siteOf("assets.app.example.com")).toBe("example.com");
    expect(siteOf("shop.example.co.uk")).toBe("example.co.uk");
    expect(siteOf("cdn.foo.io")).toBe("foo.io");
    expect(siteOf("127.0.0.1")).toBe("127.0.0.1");
    expect(siteOf("localhost")).toBe("localhost");
  });
});
