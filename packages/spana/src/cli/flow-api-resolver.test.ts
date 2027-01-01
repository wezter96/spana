import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createFlowApiEntryResolver,
  createFlowApiResolveHook,
  createInstalledFlowApiEntryResolver,
  flowApiEntryPaths,
  readFlowApiEntrySources,
  exportedNames,
  importsOnly,
  resolveNodeFlowApiSpecifier,
} from "./flow-api-resolver.js";

const names = new Set(["flow", "defineConfig"]);

describe("importsOnly", () => {
  test.each([
    'import{flow}from"spana-test";',
    'import type{Unknown}from"spana-test";\nimport{flow}from"spana-test";',
    'export{flow}from"spana-test";',
    'import { flow } from "spana-test";',
    "import { flow as f, defineConfig } from 'spana-test'",
    'import {\n  flow,\n  type Unknown,\n} from "spana-test";',
    'import type { Unknown } from "spana-test";\nimport { flow } from "spana-test";',
    'export { flow } from "spana-test";',
    'import { flow } from "spana-test";\nconst os = await import("node:os");',
  ])("covers %s", (source) => {
    expect(importsOnly(source, names)).toBe(true);
  });

  test.each([
    'import { flow, Unknown } from "spana-test";',
    'import * as spana from "spana-test";',
    'import spana from "spana-test";',
    'import "spana-test";',
    "const local = 1;",
    'import{flow}from"spana-test";\nimport{notExported}from"spana-test";',
    'import { flow } from "spana-test";\nconst all = await import("spana-test");',
    'const { flow } = require("spana-test");',
    'import { flow /* , */ } from "spana-test";',
    'const all = await import(["spana", "test"].join("-"));',
    'import { flow } from "spana-test";\nconst all = await import(["spana", "test"].join("-"));',
    'import { flow } from "spana-test";\nconst all = await import("spana" + "-test");',
    'import { flow } from "spana-test";\nconst all = await import /* x */ ("spana" + "-test");',
    'import { flow } from "spana-test";\nconst all = require(`spana-${kind}`);',
  ])("does not cover %s", (source) => {
    expect(importsOnly(source, names)).toBe(false);
  });
});

test("exportedNames reads the export list at the end of a built entry", () => {
  const built = 'import{a as b}from"./x.js";export{b as flow,defineConfig,c as default};\n';
  expect([...exportedNames(built)]).toEqual(["flow", "defineConfig", "default"]);
  expect([...exportedNames("export { flow as f };")]).toEqual(["f"]);
  expect([...exportedNames("export{flow}")]).toEqual(["flow"]);
  expect([...exportedNames("export{flow};console.log(1)")]).toEqual([""]);
  expect([...exportedNames("const a = 1;")]).toEqual([""]);
});

describe("importsOnly adversarial type specifiers", () => {
  test("type as an alias is a runtime import of the export named type", () => {
    const source = 'import { type as Type } from "spana-test";';
    expect(importsOnly(source, new Set(["flow"]))).toBe(false);
    expect(importsOnly(source, new Set(["type"]))).toBe(true);
  });

  test("nested type modifiers and comments keep their distinct meanings", () => {
    expect(importsOnly('import { type type as Type } from "spana-test";', new Set())).toBe(true);
    expect(importsOnly('import { type flow as Flow } from "spana-test";', new Set())).toBe(true);
    expect(
      importsOnly('import { type /* comment */ as Type } from "spana-test";', new Set(["type"])),
    ).toBe(false);
  });

  test("computed import and require spellings are rejected without false positives", () => {
    expect(
      importsOnly(
        'import { flow } from "spana-test";\nconst x = await import // hidden\n ("node:os");',
        names,
      ),
    ).toBe(false);
    expect(
      importsOnly('import { flow } from "spana-test";\nconst x = require/*hidden*/(name);', names),
    ).toBe(false);
    expect(
      importsOnly(
        'import { flow } from "spana-test";\nconst x = someimport(name); const meta = import.meta.url;',
        names,
      ),
    ).toBe(true);
  });
});

