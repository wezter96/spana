import { describe, expect, test } from "bun:test";
import { rewriteEffectBarrelImports } from "./effect-subpath-rewrite.js";

const NAMESPACES = new Set(["Effect", "Option", "Predicate", "Schema", "Layer", "ManagedRuntime"]);

describe("rewriteEffectBarrelImports", () => {
  test("rewrites namespace value imports to effect/<Name> subpaths", () => {
    const input = 'import { Effect, Option, Predicate } from "effect";\n';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import * as Option from "effect/Option";',
        'import * as Predicate from "effect/Predicate";',
      ].join("\n") + "\n",
    );
  });

  test("preserves aliases, type-only imports, and non-namespace barrel helpers", () => {
    const input = [
      'import type { ManagedRuntime } from "effect";',
      'import { type Effect, Layer as L, pipe } from "effect";',
      'import { Schema, type Option } from "effect";',
    ].join("\n");
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import type { ManagedRuntime } from "effect";',
        'import * as L from "effect/Layer";',
        'import { pipe, type Effect } from "effect";',
        'import * as Schema from "effect/Schema";',
        'import type { Option } from "effect";',
      ].join("\n"),
    );
  });

  test("handles multiline barrel imports", () => {
    const input = 'import {\n  Effect,\n  Predicate,\n} from "effect";\n';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import * as Predicate from "effect/Predicate";',
      ].join("\n") + "\n",
    );
  });

  test("keeps import attributes and non-import effect strings unchanged", () => {
    const attributed = 'import { Effect } from "effect" with { type: "macro" };\n';
    expect(rewriteEffectBarrelImports(attributed, NAMESPACES)).toBe(attributed);
    const text = 'const moduleName = "effect";\nconsole.log(moduleName);\n';
    expect(rewriteEffectBarrelImports(text, NAMESPACES)).toBe(text);
    expect(rewriteEffectBarrelImports('import { Effect } from "effect";', new Set())).toBe(
      'import { Effect } from "effect";',
    );
  });

  test("supports horizontal whitespace, single quotes, comments, and dollar aliases", () => {
    const input = [
      "import   {   Effect as $fx   }   from   'effect';   // keep me",
      'import { pipe, type Schema, type Option as Opt } from "effect"',
    ].join("\n");
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as $fx from "effect/Effect";// keep me',
        'import { pipe, type Schema, type Option as Opt } from "effect"',
      ].join("\n"),
    );
  });

  test("does not treat the runtime export named type as a type modifier", () => {
    const input = 'import { type as typeValue, Effect } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import { type as typeValue } from "effect";',
      ].join("\n"),
    );
  });

  test("preserves type-only imports with irregular whitespace and no semicolon", () => {
    const input = 'import   type   {   Effect   }   from   "effect"';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(input);
  });

  test("keeps multiple inline type specifiers together after rewriting values", () => {
    const input = 'import { Effect, type Schema, type Option } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import type { Schema, Option } from "effect";',
      ].join("\n"),
    );
  });

  test("requires exact alias boundaries while allowing irregular alias whitespace", () => {
    expect(
      rewriteEffectBarrelImports('import { Effect   as   $fx } from "effect";', NAMESPACES),
    ).toBe('import * as $fx from "effect/Effect";');
    const malformed = 'import { Effect as fx extra } from "effect";';
    expect(rewriteEffectBarrelImports(malformed, NAMESPACES)).toBe(malformed);
  });

  test("does not treat irregular spacing before runtime type aliases as type modifiers", () => {
    const input = 'import { type  as   typeValue, Effect } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import { type  as   typeValue } from "effect";',
      ].join("\n"),
    );
  });

  test("rewrites value imports without semicolons", () => {
    expect(rewriteEffectBarrelImports('import { Effect } from "effect"', NAMESPACES)).toBe(
      'import * as Effect from "effect/Effect";',
    );
  });

  test("does not rewrite proper suffixes or identifiers merely containing type", () => {
    const input = 'import { xEffect, prototype as proto, Effect } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import { xEffect, prototype as proto } from "effect";',
      ].join("\n"),
    );
  });

  test("strips multi-space inline type modifiers exactly", () => {
    const input = 'import { Effect, type  Schema } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      ['import * as Effect from "effect/Effect";', 'import type { Schema } from "effect";'].join(
        "\n",
      ),
    );
  });

  test("keeps commented type aliases in the value barrel instead of corrupting them", () => {
    const input = 'import { type /* aliased */ as typeValue, Effect } from "effect";';
    expect(rewriteEffectBarrelImports(input, NAMESPACES)).toBe(
      [
        'import * as Effect from "effect/Effect";',
        'import { type /* aliased */ as typeValue } from "effect";',
      ].join("\n"),
    );
  });
});
