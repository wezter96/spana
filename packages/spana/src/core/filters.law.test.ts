import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  applyTestFilters,
  collectGitChanges,
  collectTransitiveImports,
  createLogprobDecisionJudge,
  createOllamaDecisionJudge,
  decisionFilter,
  deterministicImpactFilter,
  isConfigOrLockfile,
  pathRuleFilter,
  probabilityFromTopLogprobs,
  type FilterCandidate,
  type FilterContext,
  type GitChanges,
  type TestFilter,
} from "./filters.js";

const changes = (files: string[], overrides: Partial<GitChanges> = {}): GitChanges => ({
  baseRef: "origin/main",
  files,
  entries: files.map((path) => ({ path, status: "M" })),
  diff: "diff",
  diffBytes: 4,
  truncated: false,
  ...overrides,
});
const candidate = (id: string, tags: string[] = [], file = `${id}.flow.ts`): FilterCandidate => ({
  id,
  name: id,
  file,
  tags,
});
const context = (git: GitChanges, cwd = "/repo"): FilterContext => ({
  cwd,
  changes: git,
  platforms: ["web"],
});
const fetchReturning = (value: unknown, status = 200, seen?: unknown[]): typeof fetch =>
  Object.assign(
    async (_url: string | URL | Request, init?: RequestInit) => {
      const url = typeof _url === "string" ? _url : _url instanceof URL ? _url.href : _url.url;
      seen?.push([url, init?.body]);
      return new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    },
    { preconnect: fetch.preconnect },
  );
