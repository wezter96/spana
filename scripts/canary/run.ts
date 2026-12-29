#!/usr/bin/env bun
/**
 * Client canary: pack the release candidate, install it into clean worktrees of real client
 * repos, run a fixed subset of their suites, and write a signed result the release path checks.
 *
 *   bun run canary                      # all clients, writes release/canary/v<version>.json(.sig)
 *   bun run canary --only=bolagy,wez    # a subset (the result is not releasable)
 *   bun run canary --allow-dirty        # uncommitted sources (the result is not releasable)
 *   bun run canary --setup-only         # worktrees + candidate install only, no suites
 *
 * See RELEASING.md.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, relative } from "node:path";
import { clients, type CanaryClient, type CanaryContext, type CanaryStep } from "./clients.ts";
import {
  type CanaryResult,
  type ClientResult,
  defaultSigningKey,
  dirtyPaths,
  git,
  isRecord,
  packageVersion,
  parseCanaryResult,
  repoRoot,
  resultFile,
  resultsDir,
  signatureNamespace,
  sourceDigest,
} from "./lib.ts";

const BENCH_LOCK = "/tmp/spana-bench.lock";
const cacheRoot = join(homedir(), ".cache/spana-canary");

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const only = option("only")?.split(",").filter(Boolean);
const allowDirty = flag("allow-dirty");
const skipBuild = flag("no-build");
const freshInstall = flag("fresh-install");
const useLock = !flag("no-lock");
/** Worktree, install and candidate swap only: checks the plumbing without running suites. */
const setupOnly = flag("setup-only");
const signingKey = option("key") ?? process.env["SPANA_CANARY_KEY"] ?? defaultSigningKey;

const log = (msg: string) => console.log(`[canary] ${msg}`);

interface PackedCandidate {
  readonly packed: string;
  readonly sha512: string;
  readonly extracted: string;
}

interface RunHandle {
  readonly runId: string;
  readonly runDir: string;
  readonly extracted: string;
}

interface ClientStepOutcome {
  readonly status: "pass" | "fail";
  readonly extra: Partial<ClientResult>;
}

function selectClients(): CanaryClient[] | undefined {
  if (!only) return clients;
  const selected = clients.filter((c) => only.includes(c.name));
  if (selected.length !== only.length) {
    const known = clients.map((c) => c.name).join(", ");
    console.error(`[canary] unknown client in --only (known: ${known})`);
    return undefined;
  }
  return selected;
}

function readPackedFilename(packStdout: string): string {
  const packJson: unknown = JSON.parse(packStdout);
  const firstPack: unknown = Array.isArray(packJson) ? packJson[0] : undefined;
  const packed =
    isRecord(firstPack) && typeof firstPack["filename"] === "string"
      ? firstPack["filename"]
      : undefined;
  if (!packed) throw new Error(`npm pack output missing filename: ${packStdout}`);
  return packed;
}

function markBinsExecutable(extracted: string) {
  // A package manager marks the `bin` targets executable on install (the tarball has them 0644);
  // our copy has to do the same, or `node_modules/.bin/spana` fails with exit 126.
  const rawManifest: unknown = JSON.parse(readFileSync(join(extracted, "package.json"), "utf8"));
  const rawBin = isRecord(rawManifest) ? rawManifest["bin"] : undefined;
  const bins =
    typeof rawBin === "string"
      ? [rawBin]
      : isRecord(rawBin)
        ? Object.values(rawBin).filter((v): v is string => typeof v === "string")
        : [];
  for (const bin of bins) chmodSync(join(extracted, bin), 0o755);
}

