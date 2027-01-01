import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coverageImpactFilter,
  executedSourceFiles,
  siteOf,
  decodeMappings,
  executedSourceIndices,
  mergeImpactMap,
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

  test("decodes explicit unmapped segments as negative sentinels", () => {
    expect(decodeMappings("AAAA,I")).toEqual([
      [
        [0, 0],
        [4, -1],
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

  test("explicit unmapped segments stay unknown instead of borrowing the prior source", () => {
    const script = "abcdefgh\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 5, endOffset: 7, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, { sources: ["src/a.ts"], mappings: "AAAA,I" }),
    ]).toEqual([]);
  });

  test("unmapped glue around one mapped source does not hide that source", () => {
    const script = "abcdefgh\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 0, endOffset: 7, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, { sources: ["src/a.ts"], mappings: "AAAA,I" }),
    ]).toEqual([0]);
  });

  test("a range beginning in unmapped glue uses the sole later mapped source", () => {
    const script = "abcdefghijkl\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 5, endOffset: 10, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, {
        sources: ["src/a.ts"],
        mappings: "AAAA,I,IAAA",
      }),
    ]).toEqual([0]);
  });

  test("a mapped range ending exactly at an unmapped segment keeps its source", () => {
    const script = "abcdefgh\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 0, endOffset: 4, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, { sources: ["src/a.ts"], mappings: "AAAA,I" }),
    ]).toEqual([0]);
  });

  test("a range beginning after an unmapped gap uses the later mapped source", () => {
    const script = "abcdefghijkl\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 9, endOffset: 12, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, {
        sources: ["src/a.ts", "src/b.ts"],
        mappings: "AAAA,I,ICAA",
      }),
    ]).toEqual([1]);
  });

  test("a range beginning inside a mapping segment uses that segment's source", () => {
    const script = "abcdefgh\nijklmnop\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 3, endOffset: 7, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, { sources: ["src/a.ts"], mappings: "AAAA" }),
    ]).toEqual([0]);
  });

  test("a range spanning multiple mapping sources remains unknown", () => {
    const script = "abcdefgh\nijklmnop\n";
    const coverage = {
      url: "http://x/app.js",
      functions: [{ ranges: [{ startOffset: 3, endOffset: 10, count: 1 }] }],
    };
    expect([
      ...executedSourceIndices(script, coverage, {
        sources: ["src/a.ts", "src/b.ts"],
        mappings: "AAAA;ACAA",
      }),
    ]).toEqual([]);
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
        const path = new URL(req.url).pathname;
        if (path === "/mixed-sources.js") {
          const map = Buffer.from(
            JSON.stringify({ sources: ["src/a.ts", 1, "src/b.ts"], mappings: "AAAA;AEAA" }),
          ).toString("base64");
          return new Response(
            `function f(){};\nf();\n//# sourceMappingURL=data:application/json;base64,${map}`,
          );
        }
        if (path === "/malformed.js") {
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

  test("non-string source entries preserve later source indexes instead of shifting them", async () => {
    const files = await executedSourceFiles(
      [
        {
          url: `http://app.localhost:${port}/mixed-sources.js`,
          functions: [{ ranges: [{ startOffset: 16, endOffset: 20, count: 1 }] }],
        },
      ],
      new Map(),
      { appOrigins: [`http://app.localhost:${port}`] },
    );
    expect(files).toEqual(["src/b.ts"]);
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

describe("impact map persistence and filtering", () => {
  function tempRepo() {
    const dir = mkdtempSync(join(tmpdir(), "spana-impact-map-"));
    mkdirSync(join(dir, "flows"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, ".spana"), { recursive: true });
    writeFileSync(join(dir, "flows/login.flow.ts"), 'export const login = "flow";\n');
    writeFileSync(
      join(dir, "flows/cart.flow.ts"),
      'import { shared } from "../src/shared";\nexport const cart = shared;\n',
    );
    writeFileSync(join(dir, "src/shared.ts"), 'export const shared = "shared";\n');
    writeFileSync(
      join(dir, ".spana/impact-map.json"),
      JSON.stringify({
        version: 1,
        flows: {
          "flows/login.flow.ts": { files: ["src/login.ts"] },
          "flows/cart.flow.ts": { files: ["src/cart.ts"] },
        },
      }),
    );
    return dir;
  }

  const candidates = [
    { id: "login-id", name: "login", file: "flows/login.flow.ts", tags: [] },
    { id: "cart-id", name: "cart", file: "flows/cart.flow.ts", tags: [] },
  ];
  const context = (cwd: string, files: string[]) => ({
    cwd,
    changes: { baseRef: "main", files, entries: [], diff: "", diffBytes: 0, truncated: false },
    platforms: [],
  });

  test("coverage filtering keeps only flows whose recorded or imported files changed", async () => {
    const dir = tempRepo();
    try {
      const output = await coverageImpactFilter().filter(
        candidates,
        context(dir, ["src/login.ts"]),
      );
      expect(output.exclude).toEqual({ "cart-id": "its recorded app sources did not change" });
      expect(output.note).toBe("1 of 2 flows touch the 1 changed file(s)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("coverage filtering traces a flow's imported helper into the recorded map", async () => {
    const dir = tempRepo();
    try {
      const output = await coverageImpactFilter().filter(
        candidates,
        context(dir, ["src/shared.ts"]),
      );
      expect(output.exclude).toEqual({ "login-id": "its recorded app sources did not change" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("documentation-only changes run no flows while unknown source changes run all", async () => {
    const dir = tempRepo();
    try {
      const docs = await coverageImpactFilter().filter(candidates, context(dir, ["docs/guide.md"]));
      expect(docs.exclude).toEqual({
        "login-id": "its recorded app sources did not change",
        "cart-id": "its recorded app sources did not change",
      });
      expect(docs.note).toBe("no relevant file changed");
      const unknown = await coverageImpactFilter().filter(
        candidates,
        context(dir, ["server/unmapped.ts"]),
      );
      expect(unknown.exclude).toEqual({});
      expect(unknown.note).toBe("no flow's map covers server/unmapped.ts: running all flows");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("config, lockfile, and malformed maps fail open to the whole suite", async () => {
    const dir = tempRepo();
    try {
      const lock = await coverageImpactFilter().filter(candidates, context(dir, ["bun.lock"]));
      expect(lock).toEqual({ exclude: {}, note: "config or lockfile changed — running all flows" });
      writeFileSync(join(dir, ".spana/impact-map.json"), "not json");
      const malformed = await coverageImpactFilter().filter(
        candidates,
        context(dir, ["src/login.ts"]),
      );
      expect(malformed.exclude).toEqual({});
      expect(malformed.note).toBe("no impact map yet: running all flows");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merging replaces passed flows, keeps other entries, sorts, and deduplicates files", () => {
    const dir = tempRepo();
    try {
      writeFileSync(
        join(dir, ".spana/impact-map.json"),
        JSON.stringify({
          version: 1,
          flows: {
            "flows/login.flow.ts": { files: ["src/stale-login.ts"] },
            "flows/cart.flow.ts": { files: ["src/stable-cart.ts"] },
          },
        }),
      );
      const attachment = join(dir, "impact.json");
      writeFileSync(attachment, JSON.stringify({ files: ["src/b.ts", "src/a.ts", "src/b.ts", 1] }));
      const output = mergeImpactMap(
        [
          {
            name: "login",
            status: "passed",
            attachments: [{ name: "impact-sources", path: attachment }],
          },
          {
            name: "cart",
            status: "failed",
            attachments: [{ name: "impact-sources", path: attachment }],
          },
        ],
        new Map([
          ["login", "flows/login.flow.ts"],
          ["cart", "flows/cart.flow.ts"],
        ]),
        dir,
      );
      expect(output).toBe(join(dir, ".spana/impact-map.json"));
      const merged = JSON.parse(readFileSync(output, "utf8"));
      expect(merged).toEqual({
        version: 1,
        flows: {
          "flows/login.flow.ts": { files: ["src/a.ts", "src/b.ts"] },
          "flows/cart.flow.ts": { files: ["src/stable-cart.ts"] },
        },
      });
      expect(readFileSync(output, "utf8").endsWith("}\n")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