const fixture = (files: Record<string, string>): string => {
  const cwd = mkdtempSync(join(tmpdir(), "spana-filter-laws-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  return cwd;
};

describe("filter path and git laws", () => {
  test("path normalization, git status parsing, and byte-exact diff truncation", () => {
    for (const path of "package.json bun.lock bun.lockb package-lock.json pnpm-lock.yaml yarn.lock spana.config.ts spana.config.prod.mjs src/package.json ./spana.config.mts".split(
      " ",
    )) {
      expect(isConfigOrLockfile(path)).toBe(true);
    }
    expect(isConfigOrLockfile(".\\config\\spana.config.js")).toBe(sep === "\\");
    for (const path of "spana.config.json spana.config..ts xspana.config.ts spana.config.prod.extra.ts package.json5 src/yarn.lockfile".split(
      " ",
    )) {
      expect(isConfigOrLockfile(path)).toBe(false);
    }
    expect(isConfigOrLockfile("custom.ts", "config/custom.ts")).toBe(true);
    expect(isConfigOrLockfile("config/custom.ts", "custom.ts")).toBe(false);

    const seen: string[][] = [];
    const out = collectGitChanges("base", "/repo", 10, (args) => {
      seen.push(args);
      if (args[0] === "merge-base") throw new Error("missing object");
      if (args[1] === "--name-status") {
        return '\nA\t./src\\added.ts\nD\tsrc/deleted.ts\nC100\tsrc/copy-from.ts\tsrc/copy-to.ts\nR100\tsrc/only-two.ts\nM\t"literal\\\\backslash.ts"\n';
      }
      return "1234567890";
    });
    expect(seen[1]?.[2]).toBe("base");
    const addedPath = sep === "\\" ? "src/added.ts" : "src\\added.ts";
    const backslashPath = sep === "\\" ? "literal/backslash.ts" : "literal\\backslash.ts";
    expect(out.entries.map((e) => `${e.status}:${e.path}`).join("|")).toBe(
      `A:${addedPath}|D:src/deleted.ts|C:src/copy-to.ts|R:src/only-two.ts|M:${backslashPath}`,
    );
    expect(out.files.join("|")).toBe(
      `${addedPath}|src/deleted.ts|src/copy-to.ts|src/only-two.ts|${backslashPath}`,
    );
    expect(out.truncated).toBe(false);
    expect(out.diffBytes).toBe(10);

    const runGit = (args: string[]): string =>
      args[0] === "merge-base"
        ? "base\n"
        : args[1] === "--name-status"
          ? "M\ta.ts\n"
          : "é".repeat(6);
    const at = collectGitChanges("base", "/repo", 12, runGit);
    const above = collectGitChanges("base", "/repo", 11, runGit);
    expect(at.diffBytes).toBe(12);
    expect(at.truncated).toBe(false);
    expect(above.truncated).toBe(true);
    expect(Buffer.byteLength(above.diff, "utf8")).toBeLessThanOrEqual(11);
  });

  test("git quoted-path decoding covers control escapes, octal boundaries, and malformed input", () => {
    const cases: Array<[string, string]> = [
      ['"tab\\tname.ts"', "tab\tname.ts"],
      ['"newline\\nname.ts"', "newline\nname.ts"],
      ['"carriage\\rname.ts"', "carriage\rname.ts"],
      ['"backspace\\bname.ts"', "backspace\bname.ts"],
      ['"formfeed\\fname.ts"', "formfeed\fname.ts"],
      ['"vertical\\vname.ts"', "vertical\vname.ts"],
      ['"bell\\aname.ts"', "bell\x07name.ts"],
      ['"quote\\"name.ts"', 'quote"name.ts'],
      ['"emoji😀\\"name.ts"', 'emoji😀"name.ts'],
      ['"unknown\\qname.ts"', "unknownqname.ts"],
      ['"octal\\101name.ts"', "octalAname.ts"],
      ['"octal\\1018name.ts"', "octalA8name.ts"],
      ['"unterminated.ts', '"unterminated.ts'],
    ];
    const raw = `${cases.map(([quoted]) => `M\t${quoted}`).join("\n")}\nM\tcrlf.ts\r\n`;
    const out = collectGitChanges("base", "/repo", 100, (args) => {
      if (args[0] === "merge-base") throw new Error("missing object");
      if (args[1] === "--name-status") return raw;
      return "diff";
    });
    expect(out.files).toEqual([...cases.map(([, decoded]) => decoded), "crlf.ts"]);
  });

  test("git name-status preserves trailing spaces and decodes quoted unicode paths", () => {
    const out = collectGitChanges("base", "/repo", 100, (args) => {
      if (args[0] === "merge-base") throw new Error("missing object");
      if (args[1] === "--name-status") {
        return 'M\t"src/unicode-\\303\\251.ts"\nM\tsrc/trailspace.ts \nR100\t"src/un\\303\\251-old.ts"\tsrc/new.ts\n';
      }
      return "diff";
    });
    expect(out.entries).toEqual([
      { path: "src/unicode-é.ts", status: "M" },
      { path: "src/trailspace.ts ", status: "M" },
      { path: "src/uné-old.ts", status: "D" },
      { path: "src/new.ts", status: "R" },
    ]);
    expect(out.files).toEqual([
      "src/unicode-é.ts",
      "src/trailspace.ts ",
      "src/uné-old.ts",
      "src/new.ts",
    ]);
  });
});

describe("decision probability and provider laws", () => {
  test("decision thresholds, file-size caps, and batch parsing are exact", async () => {
    const probabilities = [0, 0.199999, 0.2, 1, Number.NaN, -0.1, Number.POSITIVE_INFINITY];
    for (const probability of probabilities) {
      const filter = decisionFilter({ judge: () => ({ probability }) });
      const out = await filter.filter([candidate("flow")], context(changes(["src/a.ts"])));
      expect(out.exclude["flow"] !== undefined).toBe(probability >= 0 && probability < 0.2);
    }
    const seen: string[] = [];
    const filter = decisionFilter({
      maxFileBytes: 4,
      judge: ({ candidate: c }) => {
        seen.push(c.id);
        return { probability: 0 };
      },
    });
    const flows = [
      { ...candidate("at"), source: "1234" },
      { ...candidate("above"), source: "12345" },
      candidate("missing"),
    ];
    await filter.filter(flows, context(changes(["src/a.ts"])));
    expect(seen).toEqual(["at", "missing"]);

    const judge = createOllamaDecisionJudge({
      model: "m",
      fetchFn: fetchReturning({
        response: JSON.stringify({ "0": -2, "1": 2, x: 0 }),
        prompt_eval_count: 3,
        eval_count: 4,
      }),
    });
    const out = await judge({
      candidates: [candidate("zero"), candidate("one"), candidate("missing")],
      changes: changes(["a.ts"]),
    });
    expect(out.probabilities).toEqual({ zero: 0, one: 1, missing: 1 });
    expect(out.usage).toEqual({ calls: 1, tokens: 7, costUsd: 0 });
  });

  test("top-logprob normalization and fallback classification are robust", async () => {
    expect(probabilityFromTopLogprobs([])).toBeNull();
    expect(probabilityFromTopLogprobs([{ token: "maybe", logprob: 0 }])).toBeNull();
    expect(
      probabilityFromTopLogprobs([
        { token: " y ", logprob: Math.log(0.2) },
        { token: "true", logprob: Math.log(0.2) },
        { token: "0", logprob: Math.log(0.4) },
      ]),
    ).toBeCloseTo(0.5, 6);
    const probabilities: number[] = [];
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            token: fc.constantFrom(..."yes no y n true false 1 0 other".split(" ")),
            logprob: fc.float({ min: -1000, max: 1000, noNaN: true }),
          }),
        ),
        (entries) => {
          const p = probabilityFromTopLogprobs(entries);
          if (p !== null) probabilities.push(p);
        },
      ),
    );
    expect(probabilities.length).toBeGreaterThan(0);
    expect(probabilities.every((p) => Number.isFinite(p) && p >= 0 && p <= 1)).toBe(true);

    const cases = "YES yes true 1 NO no false 0 maybe".split(" ");
    for (const token of cases) {
      const judge = createLogprobDecisionJudge({
        provider: "openai",
        model: "m",
        fetchFn: fetchReturning({
          choices: [
            {
              message: { content: token },
              logprobs: { content: [{ top_logprobs: [{ token: "bad" }] }] },
            },
          ],
        }),
      });
      const out = await judge({ candidate: candidate("flow"), changes: changes(["a.ts"]) });
      expect(out.probability).toBe(
        token.toLowerCase().startsWith("n") || token === "0" || token.toLowerCase() === "false"
          ? 0.05
          : 0.95,
      );
    }
    const ollama = createLogprobDecisionJudge({
      provider: "ollama",
      model: "m",
      fetchFn: fetchReturning({
        response: "NO",
        logprobs: [{ top_logprobs: [{ token: "no", logprob: "bad" }] }],
      }),
    });
    expect(
      (await ollama({ candidate: candidate("flow"), changes: changes(["a.ts"]) })).probability,
    ).toBe(0.05);
  });
});

