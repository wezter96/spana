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
});
