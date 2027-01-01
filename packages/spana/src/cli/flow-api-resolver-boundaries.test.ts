import { describe, expect, test } from "bun:test";
import { rewriteEffectBarrelImports } from "./effect-subpath-rewrite.js";
import { exportedNames, importsOnly } from "./flow-api-resolver.js";

const EFFECT_NS = new Set(["Effect", "Schema", "Layer"]);

describe("rewriteEffectBarrelImports transformation boundaries", () => {
  test("a single namespace import becomes a direct subpath import", () => {
    expect(rewriteEffectBarrelImports('import { Effect } from "effect";', EFFECT_NS)).toBe(
      'import * as Effect from "effect/Effect";',
    );
  });

  test("aliases survive the rewrite", () => {
    expect(rewriteEffectBarrelImports('import { Effect as Eff } from "effect";', EFFECT_NS)).toBe(
      'import * as Eff from "effect/Effect";',
    );
  });

  test("non-namespace names stay behind in the barrel import", () => {
    expect(rewriteEffectBarrelImports('import { Effect, pipe } from "effect";', EFFECT_NS)).toBe(
      'import * as Effect from "effect/Effect";\nimport { pipe } from "effect";',
    );
  });

  test("type-only imports are never rewritten", () => {
    const src = 'import type { Effect } from "effect";';
    expect(rewriteEffectBarrelImports(src, EFFECT_NS)).toBe(src);
  });

  test("inline type specs merge into the remaining barrel import", () => {
    expect(
      rewriteEffectBarrelImports(
        'import { type Pipeable, Effect, pipe } from "effect";',
        EFFECT_NS,
      ),
    ).toBe(
      'import * as Effect from "effect/Effect";\nimport { pipe, type Pipeable } from "effect";',
    );
    const untouched = 'import { type Pipeable, pipe } from "effect";';
    expect(rewriteEffectBarrelImports(untouched, EFFECT_NS)).toBe(untouched);
  });

  test("inline type specs alone with namespaces become a type-only barrel import", () => {
    expect(
      rewriteEffectBarrelImports('import { Effect, type Pipeable } from "effect";', EFFECT_NS),
    ).toBe('import * as Effect from "effect/Effect";\nimport type { Pipeable } from "effect";');
  });

  test("several imports in one file are each rewritten independently", () => {
    const src = 'import { Effect } from "effect";\nimport { Schema } from "effect";';
    expect(rewriteEffectBarrelImports(src, EFFECT_NS)).toBe(
      'import * as Effect from "effect/Effect";\nimport * as Schema from "effect/Schema";',
    );
  });

  test("empty namespace sets and effect-free sources pass through untouched", () => {
    const src = 'import { Effect } from "effect";';
    expect(rewriteEffectBarrelImports(src, new Set())).toBe(src);
    expect(rewriteEffectBarrelImports("const x = 1;", EFFECT_NS)).toBe("const x = 1;");
  });

  test("imports of other packages are untouched", () => {
    const src = 'import { Effect } from "not-effect";';
    expect(rewriteEffectBarrelImports(src, EFFECT_NS)).toBe(src);
  });

  test("multiline import lists rewrite across newlines", () => {
    const src = 'import {\n  Effect,\n  pipe\n} from "effect";';
    expect(rewriteEffectBarrelImports(src, EFFECT_NS)).toBe(
      'import * as Effect from "effect/Effect";\nimport { pipe } from "effect";',
    );
  });

  test("trailing commas do not leak empty specs into output", () => {
    const out = rewriteEffectBarrelImports('import { Effect, pipe, } from "effect";', EFFECT_NS);
    expect(out).toBe('import * as Effect from "effect/Effect";\nimport { pipe } from "effect";');
  });
});

describe("importsOnly static analysis boundaries", () => {
  const names = new Set(["flow", "test"]);

  test("plain named imports inside the entry pass", () => {
    expect(importsOnly('import { flow } from "spana-test";', names)).toBe(true);
    expect(importsOnly('import { flow, test } from "spana-test";', names)).toBe(true);
  });

  test("names outside the entry fail closed", () => {
    expect(importsOnly('import { describe } from "spana-test";', names)).toBe(false);
  });

  test("type-only imports always pass regardless of names", () => {
    expect(importsOnly('import type { Whatever } from "spana-test";', names)).toBe(true);
    expect(importsOnly('import { type Whatever, flow } from "spana-test";', names)).toBe(true);
  });

  test("aliases resolve by their original name", () => {
    expect(importsOnly('import { flow as f2 } from "spana-test";', names)).toBe(true);
    expect(importsOnly('import { describe as d } from "spana-test";', names)).toBe(false);
  });

  test("namespace imports count as a mention without a named import", () => {
    expect(importsOnly('import * as spana from "spana-test";', names)).toBe(false);
  });

  test("dynamic imports of the package fail closed", () => {
    expect(
      importsOnly(
        'const x = await import("spana-test");\nimport { flow } from "spana-test";',
        names,
      ),
    ).toBe(false);
  });

  test("computed dynamic imports of anything fail closed", () => {
    expect(
      importsOnly("const x = await import(name);\nimport { flow } from 'spana-test';", names),
    ).toBe(false);
    expect(importsOnly("const x = require(mod);\nimport { flow } from 'spana-test';", names)).toBe(
      false,
    );
  });

  test("dynamic imports of plain strings are allowed when they are not the package", () => {
    expect(
      importsOnly(
        'const x = await import("./other.js");\nimport { flow } from "spana-test";',
        names,
      ),
    ).toBe(true);
  });

  test("comments immediately after the import keyword count as computed", () => {
    expect(importsOnly('import/*c*/("./x.js");\nimport { flow } from "spana-test";', names)).toBe(
      false,
    );
  });

  test("comments inside the braces fail closed", () => {
    expect(importsOnly('import { flow /* c */ } from "spana-test";', names)).toBe(false);
  });

  test("files with no spana-test import fail", () => {
    expect(importsOnly("const x = 1;", names)).toBe(false);
    expect(importsOnly('import { flow } from "other-package";', names)).toBe(false);
  });

  test("template-string mentions count as mentions", () => {
    expect(importsOnly('const s = `spana-test`;\nimport { flow } from "spana-test";', names)).toBe(
      false,
    );
  });

  test("multiple separate named imports each have to fit the entry", () => {
    const both = 'import { flow } from "spana-test";\nimport { test } from "spana-test";';
    expect(importsOnly(both, names)).toBe(true);
    const mixed = 'import { flow } from "spana-test";\nimport { describe } from "spana-test";';
    expect(importsOnly(mixed, names)).toBe(false);
  });
});

describe("exportedNames parsing boundaries", () => {
  test("a trailing export list yields each final alias", () => {
    expect(
      [...exportedNames("const x = 1;\nexport { flow, test };")].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    ).toEqual(["flow", "test"]);
  });

  test("aliases resolve to the exported name not the internal one", () => {
    expect([...exportedNames("export { internal as flow };")]).toEqual(["flow"]);
  });

  test("missing or empty export lists yield no names", () => {
    expect([...exportedNames("const x = 1;")]).toEqual([""]);
    expect([...exportedNames("export {};")]).toEqual([""]);
  });

  test("only the final export list of the source counts", () => {
    expect([...exportedNames("export { a };\nexport { b };")]).toEqual(["b"]);
  });
});