describe("deterministic rule and import-graph laws", () => {
  test("path rules, import graphs, depth, and deterministic impact boundaries", async () => {
    const filter = pathRuleFilter({
      rules: [
        {
          matchFlow: { tag: "billing", filePrefix: "flows/billing" },
          watchPaths: ["src/billing/"],
        },
        { matchFlow: {}, watchPaths: ["src/never/"] },
      ],
    });
    const flows = [
      candidate("hit", ["billing"], "flows/billing/a.flow.ts"),
      candidate("tag-only", ["billing"], "flows/other.flow.ts"),
      candidate("unowned"),
    ];
    const unaffected = await filter.filter(flows, context(changes(["src/other/x.ts"])));
    expect(Object.keys(unaffected.exclude)).toEqual(["hit"]);
    const affected = await filter.filter(flows, context(changes(["src/billing/x.ts"])));
    expect(affected.exclude).toEqual({});
    const windowsStyleRule = pathRuleFilter({
      rules: [{ matchFlow: { tag: "billing" }, watchPaths: ["src\\billing\\"] }],
    });
    const windowsStyleAffected = await windowsStyleRule.filter(
      flows,
      context(changes(["src/billing/x.ts"])),
    );
    expect(windowsStyleAffected.exclude).toEqual({});

    const directoryImportCwd = fixture({
      "sub/deep/flow.ts": 'import ".."; import "./"; import "../../shared";',
      "sub.ts": "",
      "sub/index.ts": 'import "../leaf";',
      "sub/deep/index.ts": 'import "../../leaf2";',
      "shared.ts": "",
      "leaf.ts": "",
      "leaf2.ts": "",
    });
    const directoryDeps = collectTransitiveImports(
      join(directoryImportCwd, "sub/deep/flow.ts"),
      directoryImportCwd,
      12,
      new Map(),
    );
    expect(directoryDeps).toContain("shared.ts");
    expect(directoryDeps).toContain("sub/index.ts");
    expect(directoryDeps).not.toContain("sub.ts");
    expect(directoryDeps).toContain("leaf.ts");
    expect(directoryDeps).toContain("sub/deep/index.ts");
    expect(directoryDeps).toContain("leaf2.ts");

    const cwd = fixture({
      "flow.ts":
        'import "./direct"; import type { X } from "./type-only.js"; export * from "./bar"; require( "./cjs" ); import("./dyn");',
      "direct.ts": 'import "./cycle";',
      "cycle.ts": 'import "./direct";',
      "type-only.ts": "",
      "bar/index.ts": "",
      "cjs.ts": "",
      "dyn.tsx": "",
    });
    const deps = collectTransitiveImports(join(cwd, "flow.ts"), cwd, 12, new Map());
    for (const path of "flow.ts direct.ts cycle.ts type-only.ts bar/index.ts cjs.ts dyn.tsx".split(
      " ",
    )) {
      expect(deps.has(path)).toBe(true);
    }

    const shadowedDirectoryCwd = fixture({
      "flow.ts": 'import "./helpers";',
      "helpers.ts": "",
      "helpers/index.ts": "",
    });
    const shadowedDirectoryDeps = collectTransitiveImports(
      join(shadowedDirectoryCwd, "flow.ts"),
      shadowedDirectoryCwd,
      12,
      new Map(),
    );
    expect(shadowedDirectoryDeps).toContain("helpers.ts");
    expect(shadowedDirectoryDeps).not.toContain("helpers/index.ts");

    const depthCwd = fixture({
      "flow.ts": 'import "./one";',
      "one.ts": 'import "./two";',
      "two.ts": 'import "./three";',
      "three.ts": "",
    });
    const one = collectTransitiveImports(join(depthCwd, "flow.ts"), depthCwd, 1, new Map());
    expect([...one].toSorted()).toEqual(["flow.ts", "one.ts"]);
    const two = collectTransitiveImports(join(depthCwd, "flow.ts"), depthCwd, 2, new Map());
    expect([...two].toSorted()).toEqual(["flow.ts", "one.ts", "two.ts"]);

    const impactCwd = fixture({
      "flows/feature.flow.ts": 'import "../src/feature.js";',
      "flows/other.flow.ts": "",
      "src/feature.ts": "",
    });
    const impactFlows = [
      candidate("feature", [], "flows/feature.flow.ts"),
      candidate("other", [], "flows/other.flow.ts"),
    ];
    const impact = deterministicImpactFilter();
    const impacted = await impact.filter(
      impactFlows,
      context(changes(["src/feature.ts"]), impactCwd),
    );
    expect(impacted.exclude).toEqual({ other: "unaffected by changed imports or path mappings" });
    const unmapped = await impact.filter(
      impactFlows,
      context(changes(["src/unmapped.ts"]), impactCwd),
    );
    expect(unmapped.exclude).toEqual({});
    expect(unmapped.note).toContain("src/unmapped.ts");
    const strict = deterministicImpactFilter({ failOpenOnUnmappedChange: false });
    const strictOut = await strict.filter(
      impactFlows,
      context(changes(["src/unmapped.ts"]), impactCwd),
    );
    expect(Object.keys(strictOut.exclude).toSorted()).toEqual(["feature", "other"]);
  });
});

