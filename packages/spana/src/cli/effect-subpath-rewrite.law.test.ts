import { expect, test } from "bun:test";
import fc from "fast-check";
import { rewriteEffectBarrelImports } from "./effect-subpath-rewrite.js";

const namespaceNames = ["Effect", "Option", "Predicate", "Schema", "Layer"] as const;
const namespace = fc.constantFrom(...namespaceNames);

test("every subset of namespace imports rewrites exactly once in source order", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(namespace, { minLength: 1, maxLength: namespaceNames.length }),
      (names) => {
        const source = `import { ${names.join(", ")} } from "effect";`;
        const expected = names
          .map((name) => `import * as ${name} from "effect/${name}";`)
          .join("\n");
        expect(rewriteEffectBarrelImports(source, new Set(namespaceNames))).toBe(expected);
      },
    ),
  );
});

test("aliases and non-namespace value imports keep their exact local names", () => {
  const alias = fc.constantFrom("$fx", "_fx", "fx1", "EffectRuntime");
  fc.assert(
    fc.property(namespace, alias, (name, local) => {
      const source = `import { ${name} as ${local}, pipe } from "effect";`;
      expect(rewriteEffectBarrelImports(source, new Set(namespaceNames))).toBe(
        `import * as ${local} from "effect/${name}";\nimport { pipe } from "effect";`,
      );
    }),
  );
});

test("unrelated source text is a fixed point", () => {
  fc.assert(
    fc.property(fc.string(), (source) => {
      expect(rewriteEffectBarrelImports(source, new Set())).toBe(source);
    }),
  );
});