describe("exportedNames adversarial export lists", () => {
  test("handles multiline aliases and optional semicolons exactly", () => {
    const built = "export {\n  a  as flow,\n  b as  defineConfig\n}\n";
    expect([...exportedNames(built)].toSorted()).toEqual(["defineConfig", "flow"]);
    expect([...exportedNames("export { a as flow }; // trailing")]).toEqual([""]);
  });
});

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-flow-api-resolver-"));
  tempDirs.push(dir);
  return dir;
}

function packageHarness() {
  const root = tempDir();
  const packageDir = join(root, "node_modules", "spana-test");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), '{"name":"spana-test"}');
  const sourceDir = join(root, "project", "src");
  mkdirSync(sourceDir, { recursive: true });
  const importer = join(sourceDir, "flow.ts");
  const configEntry = join(packageDir, "config-api.js");
  const flowEntry = join(packageDir, "flow-api.js");
  const entries = [
    { path: configEntry, names: new Set(["flow"]) },
    { path: flowEntry, names: new Set(["flow", "defineConfig"]) },
  ];
  return {
    root,
    packageDir: realpathSync(packageDir),
    importer,
    configEntry,
    flowEntry,
    entries,
  };
}

describe("createFlowApiEntryResolver", () => {
  test("selects the smallest entry whose exports cover the real installed package import", () => {
    const harness = packageHarness();
    writeFileSync(harness.importer, 'import { flow, defineConfig } from "spana-test";');
    const resolveEntry = createFlowApiEntryResolver(harness.entries, harness.packageDir);

    expect(resolveEntry(harness.importer)).toBe(harness.flowEntry);
    writeFileSync(harness.importer, 'import { flow } from "spana-test";');
    expect(resolveEntry(harness.importer)).toBe(harness.configEntry);
    writeFileSync(harness.importer, 'import { missing } from "spana-test";');
    expect(resolveEntry(harness.importer)).toBeUndefined();
  });

  test("rejects foreign packages and unreadable importers", () => {
    const harness = packageHarness();
    writeFileSync(harness.importer, 'import { flow } from "spana-test";');
    const resolveEntry = createFlowApiEntryResolver(harness.entries, harness.packageDir);
    const foreignDir = join(tempDir(), "foreign");
    mkdirSync(foreignDir, { recursive: true });
    const foreign = join(foreignDir, "flow.ts");
    writeFileSync(foreign, 'import { flow } from "spana-test";');

    expect(resolveEntry(foreign)).toBeUndefined();
    expect(resolveEntry(join(harness.root, "project", "src", "missing.ts"))).toBeUndefined();
  });
});

describe("createFlowApiResolveHook", () => {
  const contextFor = (parentURL: string | undefined) => ({
    conditions: [] as string[],
    importAttributes: {},
    parentURL,
  });

  test("rewrites only resolvable spana-test imports from file parents", () => {
    const dir = tempDir();
    const importer = join(dir, "flow.ts");
    const replacement = join(dir, "flow-api.js");
    const entryFor = (candidate: string) => (candidate === importer ? replacement : undefined);
    const hook = createFlowApiResolveHook(entryFor);
    const resolved = { url: "file:///package/index.js", format: "module" };
    const nextResolve = () => resolved;

    const rewritten = hook("spana-test", contextFor(pathToFileURL(importer).href), nextResolve);
    expect(rewritten.url).toBe(pathToFileURL(replacement).href);
    expect(rewritten.format).toBe("module");

    expect(hook("other-package", contextFor(pathToFileURL(importer).href), nextResolve)).toBe(
      resolved,
    );
    expect(hook("spana-test", contextFor("https://example.test/flow.js"), nextResolve)).toBe(
      resolved,
    );
    expect(hook("spana-test", contextFor(undefined), nextResolve)).toBe(resolved);
    expect(
      hook("spana-test", contextFor(pathToFileURL(join(dir, "other.ts")).href), nextResolve),
    ).toBe(resolved);
  });
});

