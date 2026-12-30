import { defineConfig } from "tsup";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  SHARED_DOM_TRAVERSAL_HELPERS,
  SPANA_INJECTED_RUNTIME_SCRIPT,
} from "./src/channels/dom-channel.js";
import { rewriteEffectBarrelImports } from "./src/cli/effect-subpath-rewrite.js";

// Commit the package is built from, exposed as `buildInfo.gitSha` and in `spana --version`.
function resolveGitSha(): string | undefined {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}
const gitSha = resolveGitSha();

// Rewrite `import { Effect, Predicate, ... } from "effect"` to direct `effect/<Name>` subpath
// imports during bundling so esbuild never evaluates the full `effect/dist/index.js` barrel
// (240+ modules, ~2.1 MB) and can split Effect namespaces per entry/chunk.
function loadEffectNamespaces(): Set<string> {
  const namespaces = new Set<string>();
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = dirname(req.resolve("effect/package.json"));
    const indexSrc = readFileSync(join(pkgDir, "dist/index.js"), "utf-8");
    for (const match of indexSrc.matchAll(/^export \* as (\w+) from "\.\/\1\.js";$/gm)) {
      const name = match[1];
      if (name) namespaces.add(name);
    }
  } catch {
    // Fall back to barrel imports if effect layout changes.
  }
  return namespaces;
}

const effectNamespaces = loadEffectNamespaces();

const effectSubpathPlugin = {
  name: "spana-effect-subpaths",
  setup(build: {
    onLoad: (
      options: { filter: RegExp },
      callback: (args: { path: string }) => { contents: string; loader: "ts" | "tsx" } | undefined,
    ) => void;
  }) {
    build.onLoad({ filter: /\/src\/.*\.(?:[cm]?ts|tsx)$/ }, (args) => {
      const source = readFileSync(args.path, "utf-8");
      // It would keep all of Effect in the chunks every run loads (~600 KB, ~25 ms per start).
      if (source.includes('import("effect")')) {
        throw new Error(`${args.path}: import the namespaces you need from "effect" statically`);
      }
      const rewritten = rewriteEffectBarrelImports(source, effectNamespaces);
      if (rewritten === source) return undefined;
      return {
        contents: rewritten,
        loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
      };
    });
  },
};

// Every page load parses the in-page runtime, so ship it fully minified. The target keeps it
// readable by the old WebViews and Safari versions that get the same script. Also compact the
// shared DOM traversal helpers used by non-injected fallback scripts while preserving helper names.
const injectedRuntimePlugin = {
  name: "spana-injected-runtime",
  async setup(build: {
    initialOptions: { define?: Record<string, string> };
    esbuild: {
      transform: (
        code: string,
        options: {
          minify?: boolean;
          minifyWhitespace?: boolean;
          minifySyntax?: boolean;
          minifyIdentifiers?: boolean;
          target: string;
        },
      ) => Promise<{ code: string }>;
    };
  }) {
    const [{ code: runtimeMin }, { code: helpersMin }] = await Promise.all([
      build.esbuild.transform(SPANA_INJECTED_RUNTIME_SCRIPT, {
        minify: true,
        target: "es2019",
      }),
      build.esbuild.transform(SHARED_DOM_TRAVERSAL_HELPERS, {
        minifyWhitespace: true,
        minifySyntax: true,
        minifyIdentifiers: false,
        target: "es2019",
      }),
    ]);
    build.initialOptions.define = {
      ...build.initialOptions.define,
      __SPANA_RUNTIME_MIN__: JSON.stringify(runtimeMin.trim().replace(/;$/, "")),
      __SPANA_DOM_HELPERS_MIN__: JSON.stringify(helpersMin.trim()),
    };
  },
};

const shared = [
  "axe-core",
  "playwright-core",
  "@cucumber/gherkin",
  "@cucumber/messages",
  "@cucumber/cucumber-expressions",
];

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "flow-core": "src/flow-core.ts",
    "flow-api": "src/flow-api.ts",
    "config-api": "src/config-api.ts",
    "gherkin/steps": "src/gherkin/steps.ts",
    "agent/index": "src/agent/index.ts",
    "effect/index": "src/effect/index.ts",
    "component/index": "src/component/index.ts",
    "fuzz/index": "src/fuzz/index.ts",
    cli: "src/cli/bin.ts",
    "visual-worker": "src/core/visual-worker.ts",
  },
  format: ["esm"],
  target: "node20",
  dts: false,
  sourcemap: Boolean(process.env.SPANA_SOURCEMAP),
  clean: true,
  splitting: true,
  // Compact the bundle for faster startup, but keep names: they show up in stack traces and `error.name`.
  esbuildOptions(options) {
    options.minifyWhitespace = true;
    options.minifySyntax = true;
  },
  shims: false,
  external: shared,
  noExternal: [/^effect(\/|$)/],
  esbuildPlugins: [effectSubpathPlugin, injectedRuntimePlugin],
  define: { __SPANA_GIT_SHA__: JSON.stringify(gitSha ?? null) },
  banner: {
    // "@bun" tells Bun the file is plain JavaScript, so it is not transpiled again on every start.
    js: '// @bun\nimport { createRequire as __spanaCreateRequire } from "node:module"; let __spanaReq; const require = (id) => (__spanaReq ??= __spanaCreateRequire(import.meta.url))(id);',
  },
  async onSuccess() {
    // Add shebang to CLI entry
    const cliPath = "dist/cli.js";
    const content = readFileSync(cliPath, "utf-8");
    if (!content.startsWith("#!")) {
      writeFileSync(cliPath, `#!/usr/bin/env node\n${content}`);
    }
    const parsedPkg: unknown = JSON.parse(readFileSync("package.json", "utf-8"));
    const version =
      typeof parsedPkg === "object" &&
      parsedPkg !== null &&
      "version" in parsedPkg &&
      typeof parsedPkg.version === "string"
        ? parsedPkg.version
        : "";
    writeFileSync("dist/build-info.json", `${JSON.stringify({ version, gitSha }, null, 2)}\n`);
  },
});