async function packCandidate(
  runId: string,
  runDir: string,
  gitSha: string,
  digest: string,
): Promise<PackedCandidate> {
  const pkgDir = join(repoRoot, "packages/spana");
  if (!skipBuild) {
    await Promise.all([
      mustRun(
        "build studio",
        "bun run build",
        join(repoRoot, "apps/studio"),
        join(runDir, "build-studio.log"),
      ),
      mustRun("build spana-test", "bun run build", pkgDir, join(runDir, "build-spana.log")),
    ]);
  }
  const packOut = spawnSync("npm", ["pack", "--json", "--pack-destination", runDir], {
    cwd: pkgDir,
    encoding: "utf8",
  });
  if (packOut.status !== 0) throw new Error(`npm pack failed: ${packOut.stderr}`);
  const packed = readPackedFilename(packOut.stdout);
  const tarball = join(runDir, packed);
  const sha512 = createHash("sha512").update(readFileSync(tarball)).digest("base64");
  const extracted = join(runDir, "candidate");
  mkdirSync(extracted, { recursive: true });
  const untar = spawnSync("tar", ["-xzf", tarball, "-C", extracted, "--strip-components=1"], {
    encoding: "utf8",
  });
  if (untar.status !== 0) throw new Error(`tar failed: ${untar.stderr}`);
  markBinsExecutable(extracted);
  // Lets each client prove at run time that it resolved this build.
  writeFileSync(join(extracted, "canary.json"), JSON.stringify({ runId, gitSha, digest }));
  log(`packed ${packed} (sha512-${sha512.slice(0, 16)}…)`);
  return { packed, sha512, extracted };
}

function printSummary(result: CanaryResult, runDir: string) {
  console.log("");
  for (const r of result.clients) {
    const mark = r.status === "pass" ? "PASS" : "FAIL";
    console.log(
      `  ${mark}  ${r.name.padEnd(22)} ${(r.durationMs / 1000).toFixed(0).padStart(4)}s  ${r.summary}`,
    );
  }
  console.log(
    `  ${result.status.toUpperCase()} in ${(result.durationMs / 1000).toFixed(0)}s — ${join(runDir, "result.json")}`,
  );
}

function signAndWriteReleaseResult(target: string, json: string): boolean {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, json);
  rmSync(`${target}.sig`, { force: true });
  const sign = spawnSync(
    "ssh-keygen",
    ["-Y", "sign", "-q", "-f", signingKey, "-n", signatureNamespace, target],
    { encoding: "utf8" },
  );
  if (sign.status !== 0) {
    console.error(`[canary] signing failed (${signingKey}): ${sign.stderr}`);
    return false;
  }
  log(
    `signed ${relative(repoRoot, target)} — commit it with the release (\`bun run release:tag\` does)`,
  );
  return true;
}

function revokePriorPassIfMatching(target: string, version: string, digest: string) {
  const prior = parseCanaryResult(JSON.parse(readFileSync(target, "utf8")));
  if (prior?.sourceDigest === digest) {
    rmSync(target, { force: true });
    rmSync(`${target}.sig`, { force: true });
    log(`removed the earlier pass for these sources (${resultsDir}/v${version}.json)`);
  }
}

function finalizeReleaseArtifact(result: CanaryResult, json: string): number {
  // A stale dist (--no-build) or a subset never vouches for a release.
  const releasable = result.status === "pass" && result.cleanTree && !only && !skipBuild;
  const target = resultFile(result.version);
  if (releasable) {
    return signAndWriteReleaseResult(target, json) ? 0 : 1;
  }
  if (result.status !== "pass" && existsSync(target)) {
    // A pass for these exact sources no longer stands once a run of them failed.
    revokePriorPassIfMatching(target, result.version, result.sourceDigest);
  } else {
    log("not releasable (subset, --no-build or dirty tree): no result written into the repo");
  }
  return result.status === "pass" ? 0 : 1;
}