describe("import parser whitespace boundaries", () => {
  test.each([
    'import  { flow } from "spana-test";',
    'import type  { Unknown } from "spana-test";',
    'import { flow }from"spana-test";',
    'import { flow } from"spana-test";',
    'import { flow  as f, defineConfig as  c } from "spana-test";',
  ])("accepts valid whitespace variation %#", (source) => {
    expect(importsOnly(source, names)).toBe(true);
  });

  test("does not treat a runtime export ending in type as type-only", () => {
    expect(importsOnly('import { xtype as x } from "spana-test";', names)).toBe(false);
    expect(importsOnly('import { type  as Type } from "spana-test";', names)).toBe(false);
    expect(importsOnly('import { type  as Type } from "spana-test";', new Set(["type"]))).toBe(
      true,
    );
  });

  test("requires at least one real import and every import to be covered", () => {
    expect(importsOnly("const x = 1;", names)).toBe(false);
    expect(
      importsOnly(
        'import { flow } from "spana-test";\nimport { missing } from "spana-test";',
        names,
      ),
    ).toBe(false);
  });

  test("plain dynamic imports may use either quote style and trailing whitespace", () => {
    expect(
      importsOnly(
        "import { flow } from \"spana-test\";\nconst os = await import('node:os' );",
        names,
      ),
    ).toBe(true);
  });
});

describe("flow API entry file composition", () => {
  test("resolves the three documented sibling entry filenames", () => {
    const dir = tempDir();
    const base = pathToFileURL(join(dir, "dist", "index.js")).href;
    expect(flowApiEntryPaths(base)).toEqual([
      join(dir, "dist", "config-api.js"),
      join(dir, "dist", "flow-core.js"),
      join(dir, "dist", "flow-api.js"),
    ]);
  });

  test("reads present entry sources and keeps missing sources undefined", () => {
    const dir = tempDir();
    const present = join(dir, "config-api.js");
    writeFileSync(present, "export {};\n");
    expect(readFlowApiEntrySources([present, join(dir, "missing.js")])).toEqual([
      { path: present, source: "export {};\n" },
      { path: join(dir, "missing.js"), source: undefined },
    ]);
  });

  test("composes installed package lookup, export parsing, and smallest-entry selection", () => {
    const harness = packageHarness();
    const dist = join(harness.packageDir, "dist");
    mkdirSync(dist, { recursive: true });
    const configEntry = join(dist, "config-api.js");
    const flowEntry = join(dist, "flow-api.js");
    writeFileSync(harness.importer, 'import { flow, defineConfig } from "spana-test";');
    const resolver = createInstalledFlowApiEntryResolver([
      { path: configEntry, source: "export { x as flow };" },
      { path: flowEntry, source: "export { x as flow, defineConfig };" },
    ]);

    expect(resolver?.packageDir).toBe(harness.packageDir);
    expect(resolver?.entryFor(harness.importer)).toBe(flowEntry);
    expect(createInstalledFlowApiEntryResolver([{ path: configEntry }])).toBeUndefined();
  });

  test("a package-shaped directory without package.json is not an installed package", () => {
    const root = tempDir();
    const packageDir = join(root, "node_modules", "spana-test");
    const sourceDir = join(root, "project");
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(packageDir, { recursive: true });
    const importer = join(sourceDir, "flow.ts");
    writeFileSync(importer, 'import { flow } from "spana-test";');
    const resolveEntry = createFlowApiEntryResolver(
      [{ path: join(packageDir, "flow-api.js"), names: new Set(["flow"]) }],
      realpathSync(packageDir),
    );

    expect(resolveEntry(importer)).toBeUndefined();
  });
});

