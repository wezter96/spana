import { describe, expect, test } from "bun:test";
import { exportedNames, importsOnly } from "./flow-api-resolver.js";

const names = new Set(["flow", "defineConfig"]);

describe("importsOnly", () => {
  test.each([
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
  expect([...exportedNames("const a = 1;")]).toEqual([""]);
});
