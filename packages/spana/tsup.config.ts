import { defineConfig } from "tsup";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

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
    "gherkin/steps": "src/gherkin/steps.ts",
    "agent/index": "src/agent/index.ts",
    "effect/index": "src/effect/index.ts",
    "component/index": "src/component/index.ts",
    cli: "src/cli/bin.ts",
    "visual-worker": "src/core/visual-worker.ts",
  },
  format: ["esm"],
  dts: false,
  sourcemap: Boolean(process.env.SPANA_SOURCEMAP),
  clean: true,
  splitting: true,
  shims: true,
  external: shared,
  noExternal: ["effect"],
  define: { __SPANA_GIT_SHA__: JSON.stringify(gitSha ?? null) },
  banner: {
    js: 'import { createRequire as __spanaCreateRequire } from "node:module"; const require = __spanaCreateRequire(import.meta.url);',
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