describe("createFlowApiEntryResolver", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "spana-flow-resolver-"));
    roots.push(root);
    const packageDir = join(root, "node_modules", "spana-test");
    const cliDir = join(packageDir, "cli");
    const projectDir = join(root, "project");
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), '{"name":"spana-test","type":"module"}');
    const entries = [
      ["config-api.js", "function defineConfig() {}\nexport{defineConfig};\n"],
      [
        "flow-core.js",
        "function flow() {}\nfunction defineConfig() {}\nexport{flow,defineConfig};\n",
      ],
      [
        "flow-api.js",
        "function flow() {}\nfunction defineConfig() {}\nfunction fullOnly() {}\nexport{flow,defineConfig,fullOnly};\n",
      ],
    ] as const;
    const paths = new Map<string, string>();
    for (const [file, source] of entries) {
      const path = join(cliDir, file);
      writeFileSync(path, source);
      paths.set(file, path);
    }
    const entryFor = createFlowApiEntryResolver(
      entries.map(([file]) => {
        const path = join(cliDir, file);
        return { path, source: readFileSync(path, "utf-8") };
      }),
    );
    const importer = (name: string, source: string) => {
      const path = join(projectDir, name);
      writeFileSync(path, source);
      return path;
    };
    return { root, entryFor, paths, importer };
  }

  test("chooses the smallest entry that covers exactly the file's imports", () => {
    const { entryFor, paths, importer } = fixture();
    expect(entryFor(importer("config.ts", 'import{defineConfig}from"spana-test";'))).toBe(
      paths.get("config-api.js"),
    );
    expect(entryFor(importer("flow.ts", 'import{flow}from"spana-test";'))).toBe(
      paths.get("flow-core.js"),
    );
    expect(entryFor(importer("full.ts", 'import{flow,fullOnly}from"spana-test";'))).toBe(
      paths.get("flow-api.js"),
    );
  });

  test("keeps namespace, unknown, missing, and foreign-copy imports on full resolution", () => {
    const { root, entryFor, importer } = fixture();
    expect(
      entryFor(importer("namespace.ts", 'import * as spana from "spana-test";')),
    ).toBeUndefined();
    expect(
      entryFor(importer("unknown.ts", 'import{notExported}from"spana-test";')),
    ).toBeUndefined();
    expect(entryFor(join(root, "project", "missing.ts"))).toBeUndefined();

    const foreignPackage = join(root, "foreign", "node_modules", "spana-test");
    mkdirSync(foreignPackage, { recursive: true });
    writeFileSync(join(foreignPackage, "package.json"), '{"name":"spana-test","type":"module"}');
    const foreignProject = join(root, "foreign", "project");
    mkdirSync(foreignProject, { recursive: true });
    const foreignImporter = join(foreignProject, "flow.ts");
    writeFileSync(foreignImporter, 'import{flow}from"spana-test";');
    expect(entryFor(foreignImporter)).toBeUndefined();
  });

  test("maps only file-parent spana-test resolutions while preserving resolution metadata", () => {
    const { entryFor, paths, importer } = fixture();
    const flowImporter = importer("node-hook.ts", 'import{flow}from"spana-test";');
    const resolved = { url: "file:///installed/spana-test/dist/index.js", format: "module" };
    const remapped = resolveNodeFlowApiSpecifier(
      "spana-test",
      pathToFileURL(flowImporter).href,
      resolved,
      entryFor,
    );
    expect(remapped).toEqual({
      url: pathToFileURL(paths.get("flow-core.js") ?? "").href,
      format: "module",
    });
    expect(
      resolveNodeFlowApiSpecifier(
        "other-package",
        pathToFileURL(flowImporter).href,
        resolved,
        entryFor,
      ),
    ).toBe(resolved);
    expect(resolveNodeFlowApiSpecifier("spana-test", undefined, resolved, entryFor)).toBe(resolved);
    expect(
      resolveNodeFlowApiSpecifier("spana-test", "https://example.test/flow.js", resolved, entryFor),
    ).toBe(resolved);
  });

  test("source entries are required before filesystem resolution is enabled", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-flow-resolver-source-"));
    roots.push(root);
    const missing = join(root, "node_modules", "spana-test", "cli", "config-api.js");
    const entryFor = createFlowApiEntryResolver([{ path: missing, source: undefined }]);
    expect(entryFor(join(root, "project", "config.ts"))).toBeUndefined();
    expect(createFlowApiEntryResolver([])(join(root, "project", "config.ts"))).toBeUndefined();
  });
});