async function main(): Promise<number> {
  const startedAt = new Date();
  const runId = `${startedAt.toISOString().replaceAll(/[-:]/g, "").replace(/\..*/, "").replace("T", "_").toLowerCase()}_${randomBytes(2).toString("hex")}`;
  const runDir = join(cacheRoot, "runs", runId);
  mkdirSync(runDir, { recursive: true });

  const dirty = dirtyPaths();
  if (dirty.length > 0 && !allowDirty) {
    console.error(
      `[canary] the tree has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}).\n` +
        "Commit first (a result is bound to committed sources) or pass --allow-dirty for a non-releasable run.",
    );
    return 2;
  }
  const selected = selectClients();
  if (!selected) return 2;

  const version = packageVersion();
  const gitSha = git(["rev-parse", "HEAD"]);
  const digest = sourceDigest();
  log(
    `spana-test ${version} @ ${gitSha.slice(0, 10)} (digest ${digest.slice(0, 12)})${dirty.length ? " DIRTY" : ""}`,
  );
  log(`run dir ${runDir}`);

  // 1. Pack the candidate exactly as `npm publish` would.
  const { packed, sha512, extracted } = await packCandidate(runId, runDir, gitSha, digest);

  // 2. Run clients concurrently: setup (checkout, install, db migrate/seed, builds) overlaps across
  // clients while browser steps still serialize on the shared bench lock (`flock`).
  const results: ClientResult[] = await Promise.all(
    selected.map((client) => runClient(client, { runId, runDir, extracted })),
  );

  // 3. The result: always kept under the run dir; signed into the repo when releasable.
  const finishedAt = new Date();
  const status = results.length > 0 && results.every((r) => r.status === "pass") ? "pass" : "fail";
  const result: CanaryResult = {
    schema: 1,
    package: "spana-test",
    version,
    gitSha,
    sourceDigest: digest,
    cleanTree: dirty.length === 0,
    tarball: { file: packed, sha512: `sha512-${sha512}` },
    host: hostname(),
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status,
    clients: results,
  };
  const json = `${JSON.stringify(result, null, 2)}\n`;
  writeFileSync(join(runDir, "result.json"), json);
  printSummary(result, runDir);
  return finalizeReleaseArtifact(result, json);
}

function checkoutClientWorktree(client: CanaryClient, worktree: string): string {
  if (client.ref.startsWith("origin/")) git(["fetch", "--quiet", "origin"], client.repo);
  const sha = git(["rev-parse", `${client.ref}^{commit}`], client.repo);
  if (existsSync(join(worktree, ".git"))) {
    git(["checkout", "--quiet", "--detach", "--force", sha], worktree);
    // Untracked files go; ignored ones (node_modules, build caches) stay for speed.
    git(["clean", "-fdq"], worktree);
  } else {
    mkdirSync(dirname(worktree), { recursive: true });
    git(["worktree", "add", "--quiet", "--detach", worktree, sha], client.repo);
  }
  return sha;
}

async function runClientSteps(
  client: CanaryClient,
  ctx: CanaryContext,
  worktree: string,
  logPath: string,
): Promise<ClientStepOutcome> {
  if (setupOnly) {
    return { status: "fail", extra: { summary: "setup only (no suite run)" } };
  }
  const steps = await client.steps(ctx);
  for (const step of steps) {
    const res = await runStep(step, worktree, logPath);
    if (res.code !== 0) {
      const detail = res.timedOut ? `timed out after ${step.timeoutSec}s` : `exit ${res.code}`;
      return {
        status: "fail",
        extra: {
          exitCode: res.code,
          timedOut: res.timedOut,
          summary: `${step.name}: ${detail}; ${client.summarize(readFileSync(logPath, "utf8"))}`,
        },
      };
    }
  }
  return { status: "pass", extra: { exitCode: 0 } };
}

async function runClient(client: CanaryClient, run: RunHandle): Promise<ClientResult> {
  const started = Date.now();
  const logPath = join(run.runDir, `${client.name}.log`);
  const worktree = join(cacheRoot, "worktrees", client.name);
  const ctx: CanaryContext = { worktree, runId: run.runId, freePort };
  let sha = "";
  const finish = (status: "pass" | "fail", extra: Partial<ClientResult> = {}): ClientResult => {
    const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    const summary = extra.summary ?? client.summarize(text);
    const res: ClientResult = {
      name: client.name,
      repo: client.repo,
      ref: client.ref,
      sha,
      status,
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - started,
      covers: client.covers,
      ...extra,
      summary,
    };
    log(`${client.name}: ${status.toUpperCase()} ${summary} (${logPath})`);
    return res;
  };
  log(`${client.name}: ${client.repo} ${client.ref}`);
  try {
    sha = checkoutClientWorktree(client, worktree);
    await ensureInstalled(client, worktree, logPath);
    for (const consumer of client.consumers) {
      installCandidate(worktree, consumer, run.extracted);
      assertResolvesCandidate(worktree, consumer, run.runId);
    }
    const outcome = await runClientSteps(client, ctx, worktree, logPath);
    return finish(outcome.status, outcome.extra);
  } catch (e) {
    const stack = isRecord(e) && typeof e["stack"] === "string" ? e["stack"] : String(e);
    const message = isRecord(e) && typeof e["message"] === "string" ? e["message"] : String(e);
    appendLog(logPath, `\n[canary] ${stack}\n`);
    return finish("fail", { summary: `setup failed: ${message}` });
  } finally {
    await client.cleanup?.(ctx).catch(() => {});
  }
}

