import { existsSync, readFileSync, realpathSync } from "node:fs";
import module from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE = "spana-test";
const IMPORT =
  /(?:^|[\s;}])(?:import|export)\s*(type\s*)?\{([^{}]*)\}\s*from\s*["']spana-test["']/g;
/**
 * An `import(…)` or `require(…)` of anything but one plain string: it may name the package. A
 * comment right after the keyword counts too, as it can hide the parenthesis.
 */
const COMPUTED = /\b(?:import|require)\s*(?:\/[*/]|\((?!\s*(?:"[^"]*"|'[^']*')\s*[,)]))/;
const MENTION = /["'`]spana-test["'`]/g;

/**
 * Whether every `spana-test` import in `source` names only things in `names`. Any other form
 * (namespace, dynamic, `require`, a comment inside the braces) counts as "no", and so does a file
 * that computes the name of an import.
 */
function coversImportSpecifier(item: string, names: ReadonlySet<string>): boolean {
  if (item === "") return true;
  // Slashes mean a comment inside the braces; treat the import as opaque rather than guessing.
  if (item.includes("/")) return false;
  // `type as x` is a runtime import of the export named `type`, not a type-only specifier.
  if (/^type\s/.test(item) && !/^type\s+as(?:\s|$)/.test(item)) return true;
  return names.has(item.split(/\s+as\s+/)[0] ?? "");
}

export function importsOnly(source: string, names: ReadonlySet<string>): boolean {
  if (COMPUTED.test(source)) return false;
  const imports = [...source.matchAll(IMPORT)];
  if (imports.length === 0 || imports.length !== [...source.matchAll(MENTION)].length) return false;
  return imports.every(
    ([, typeOnly, list = ""]) =>
      typeOnly !== undefined ||
      list
        .split(",")
        .map((item) => item.trim())
        .every((item) => coversImportSpecifier(item, names)),
  );
}

/** The `spana-test` package a file at `importer` gets, by Node's node_modules lookup. */
function installedPackageDir(importer: string): string | undefined {
  for (let dir = dirname(importer); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", PACKAGE);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dir === dirname(dir)) return undefined;
  }
}

function readSource(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
}

/** The names a built entry exports, from the `export{…}` list at its end. */
export function exportedNames(entrySource: string): ReadonlySet<string> {
  const list = /export\s*\{([^{}]*)\};?\s*$/.exec(entrySource)?.[1] ?? "";
  return new Set(
    list.split(",").map(
      (item) =>
        item
          .trim()
          .split(/\s+as\s+/)
          .at(-1) ?? "",
    ),
  );
}

export interface FlowApiEntry {
  readonly path: string;
  readonly names: ReadonlySet<string>;
}

export interface FlowApiEntrySource {
  readonly path: string;
  readonly source?: string | undefined;
}

export function flowApiEntryPaths(baseUrl: string | URL): string[] {
  return ["config-api.js", "flow-core.js", "flow-api.js"].map((file) =>
    fileURLToPath(new URL(`./${file}`, baseUrl)),
  );
}

export function readFlowApiEntrySources(paths: readonly string[]): FlowApiEntrySource[] {
  return paths.map((path) => ({ path, source: readSource(path) }));
}

function isFlowApiEntry(entry: FlowApiEntry | FlowApiEntrySource): entry is FlowApiEntry {
  return "names" in entry;
}

function namedEntryResolver(
  named: readonly FlowApiEntry[],
  packageDir: string,
): (importer: string) => string | undefined {
  return (importer) => {
    if (installedPackageDir(importer) !== packageDir) return undefined;
    const source = readSource(importer);
    if (source === undefined) return undefined;
    return named.find(({ names }) => importsOnly(source, names))?.path;
  };
}

/** Resolve an importer to the smallest built entry it can use, when it uses this installed copy. */
export function createFlowApiEntryResolver(
  entries: readonly FlowApiEntry[],
  packageDir: string,
): (importer: string) => string | undefined;
export function createFlowApiEntryResolver(
  entries: readonly FlowApiEntrySource[],
): (importer: string) => string | undefined;
export function createFlowApiEntryResolver(
  entries: readonly FlowApiEntry[] | readonly FlowApiEntrySource[],
  packageDir?: string,
): (importer: string) => string | undefined {
  if (packageDir !== undefined) {
    const named: FlowApiEntry[] = [];
    for (const entry of entries) {
      if (isFlowApiEntry(entry)) named.push(entry);
    }
    return namedEntryResolver(named, packageDir);
  }
  const sources: FlowApiEntrySource[] = [];
  for (const entry of entries) {
    if (!isFlowApiEntry(entry)) sources.push(entry);
  }
  const [first] = sources;
  if (!first?.source) return () => undefined; // running from source
  const named: FlowApiEntry[] = sources.map(({ path, source = "" }) => ({
    path,
    names: exportedNames(source),
  }));
  return namedEntryResolver(named, realpathSync(dirname(dirname(first.path))));
}

/** Build the entry resolver for the installed package containing these entry files. */
export function createInstalledFlowApiEntryResolver(
  entries: readonly FlowApiEntrySource[],
): { packageDir: string; entryFor: (importer: string) => string | undefined } | undefined {
  const [first] = entries;
  if (!first?.source) return undefined;
  const packageDir = realpathSync(dirname(dirname(first.path)));
  const named = entries.map(({ path, source = "" }) => ({ path, names: exportedNames(source) }));
  return { packageDir, entryFor: createFlowApiEntryResolver(named, packageDir) };
}

/** Apply one resolved entry through Node's module resolution hook while preserving its other fields. */
export function resolveNodeFlowApiSpecifier<Resolution extends { url: string }>(
  specifier: string,
  parentURL: string | undefined,
  resolved: Resolution,
  entryFor: (importer: string) => string | undefined,
): Resolution {
  if (specifier !== PACKAGE || !parentURL?.startsWith("file:")) return resolved;
  const path = entryFor(fileURLToPath(parentURL));
  return path ? { ...resolved, url: pathToFileURL(path).href } : resolved;
}

type ResolveHookSync = NonNullable<Parameters<typeof module.registerHooks>[0]["resolve"]>;

/** Node resolve hook implementing the same entry substitution as the Bun plugin. */
export function createFlowApiResolveHook(
  entryFor: (importer: string) => string | undefined,
): ResolveHookSync {
  return (specifier, context, nextResolve) =>
    resolveNodeFlowApiSpecifier(
      specifier,
      context.parentURL,
      nextResolve(specifier, context),
      entryFor,
    );
}

let installed = false;

/**
 * Give flow and config files the smallest entry that has all they import from `spana-test`, so
 * they do not load the device and desktop drivers behind the full index. The entries re-export the
 * same modules, so classes and shared state are identical. A file that gets another installed copy
 * of the package keeps that copy.
 */
export function installFlowApiResolver(): void {
  // Watch mode and the programmatic API run many times in one process.
  if (installed) return;
  installed = true;
  const entries = readFlowApiEntrySources(flowApiEntryPaths(import.meta.url));
  const installedResolver = createInstalledFlowApiEntryResolver(entries);
  if (!installedResolver) return; // running from source
  const { entryFor } = installedResolver;

  if (process.versions["bun"]) {
    Bun.plugin({
      name: "spana-flow-api",
      setup(build) {
        build.onResolve({ filter: /^spana-test$/ }, ({ importer }) => {
          const path = entryFor(importer);
          return path ? { path } : undefined;
        });
      },
    });
    return;
  }
  // Node 22.15+; older versions load the full index.
  module.registerHooks?.({ resolve: createFlowApiResolveHook(entryFor) });
}
