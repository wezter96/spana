/**
 * Shared pieces of the client canary: the source digest a result is bound to, where results
 * live, and how a result is verified. Used by `run.ts` (writes), `verify.ts` (CI + release) and
 * `../release-tag.ts`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dir, "../..");
/** Committed results: one `v<version>.json` + `.sig` per release. Excluded from the digest. */
export const resultsDir = "release/canary";
export const allowedSignersPath = join(repoRoot, "scripts/canary/allowed_signers");
export const signerIdentity = "spana-canary";
export const signatureNamespace = "spana-canary";
export const defaultSigningKey = join(
  process.env["HOME"] ?? "~",
  ".config/spana-canary/signing_key",
);

export interface ClientResult {
  name: string;
  repo: string;
  ref: string;
  sha: string;
  status: "pass" | "fail";
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  summary: string;
  covers: string[];
}

export interface CanaryResult {
  schema: 1;
  package: "spana-test";
  version: string;
  gitSha: string;
  /** sha256 over `git ls-tree -r HEAD` minus `release/canary/`: the exact sources that were packed. */
  sourceDigest: string;
  cleanTree: boolean;
  tarball: { file: string; sha512: string };
  host: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: "pass" | "fail";
  clients: ClientResult[];
}

type StatusValue = "pass" | "fail";

interface TarballInfo {
  file: string;
  sha512: string;
}

interface ClientIdentity {
  name: string;
  repo: string;
  ref: string;
  sha: string;
}

interface CanaryMetadata {
  version: string;
  gitSha: string;
  sourceDigest: string;
  cleanTree: boolean;
  host: string;
}

interface CanaryTiming {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: object, key: string): string | undefined {
  if (!isRecord(obj)) return undefined;
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function readNumber(obj: object, key: string): number | undefined {
  if (!isRecord(obj)) return undefined;
  const val = obj[key];
  return typeof val === "number" ? val : undefined;
}

function readBoolean(obj: object, key: string): boolean | undefined {
  if (!isRecord(obj)) return undefined;
  const val = obj[key];
  return typeof val === "boolean" ? val : undefined;
}

function readStatus(obj: object): StatusValue | undefined {
  if (!isRecord(obj)) return undefined;
  const val = obj["status"];
  return val === "pass" || val === "fail" ? val : undefined;
}

function parseTarball(obj: object): TarballInfo | undefined {
  if (!isRecord(obj)) return undefined;
  const raw = obj["tarball"];
  if (!isRecord(raw)) return undefined;
  const file = readString(raw, "file");
  const sha512 = readString(raw, "sha512");
  if (file === undefined || sha512 === undefined) return undefined;
  return { file, sha512 };
}

function parseClientIdentity(obj: object): ClientIdentity | undefined {
  const name = readString(obj, "name");
  const repo = readString(obj, "repo");
  const ref = readString(obj, "ref");
  const sha = readString(obj, "sha");
  if (name !== undefined && repo !== undefined && ref !== undefined && sha !== undefined) {
    return { name, repo, ref, sha };
  }
  return undefined;
}

function parseClientResult(obj: object): ClientResult | undefined {
  if (!isRecord(obj)) return undefined;
  const identity = parseClientIdentity(obj);
  const status = readStatus(obj);
  const exitCode = obj["exitCode"];
  const timedOut = readBoolean(obj, "timedOut");
  const durationMs = readNumber(obj, "durationMs");
  const summary = readString(obj, "summary");
  const covers = obj["covers"];
  const validExitCode = exitCode === null || typeof exitCode === "number";
  if (
    !identity ||
    !status ||
    !validExitCode ||
    timedOut === undefined ||
    durationMs === undefined ||
    summary === undefined ||
    !Array.isArray(covers)
  ) {
    return undefined;
  }
  return {
    ...identity,
    status,
    exitCode,
    timedOut,
    durationMs,
    summary,
    covers: covers.filter((c): c is string => typeof c === "string"),
  };
}

function parseClientsList(obj: object): ClientResult[] | undefined {
  if (!isRecord(obj) || !Array.isArray(obj["clients"])) return undefined;
  const clients: ClientResult[] = [];
  for (const item of obj["clients"]) {
    if (!isRecord(item)) return undefined;
    const parsed = parseClientResult(item);
    if (!parsed) return undefined;
    clients.push(parsed);
  }
  return clients;
}

function parseCanaryMetadata(obj: object): CanaryMetadata | undefined {
  const version = readString(obj, "version");
  const gitSha = readString(obj, "gitSha");
  const sourceDigestValue = readString(obj, "sourceDigest");
  const cleanTree = readBoolean(obj, "cleanTree");
  const host = readString(obj, "host");
  if (
    version !== undefined &&
    gitSha !== undefined &&
    sourceDigestValue !== undefined &&
    cleanTree !== undefined &&
    host !== undefined
  ) {
    return { version, gitSha, sourceDigest: sourceDigestValue, cleanTree, host };
  }
  return undefined;
}

function parseCanaryTiming(obj: object): CanaryTiming | undefined {
  const startedAt = readString(obj, "startedAt");
  const finishedAt = readString(obj, "finishedAt");
  const durationMs = readNumber(obj, "durationMs");
  if (startedAt !== undefined && finishedAt !== undefined && durationMs !== undefined) {
    return { startedAt, finishedAt, durationMs };
  }
  return undefined;
}

export function parseCanaryResult(raw: unknown): CanaryResult | undefined {
  if (!isRecord(raw) || raw["schema"] !== 1 || raw["package"] !== "spana-test") {
    return undefined;
  }
  const meta = parseCanaryMetadata(raw);
  const timing = parseCanaryTiming(raw);
  const tarball = parseTarball(raw);
  const status = readStatus(raw);
  const clients = parseClientsList(raw);
  if (meta && timing && tarball && status && clients) {
    return {
      schema: 1,
      package: "spana-test",
      ...meta,
      ...timing,
      tarball,
      status,
      clients,
    };
  }
  return undefined;
}

export function git(args: string[], cwd = repoRoot): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

const isResultPath = (path: string) => path === resultsDir || path.startsWith(`${resultsDir}/`);

/**
 * Digest of every tracked file at `rev` except the canary results themselves, so committing a
 * result (or the tag commit that adds it) does not change what the result vouches for.
 */
export function sourceDigest(rev = "HEAD"): string {
  const listing = git(["ls-tree", "-r", "--full-tree", rev])
    .split("\n")
    .filter((line) => {
      const tab = line.indexOf("\t");
      return tab >= 0 && !isResultPath(line.slice(tab + 1));
    })
    .join("\n");
  return createHash("sha256").update(listing).digest("hex");
}

/** Tracked or untracked changes outside the results dir. */
export function dirtyPaths(): string[] {
  // Not git(): its trim() would eat the first line's leading status column. `all` lists the files
  // of a new untracked dir (a first `release/canary/` showed up as just "release/").
  const res = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`git status failed: ${res.stderr.trim()}`);
  return res.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3))
    .filter((path) => !isResultPath(path));
}