describe("filter chaining and summary laws", () => {
  test("chained filters receive only survivors and empty-string reasons still exclude", async () => {
    const first: TestFilter = { name: "first", filter: () => ({ exclude: { a: "" } }) };
    const secondSeen: string[] = [];
    const second: TestFilter = {
      name: "second",
      filter: (flows) => {
        secondSeen.push(...flows.map((f) => f.id));
        return { exclude: { b: "second reason" } };
      },
    };
    const flows = [candidate("a"), candidate("b"), candidate("c")];
    const out = await applyTestFilters(
      ["A", "B", "C"],
      flows,
      [first, second],
      context(changes(["src/a.ts"])),
    );
    expect(secondSeen).toEqual(["b", "c"]);
    expect(out.kept).toEqual(["C"]);
    expect(out.excluded.map((e) => [e.filterName, e.reason])).toEqual([
      ["first", ""],
      ["second", "second reason"],
    ]);
  });

  test("candidate IDs colliding with Object prototype keys use exact own-entry semantics", async () => {
    const passthrough: TestFilter = { name: "passthrough", filter: () => ({ exclude: {} }) };
    const constructorOut = await applyTestFilters(
      ["constructor-item"],
      [candidate("constructor")],
      [passthrough],
      context(changes(["src/a.ts"])),
    );
    expect(constructorOut.kept).toEqual(["constructor-item"]);

    const protoFilter = pathRuleFilter({
      rules: [{ matchFlow: { tag: "owned" }, watchPaths: ["src/watched/"] }],
    });
    const protoOut = await applyTestFilters(
      ["proto-item"],
      [candidate("__proto__", ["owned"])],
      [protoFilter],
      context(changes(["src/unwatched.ts"])),
    );
    expect(protoOut.kept).toEqual([]);
    expect(protoOut.excluded[0]?.candidate.id).toBe("__proto__");
  });
});
