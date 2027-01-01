const EFFECT_BARREL_IMPORT_RE =
  /^import\s+(type\s+)?\{([^}]+)\}\s+from\s+["']effect["'][ \t]*(?:;[ \t]*)?(?=$|\/\/|\/\*)/gm;

/**
 * Rewrite Effect barrel namespace imports to direct subpath imports during bundling so
 * esbuild skips the full barrel index and can split Effect namespaces per entry/chunk.
 */
export function rewriteEffectBarrelImports(
  source: string,
  namespaces: ReadonlySet<string>,
): string {
  if (namespaces.size === 0 || (!source.includes('"effect"') && !source.includes("'effect'"))) {
    return source;
  }
  return source.replaceAll(
    EFFECT_BARREL_IMPORT_RE,
    (full, isTypeOnly: string | undefined, specList: string) => {
      if (isTypeOnly) return full;
      const typeSpecs: string[] = [];
      const remainingValueSpecs: string[] = [];
      const subpathImports: string[] = [];
      for (const raw of specList.split(",")) {
        const spec = raw.trim();
        if (!spec) continue;
        if (
          !spec.includes("/*") &&
          !spec.includes("//") &&
          /^type\s/.test(spec) &&
          !/^type\s+as(?:\s|$)/.test(spec)
        ) {
          typeSpecs.push(spec);
          continue;
        }
        const aliasMatch = /^([A-Za-z]+)(?:\s+as\s+([$A-Z_a-z][$\w]*))?$/.exec(spec);
        const orig = aliasMatch?.[1];
        const local = aliasMatch?.[2] ?? orig;
        if (orig && local && namespaces.has(orig)) {
          subpathImports.push(`import * as ${local} from "effect/${orig}";`);
        } else {
          remainingValueSpecs.push(spec);
        }
      }
      if (subpathImports.length === 0) return full;
      const lines = [...subpathImports];
      if (remainingValueSpecs.length > 0) {
        lines.push(
          `import { ${[...remainingValueSpecs, ...typeSpecs].join(", ")} } from "effect";`,
        );
      } else if (typeSpecs.length > 0) {
        const stripped = typeSpecs.map((s) => s.replace(/^type\s+/, ""));
        lines.push(`import type { ${stripped.join(", ")} } from "effect";`);
      }
      return lines.join("\n");
    },
  );
}