export function packageVersion(rev?: string): string {
  const raw = rev
    ? git(["show", `${rev}:packages/spana/package.json`])
    : readFileSync(join(repoRoot, "packages/spana/package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || typeof parsed["version"] !== "string") {
    throw new Error("packages/spana/package.json is missing a string version");
  }
  return parsed["version"];
}

export function resultFile(version: string): string {
  return join(repoRoot, resultsDir, `v${version}.json`);
}

/** Names of the clients a passing result must include (from `clients.ts`). */
export async function requiredClientNames(): Promise<string[]> {
  const { clients } = await import("./clients.ts");
  return clients.filter((c) => c.required !== false).map((c) => c.name);
}

export interface VerifyOutcome {
  ok: boolean;
  problems: string[];
  result?: CanaryResult;
}

function verifyResultSignature(file: string, sig: string, version: string, problems: string[]) {
  if (!existsSync(sig)) {
    problems.push(`missing signature ${resultsDir}/v${version}.json.sig`);
    return;
  }
  const res = spawnSync(
    "ssh-keygen",
    [
      "-Y",
      "verify",
      "-f",
      allowedSignersPath,
      "-I",
      signerIdentity,
      "-n",
      signatureNamespace,
      "-s",
      sig,
    ],
    { input: readFileSync(file), encoding: "utf8" },
  );
  if (res.status !== 0) {
    problems.push(
      `signature does not verify against scripts/canary/allowed_signers: ${(res.stderr || res.stdout).trim()}`,
    );
  }
}

function readVerifiedResult(file: string, problems: string[]): CanaryResult | undefined {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    problems.push(`result is not JSON: ${String(e)}`);
    return undefined;
  }
  const result = parseCanaryResult(parsedJson);
  if (!result) {
    problems.push("result JSON does not match CanaryResult schema");
  }
  return result;
}

function validateResultIntegrity(
  result: CanaryResult,
  version: string,
  rev: string,
  problems: string[],
) {
  if (result.version !== version) {
    problems.push(`result is for v${result.version}, package is v${version}`);
  }
  if (result.status !== "pass") {
    const failed = result.clients.filter((c) => c.status !== "pass").map((c) => c.name);
    problems.push(`canary did not pass (failed: ${failed.join(", ") || "?"})`);
  }
  if (!result.cleanTree) problems.push("canary ran on a dirty tree");
  const digest = sourceDigest(rev);
  if (result.sourceDigest !== digest) {
    problems.push(
      `canary ran on other sources (result ${result.sourceDigest.slice(0, 12)} from ${result.gitSha.slice(0, 10)}, ${rev} is ${digest.slice(0, 12)}) — re-run \`bun run canary\``,
    );
  }
}

async function validateRequiredClients(result: CanaryResult, problems: string[]) {
  const required = await requiredClientNames();
  for (const name of required) {
    const c = result.clients.find((x) => x.name === name);
    if (!c) problems.push(`client ${name} missing from the result`);
    else if (c.status !== "pass") problems.push(`client ${name} failed`);
  }
}

/**
 * The release gate: a signed, passing result for this version whose source digest matches `rev`,
 * produced from a clean tree, covering every required client.
 */
export async function verifyCanary(
  opts: { rev?: string; version?: string } = {},
): Promise<VerifyOutcome> {
  const rev = opts.rev ?? "HEAD";
  const version = opts.version ?? packageVersion(rev);
  const file = resultFile(version);
  if (!existsSync(file)) {
    return {
      ok: false,
      problems: [
        `no canary result for v${version} (${resultsDir}/v${version}.json) — run \`bun run canary\``,
      ],
    };
  }

  const problems: string[] = [];
  verifyResultSignature(file, `${file}.sig`, version, problems);
  const result = readVerifiedResult(file, problems);
  if (!result) return { ok: false, problems };

  validateResultIntegrity(result, version, rev, problems);
  await validateRequiredClients(result, problems);
  return { ok: problems.length === 0, problems, result };
}
