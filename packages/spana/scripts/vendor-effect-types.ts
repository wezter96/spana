// packages/spana/scripts/vendor-effect-types.ts
//
// effect is bundled into dist/*.js, but the emitted .d.ts files still `import ... from "effect"`,
// so a TypeScript consumer without effect installed fails to type-check. This copies the effect
// declarations the public types reach (Effect, Schema, Cause, ...) into dist/vendor/effect and
// points the imports there. Effect's type ids are string literals ("~effect/Effect"), so the
// vendored types stay assignable to a consumer's own effect copy.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, relative, resolve } from "node:path";

const distDir = resolve(import.meta.dirname, "../dist");
const vendorDir = join(distDir, "vendor", "effect");
const effectDist = join(
  dirname(createRequire(import.meta.url).resolve("effect/package.json")),
  "dist",
);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (path === join(distDir, "vendor")) return [];
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const ownDts = walk(distDir).filter((f) => f.endsWith(".d.ts"));
const roots = new Set<string>();

const specFor = (file: string, module: string) => {
  const rel = relative(dirname(file), join(vendorDir, `${module}.js`)).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
};

for (const file of ownDts) {
  const source = readFileSync(file, "utf8");
  let out = source.replaceAll(
    /import\s+(type\s+)?\{([^}]*)\}\s+from\s+"effect";/g,
    (_m, allType: string | undefined, names: string) =>
      names
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean)
        .map((n) => {
          const typeOnly = Boolean(allType) || n.startsWith("type ");
          const name = n.replace(/^type\s+/, "");
          roots.add(name);
          return `import ${typeOnly ? "type " : ""}* as ${name} from "${specFor(file, name)}";`;
        })
        .join("\n"),
  );
  out = out.replaceAll(/import\("effect\/([A-Za-z]+)"\)/g, (_m, module: string) => {
    roots.add(module);
    return `import("${specFor(file, module)}")`;
  });
  if (/["']effect(\/[^"']*)?["']/.test(out)) {
    throw new Error(`${relative(distDir, file)}: unhandled reference to "effect"`);
  }
  if (out !== source) writeFileSync(file, out);
}

// Copy the transitive closure of the reached effect modules (relative imports only).
rmSync(vendorDir, { recursive: true, force: true });
const queue = [...roots].map((m) => `${m}.d.ts`);
const copied = new Set<string>();
while (queue.length > 0) {
  const rel = normalize(queue.pop()!);
  if (copied.has(rel)) continue;
  const src = join(effectDist, rel);
  if (!existsSync(src)) throw new Error(`effect declaration not found: ${rel}`);
  copied.add(rel);
  // JSDoc is most of the size; source maps point at files that are not shipped.
  const text = readFileSync(src, "utf8")
    .replaceAll(/\/\*\*[\s\S]*?\*\//g, "")
    .replaceAll(/^\/\/# sourceMappingURL=.*$/gm, "");
  for (const [, spec] of text.matchAll(/(?:from\s+|import\(\s*)["']([^"']+)["']/g)) {
    if (!spec!.startsWith(".")) {
      throw new Error(`effect/${rel} imports "${spec}", which is not vendored`);
    }
    const target = join(dirname(rel), spec!).replace(/\.(js|ts)$/, "");
    queue.push(`${target}.d.ts`);
  }
  mkdirSync(dirname(join(vendorDir, rel)), { recursive: true });
  writeFileSync(join(vendorDir, rel), text);
}
cpSync(join(effectDist, "..", "LICENSE"), join(vendorDir, "LICENSE"));
console.log(`✓ Vendored ${copied.size} effect declaration files into dist/vendor/effect/`);
