#!/usr/bin/env bun
/**
 * Tags and pushes a spana-test release — only with a passing client canary for these sources.
 *
 *   bun run release:tag            # verify, commit the canary result, tag v<version>, push
 *   bun run release:tag --dry-run  # verify only
 *
 * The tag push triggers release.yml, which verifies the same result again before publishing.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  dirtyPaths,
  git,
  packageVersion,
  repoRoot,
  resultFile,
  verifyCanary,
} from "./canary/lib.ts";

const dryRun = process.argv.includes("--dry-run");
const fail = (msg: string): never => {
  console.error(`release:tag: ${msg}`);
  process.exit(1);
};

const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== "main") fail(`releases are tagged from main (on ${branch})`);
const dirty = dirtyPaths();
if (dirty.length > 0) fail(`uncommitted changes: ${dirty.join(", ")}`);

const version = packageVersion();
const tag = `v${version}`;
const changelog = readFileSync(join(repoRoot, "packages/spana/CHANGELOG.md"), "utf8");
if (!changelog.includes(`\n## ${version}\n`)) fail(`CHANGELOG.md has no "## ${version}" section`);

git(["fetch", "--quiet", "--tags", "origin"]);
if (
  spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { cwd: repoRoot })
    .status === 0
) {
  fail(`tag ${tag} already exists`);
}
const behind = git(["rev-list", "--count", "HEAD..origin/main"]);
if (behind !== "0")
  fail(`main is ${behind} commit(s) behind origin/main — rebase and re-run the canary`);

const outcome = await verifyCanary({ rev: "HEAD" });
if (!outcome.ok || !outcome.result) {
  console.error(
    "release:tag: refusing to tag — the client canary has not passed for these sources:",
  );
  for (const p of outcome.problems) console.error(`  - ${p}`);
  console.error("Run `bun run canary` on this commit first (see RELEASING.md).");
  process.exit(1);
}
const r = outcome.result;
console.log(
  `canary OK: ${r.clients.map((c) => `${c.name} ${c.status}`).join(", ")} (${r.finishedAt})`,
);
if (dryRun) process.exit(0);

const file = relative(repoRoot, resultFile(version));
git(["add", file, `${file}.sig`]);
if (git(["diff", "--cached", "--name-only"]).length > 0) {
  git([
    "commit",
    "--quiet",
    "-m",
    `release: canary passed for spana-test ${version}\n\n${r.clients.map((c) => `- ${c.name} @ ${c.sha.slice(0, 10)}: ${c.summary}`).join("\n")}`,
  ]);
}
// The commit hooks must not have changed the signed bytes (0.27.0: oxfmt rewrapped an array and
// release.yml's gate refused the signature).
const committed = await verifyCanary({ rev: "HEAD" });
if (!committed.ok) {
  fail(`the committed canary result no longer verifies: ${committed.problems.join("; ")}`);
}
git(["tag", "-a", tag, "-m", `spana-test ${version}`]);
const push = spawnSync("git", ["push", "--atomic", "origin", "main", tag], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (push.status !== 0) {
  git(["tag", "-d", tag]);
  fail("push failed; the local tag was removed (the canary commit stays — rebase and retry)");
}
console.log(`pushed ${tag}; release.yml publishes it — watch with \`gh run watch\``);
