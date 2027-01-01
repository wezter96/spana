import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createFlowApiEntryResolver,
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