function computeInstallFingerprint(worktree: string, consumers: readonly string[]): string {
  const hash = createHash("sha256");
  const manifestPaths = new Set<string>([
    "bun.lock",
    "bun.lockb",
    "package.json",
    ...consumers.map((c) => (c === "." ? "package.json" : join(c, "package.json"))),
  ]);
  for (const rel of [...manifestPaths].toSorted()) {
    const abs = join(worktree, rel);
    hash.update(rel);
    hash.update("\0");
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function hasInstalledConsumers(worktree: string, consumers: readonly string[]): boolean {
  return consumers.every((c) => existsSync(join(worktree, c, "node_modules/spana-test")));
}

async function ensureInstalled(client: CanaryClient, worktree: string, logPath: string) {
  const stampFile = join(worktree, "node_modules/.spana-canary-install.sha256");
  const wanted = computeInstallFingerprint(worktree, client.consumers);
  if (
    !freshInstall &&
    existsSync(stampFile) &&
    readFileSync(stampFile, "utf8").trim() === wanted &&
    hasInstalledConsumers(worktree, client.consumers)
  ) {
    appendLog(logPath, `\n[canary] ── bun install: cached (${wanted.slice(0, 12)})\n`);
    log(`  ${client.name}: bun install cached`);
    return;
  }
  await mustRun("bun install", "bun install --frozen-lockfile", worktree, logPath);
  if (existsSync(join(worktree, "node_modules"))) {
    writeFileSync(stampFile, `${wanted}\n`);
  }
}

function linkScopedEntry(storeDir: string, ownDir: string) {
  mkdirSync(ownDir, { recursive: true });
  for (const sub of readdirSync(storeDir)) {
    symlinkSync(realpathSync(join(storeDir, sub)), join(ownDir, sub));
  }
}

function linkStoreSiblings(storeModules: string, ownModules: string) {
  for (const entry of readdirSync(storeModules)) {
    if (entry === "spana-test" || entry === ".bin") continue;
    const from = join(storeModules, entry);
    if (entry.startsWith("@")) {
      linkScopedEntry(from, join(ownModules, entry));
    } else {
      symlinkSync(realpathSync(from), join(ownModules, entry));
    }
  }
}

function installSymlinkedCandidate(
  link: string,
  worktree: string,
  consumer: string,
  extracted: string,
) {
  const storeModules = dirname(realpathSync(link));
  const slug = consumer === "." ? "root" : consumer.replaceAll(/[^a-z0-9]+/gi, "-");
  const ownStore = join(worktree, "node_modules/.spana-canary", slug);
  const ownModules = join(ownStore, "node_modules");
  if (storeModules === ownModules) {
    // Re-running on a cached install: keep peer-dependency symlinks intact and only swap spana-test.
    rmSync(join(ownModules, "spana-test"), { recursive: true, force: true });
    cpSync(extracted, join(ownModules, "spana-test"), { recursive: true });
    return;
  }
  rmSync(ownStore, { recursive: true, force: true });
  mkdirSync(ownModules, { recursive: true });
  linkStoreSiblings(storeModules, ownModules);
  cpSync(extracted, join(ownModules, "spana-test"), { recursive: true });
  unlinkSync(link);
  symlinkSync(join(ownModules, "spana-test"), link);
}

/**
 * Points `<consumer>/node_modules/spana-test` at a private copy of the candidate. With bun's
 * isolated linker the old link targets a store entry (possibly bun's global cache), which must not
 * be written to: the copy goes into a store-like dir of its own whose siblings are the old entry's
 * siblings (its peer dependencies), so imports resolve exactly as they did.
 */
function installCandidate(worktree: string, consumer: string, extracted: string) {
  const link = join(worktree, consumer, "node_modules/spana-test");
  if (!existsSync(link)) {
    throw new Error(`${consumer} has no node_modules/spana-test after install`);
  }
  if (lstatSync(link).isSymbolicLink()) {
    installSymlinkedCandidate(link, worktree, consumer, extracted);
    return;
  }
  // Hoisted layout: files may be hardlinks into bun's cache, so remove rather than overwrite.
  rmSync(link, { recursive: true, force: true });
  cpSync(extracted, link, { recursive: true });
}

function assertResolvesCandidate(worktree: string, consumer: string, runId: string) {
  const cwd = join(worktree, consumer);
  const res = spawnSync(
    "bun",
    [
      "-e",
      "const p=require.resolve('spana-test/package.json');console.log(require('fs').readFileSync(require('path').join(require('path').dirname(p),'canary.json'),'utf8'))",
    ],
    { cwd, encoding: "utf8" },
  );
  const rawMarker: unknown = res.status === 0 ? JSON.parse(res.stdout) : {};
  const markerRunId =
    isRecord(rawMarker) && typeof rawMarker["runId"] === "string" ? rawMarker["runId"] : undefined;
  if (markerRunId !== runId) {
    throw new Error(
      `${consumer} does not resolve the candidate spana-test: ${res.stderr || res.stdout}`,
    );
  }
  const bin = join(cwd, "node_modules/.bin/spana");
  if (
    existsSync(bin) &&
    !realpathSync(bin).startsWith(realpathSync(join(cwd, "node_modules/spana-test")))
  ) {
    throw new Error(`${consumer}/node_modules/.bin/spana does not point at the candidate`);
  }
}

function appendLog(path: string, text: string) {
  writeFileSync(path, text, { flag: "a" });
}

async function mustRun(name: string, cmd: string, cwd: string, logPath: string) {
  const res = await runStep({ name, cmd, timeoutSec: 900 }, cwd, logPath);
  if (res.code !== 0) throw new Error(`${name} failed (exit ${res.code}), see ${logPath}`);
}

/**
 * Runs a step in its own process group (killed afterwards, so servers a suite leaves behind do
 * not outlive it), under GNU `timeout`, and for browser steps under the shared bench lock.
 */
function runStep(
  step: CanaryStep,
  worktree: string,
  logPath: string,
): Promise<{ code: number; timedOut: boolean }> {
  const cwd = step.cwd ? join(worktree, step.cwd) : worktree;
  const inner = ["timeout", "-k", "15", String(step.timeoutSec), "bash", "-c", step.cmd];
  const argv = step.browser && useLock ? ["flock", BENCH_LOCK, ...inner] : inner;
  appendLog(logPath, `\n[canary] ── ${step.name}: (cd ${cwd} && ${step.cmd})\n`);
  log(`  ${step.name}${step.browser && useLock ? " (waits for the bench lock)" : ""}`);
  const out = createWriteStream(logPath, { flags: "a" });
  const [cmd, ...cmdArgs] = argv;
  if (!cmd) throw new Error(`Empty command for canary step ${step.name}`);
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, {
      cwd,
      // Short TMPDIR: Chromium's socket paths break past ~100 bytes.
      env: { ...process.env, TMPDIR: "/tmp", FORCE_COLOR: "0", NO_COLOR: "1", ...step.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on("close", (code) => {
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        // group already gone
      }
      out.end();
      resolve({ code: code ?? 1, timedOut: code === 124 || code === 137 });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Expected TCP AddressInfo")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

try {
  process.exitCode = await main();
} catch (e) {
  const detail = isRecord(e) && typeof e["stack"] === "string" ? e["stack"] : String(e);
  console.error(`[canary] ${detail}`);
  process.exitCode = 1;
}
