// packages/spana/scripts/vendor-effect-types.ts
//
// effect is bundled into dist/*.js, but the emitted .d.ts files still `import ... from "effect"`,
// so a TypeScript consumer without effect installed fails to type-check. This copies the effect
// declarations the public types reach (Effect, Schema, Cause, ...) into dist/vendor/effect and
// points the imports there. The vendored copy is a separate type identity: declarations with
// their own `unique symbol`s (such as NodeInspectSymbol) are not assignable from a caller's own
// effect copy, so programs written with the caller's effect should use `spana-test/effect`,
// which keeps importing "effect". Safe to rerun without a fresh declaration emit.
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

// `spana-test/effect` is for programs written with the caller's own `effect` (a peer dependency
// there). Vendored copies declare their own `unique symbol`s, which a caller's Effect cannot
// satisfy, so the entry gets its own declaration closure under dist/effect/types/ that keeps
// importing "effect" (one Effect identity: the caller's), while the main entries stay standalone.
const callerEffectDir = join(distDir, "effect");
const callerTypesDir = join(callerEffectDir, "types");
const callerEntryStub = 'export * from "./types/effect/index.js";\n';
// Idempotent: a second run (without a fresh declaration emit) finds the stub already in place.
if (readFileSync(join(callerEffectDir, "index.d.ts"), "utf8") !== callerEntryStub) {
  const entryDts = readdirSync(callerEffectDir)
    .filter((name) => name.endsWith(".d.ts"))
    .map((name) => join(callerEffectDir, name));
  const pending = [...entryDts];
  const closure = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (closure.has(file)) continue;
    closure.add(file);
    const text = readFileSync(file, "utf8");
    for (const [, spec] of text.matchAll(/(?:from\s+|import\(\s*)["'](\.[^"']+)["']/g)) {
      const base = resolve(dirname(file), spec!).replace(/\.js$/, "");
      const target = existsSync(`${base}.d.ts`) ? `${base}.d.ts` : join(base, "index.d.ts");
      if (!existsSync(target))
        throw new Error(`${relative(distDir, file)}: cannot resolve ${spec}`);
      pending.push(target);
    }
  }
  rmSync(callerTypesDir, { recursive: true, force: true });
  for (const file of closure) {
    const out = join(callerTypesDir, relative(distDir, file));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, readFileSync(file, "utf8").replaceAll(/^\/\/# sourceMappingURL=.*$/gm, ""));
  }
  for (const file of entryDts) {
    rmSync(file);
    rmSync(`${file}.map`, { force: true });
  }
  writeFileSync(join(callerEffectDir, "index.d.ts"), callerEntryStub);
}
const ownDts = walk(distDir).filter(
  (f) => f.endsWith(".d.ts") && !f.startsWith(`${callerEffectDir}/`),
);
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
  // A rerun finds imports already pointing at the vendored copy: keep vendoring their modules.
  for (const [, module] of out.matchAll(/["'][^"']*\/vendor\/effect\/([A-Za-z]+)\.js["']/g)) {
    roots.add(module!);
  }
  if (/["']effect(\/[^"']*)?["']/.test(out)) {
    throw new Error(`${relative(distDir, file)}: unhandled reference to "effect"`);
  }
  if (out !== source) writeFileSync(file, out);
}

// Copy the transitive closure of the reached effect modules (relative imports only).
if (roots.size === 0) throw new Error("no effect declarations referenced: nothing to vendor");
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
