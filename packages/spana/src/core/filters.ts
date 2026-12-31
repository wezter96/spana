import { Option, Predicate, Schema } from "effect";
import { whenObj, ifDefined, ifTruthy } from "./compact.js";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { FlowDefinition } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";

/** A file changed between `baseRef` and `HEAD` (or working tree). */
export interface ChangedFile {
  path: string;
  status: "A" | "M" | "D" | "R" | "C" | (string & {});
}

/** Git diff snapshot provided to test filters when `--changed-since <ref>` is active. */
export interface GitChanges {
  baseRef: string;
  mergeBase?: string;
  files: string[];
  entries: ChangedFile[];
  /** Unified diff text (truncated when exceeding `maxDiffBytes`). */
  diff: string;
  /** Full byte length of the raw diff before truncation. */
  diffBytes: number;
  /** True when the diff exceeded the configured safety cap. */
  truncated: boolean;
}

/** Descriptor for a candidate flow passed into a `TestFilter`. */
export interface FilterCandidate {
  id: string;
  name: string;
  file: string;
  tags: string[];
  platforms?: Platform[];
  source?: string;
}

/** Context supplied to every `TestFilter.filter()` invocation. */
export interface FilterContext {
  cwd: string;
  changes: GitChanges;
  configPath?: string;
  platforms: Platform[];
}

export interface FilterUsage {
  calls?: number;
  tokens?: number;
  costUsd?: number;
}

export interface FilterDecisionOutput {
  /** Map of candidate `id` -> human-readable skip reason. Any ID not present is kept. */
  exclude: Record<string, string>;
  /** Optional summary note displayed next to the filter output. */
  note?: string;
  /** Optional model/API usage metrics for summary logging. */
  usage?: FilterUsage;
}

/**
 * Pluggable CI test filter inspired by `e2e-inc/e2e`'s Filters API.
 * Compose deterministic path/tag rules or plug in a decision model / LLM.
 */
export interface TestFilter {
  name: string;
  filter(
    flows: FilterCandidate[],
    context: FilterContext,
  ): Promise<FilterDecisionOutput> | FilterDecisionOutput;
}

export interface AppliedFilterReport {
  filterName: string;
  total: number;
  kept: number;
  excluded: number;
  note?: string;
  usage?: FilterUsage;
  failedOpen?: boolean;
}

export interface ApplyFiltersResult<T> {
  kept: T[];
  excluded: Array<{ item: T; candidate: FilterCandidate; filterName: string; reason: string }>;
  reports: AppliedFilterReport[];
}

const DEFAULT_LOCKFILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

const DEFAULT_MAX_DIFF_BYTES = 60 * 1024; // 60 kB fail-open safety ceiling

function normalizePath(p: string): string {
  return (sep === "\\" ? p.replaceAll("\\", "/") : p).replace(/^\.\//, "");
}

function normalizeRulePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isConfigOrLockfile(filePath: string, configPath?: string): boolean {
  const norm = normalizePath(filePath);
  const name = basename(norm);
  if (DEFAULT_LOCKFILES.has(name)) return true;
  if (/^spana\.config(\.[^.]+)?\.(ts|mts|js|mjs|cjs)$/.test(name)) return true;
  if (configPath && normalizePath(configPath).endsWith(norm)) return true;
  return false;
}

function defaultExecGit(args: string[], workdir: string): string {
  return execFileSync("git", args, {
    cwd: workdir,
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const JsonFromString = Schema.fromJsonString(Schema.Json);

function isJsonArray(value: Schema.Json | undefined): value is readonly Schema.Json[] {
  return Array.isArray(value);
}

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asJsonString(value: Schema.Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asJsonNumber(value: Schema.Json | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

async function decodeJsonResponseObject(res: Response): Promise<Schema.JsonObject | undefined> {
  const text = await res.text();
  const decoded = Schema.decodeOption(JsonFromString)(text);
  return Option.isSome(decoded) && isJsonObject(decoded.value) ? decoded.value : undefined;
}

interface ParsedGitNameStatus {
  entries: ChangedFile[];
  files: string[];
}

function resolveGitMergeBase(
  execGit: (args: string[], workdir: string) => string,
  baseRef: string,
  cwd: string,
): string | undefined {
  let mergeBase: string | undefined;
  try {
    mergeBase = execGit(["merge-base", baseRef, "HEAD"], cwd).trim() || undefined;
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(
        `[spana] Failed to resolve git merge-base for ${baseRef}: ${String(err)}\n`,
      );
    }
  }
  return mergeBase;
}

function decodeGitPath(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const pushChar = (char: string) => {
    for (const byte of Buffer.from(char, "utf8")) bytes.push(byte);
  };
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    '"': '"',
  };
  for (let i = 1; i < value.length - 1; i++) {
    const char = value[i];
    if (char !== "\\") {
      const codePoint = value.codePointAt(i);
      if (codePoint !== undefined) {
        pushChar(String.fromCodePoint(codePoint));
        if (codePoint > 0xffff) i += 1;
      }
      continue;
    }
    const next = value[++i];
    if (next === undefined) {
      pushChar("\\");
      break;
    }
    if (next >= "0" && next <= "7") {
      let octal = next;
      while (octal.length < 3) {
        const digit = value[i + 1];
        if (digit === undefined || digit < "0" || digit > "7") break;
        octal += digit;
        i += 1;
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      continue;
    }
    pushChar(escapes[next] ?? next);
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseGitNameStatus(nameStatusRaw: string): ParsedGitNameStatus {
  const entries: ChangedFile[] = [];
  const files: string[] = [];

  for (const rawLine of nameStatusRaw.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const parts = line.split(/\t+/);
    const status = parts[0]?.[0] ?? "M";
    // A rename also removes the old path. Importers of that path still need verification.
    if (status === "R" && parts.length >= 3 && parts[1]) {
      const source = normalizePath(decodeGitPath(parts[1]));
      entries.push({ path: source, status: "D" });
      files.push(source);
    }
    const filePath = normalizePath(decodeGitPath(parts[parts.length - 1] ?? ""));
    if (!filePath) continue;
    entries.push({ path: filePath, status });
    files.push(filePath);
  }

  return { entries, files };
}

/**
 * Collect changed files and unified diff relative to `baseRef` using `git merge-base`.
 * Fails cleanly if git is unavailable or `baseRef` does not exist (shallow checkout).
 */
export function collectGitChanges(
  baseRef: string,
  cwd: string = process.cwd(),
  maxDiffBytes: number = DEFAULT_MAX_DIFF_BYTES,
  runGit?: (args: string[], workdir: string) => string,
): GitChanges {
  const execGit = runGit ?? defaultExecGit;
  const mergeBase = resolveGitMergeBase(execGit, baseRef, cwd);
  const diffRange = mergeBase ? `${mergeBase}...HEAD` : baseRef;
  const nameStatusRaw = execGit(["diff", "--name-status", diffRange], cwd);
  const { entries, files } = parseGitNameStatus(nameStatusRaw);

  const rawDiff = execGit(["diff", "--unified=3", diffRange], cwd);
  const diffBytes = Buffer.byteLength(rawDiff, "utf-8");
  const truncated = diffBytes > maxDiffBytes;
  const diff = truncated
    ? new StringDecoder("utf-8").write(
        Buffer.from(rawDiff, "utf-8").subarray(0, Math.max(0, maxDiffBytes)),
      )
    : rawDiff;

  return {
    baseRef,
    ...ifDefined(mergeBase, (value) => ({ mergeBase: value })),
    files,
    entries,
    diff,
    diffBytes,
    truncated,
  };
}

/** Build filter candidates from loaded Spana flows (including source file content when readable). */
export function buildFilterCandidates(
  loaded: Array<{ sourcePath: string; flow: FlowDefinition }>,
  cwd: string = process.cwd(),
): FilterCandidate[] {
  const sourceCache = new Map<string, string | undefined>();
  return loaded.map((entry, idx) => {
    const rel = normalizePath(relative(cwd, resolve(cwd, entry.sourcePath)));
    if (!sourceCache.has(entry.sourcePath)) {
      let src: string | undefined;
      try {
        src = readFileSync(entry.sourcePath, "utf-8");
      } catch {
        src = undefined;
      }
      sourceCache.set(entry.sourcePath, src);
    }
    return {
      id: `${rel}::${entry.flow.name}#${idx}`,
      name: entry.flow.name,
      file: rel,
      tags: entry.flow.config.tags ?? [],
      ...ifDefined(entry.flow.config.platforms, (defined) => ({ platforms: defined })),
      ...ifDefined(sourceCache.get(entry.sourcePath), (defined) => ({ source: defined })),
    };
  });
}

function checkGlobalFailOpen(
  changes: GitChanges,
  configPath: string | undefined,
  runAllOnPaths: string[],
): FilterDecisionOutput | null {
  if (changes.files.length === 0) {
    return { exclude: {}, note: "no git changes detected" };
  }

  if (changes.files.some((f) => isConfigOrLockfile(f, configPath))) {
    return { exclude: {}, note: "config or lockfile changed — running all flows" };
  }

  const matchedGlobalPath = changes.files.find((f) =>
    runAllOnPaths.some((prefix) => normalizePath(f).startsWith(prefix)),
  );
  if (matchedGlobalPath) {
    return {
      exclude: {},
      note: `global path changed (${matchedGlobalPath}) — running all flows`,
    };
  }

  return null;
}

// ── Built-in Decision-Model Filter ──────────────────────────────────────────

interface DecisionJudgeInput {
  candidate: FilterCandidate;
  changes: GitChanges;
}

interface DecisionJudgeResult {
  /** Probability [0..1] that the PR changes can affect this flow. */
  probability: number;
  reason?: string;
  usage?: FilterUsage;
}

export type DecisionModelJudge = (
  input: DecisionJudgeInput,
) => Promise<DecisionJudgeResult> | DecisionJudgeResult;

export interface DecisionBatchJudgeResult {
  /** Map of candidate `id` -> probability `[0, 1]` that the PR changes affect it. */
  probabilities: Record<string, number>;
  reasons?: Record<string, string>;
  usage?: FilterUsage;
}

export type DecisionBatchJudge = (input: {
  candidates: FilterCandidate[];
  changes: GitChanges;
}) => Promise<DecisionBatchJudgeResult> | DecisionBatchJudgeResult;

export interface DecisionFilterOptions {
  /** Optional custom name (default: "decision") */
  name?: string;
  /**
   * Per-flow model judge function returning an impact probability in `[0, 1]`.
   * Provide either `judge` or `batchJudge` (batched evaluates all flows in 1 LLM call).
   */
  judge?: DecisionModelJudge;
  /**
   * Batched model judge evaluating all candidate flows in a single model call
   * (dramatically faster for local Ollama/MLX models and cloud decision models).
   */
  batchJudge?: DecisionBatchJudge;
  /**
   * Skip a flow only when `probability < threshold`.
   * Default: `0.20` (fail-open safety bias — runs anything >= 20% likely affected).
   */
  threshold?: number;
  /** Max diff size in bytes before failing open and running everything. Default: 60 kB. */
  maxDiffBytes?: number;
  /** Max single flow file size in bytes before failing open for that flow. Default: 32 kB. */
  maxFileBytes?: number;
  /** Tags that are NEVER excluded (e.g. `["smoke"]`). */
  alwaysRunTags?: string[];
  /** Path prefixes that force the entire suite to run (e.g. `["infra/", "db/migrations/"]`). */
  runAllOnPaths?: string[];
}

function selectEligibleDecisionFlows(
  flows: FilterCandidate[],
  changedSet: Set<string>,
  alwaysRunTags: Set<string>,
  maxFileBytes: number,
): FilterCandidate[] {
  const eligible: FilterCandidate[] = [];
  for (const candidate of flows) {
    if (changedSet.has(normalizePath(candidate.file))) continue;
    if (candidate.tags.some((t) => alwaysRunTags.has(t))) continue;
    if (candidate.source && Buffer.byteLength(candidate.source, "utf-8") > maxFileBytes) {
      continue;
    }
    eligible.push(candidate);
  }
  return eligible;
}

function isBelowDecisionThreshold(prob: number | undefined, threshold: number): prob is number {
  return typeof prob === "number" && !Number.isNaN(prob) && prob >= 0 && prob < threshold;
}

function setOwnRecordValue(record: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function ownRecordValue(record: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function recordDecisionExclusion(
  exclude: Record<string, string>,
  candidateId: string,
  prob: number | undefined,
  threshold: number,
  reason?: string,
): void {
  if (!isBelowDecisionThreshold(prob, threshold)) return;
  const pct = Math.round(prob * 100);
  setOwnRecordValue(
    exclude,
    candidateId,
    reason ?? `rated ${pct}% likely affected (< ${Math.round(threshold * 100)}%)`,
  );
}

async function runBatchDecisionJudge(
  batchJudge: DecisionBatchJudge,
  eligible: FilterCandidate[],
  changes: GitChanges,
  threshold: number,
): Promise<FilterDecisionOutput> {
  const exclude: Record<string, string> = {};
  try {
    const batch = await batchJudge({ candidates: eligible, changes });
    const calls = batch.usage?.calls ?? 1;
    const tokens = batch.usage?.tokens ?? 0;
    const costUsd = batch.usage?.costUsd ?? 0;
    for (const candidate of eligible) {
      recordDecisionExclusion(
        exclude,
        candidate.id,
        batch.probabilities[candidate.id],
        threshold,
        batch.reasons?.[candidate.id],
      );
    }
    return {
      exclude,
      ...whenObj(calls > 0, { usage: { calls, tokens, costUsd } }),
    };
  } catch {
    // Fail open on batch judge error
    return { exclude: {}, note: "decision model error — failed open" };
  }
}

async function runPerFlowDecisionJudge(
  judge: DecisionModelJudge,
  eligible: FilterCandidate[],
  changes: GitChanges,
  threshold: number,
): Promise<FilterDecisionOutput> {
  const verdicts = await Promise.all(
    eligible.map(async (candidate) => {
      let result: { candidate: FilterCandidate; verdict: DecisionJudgeResult } | null = null;
      try {
        result = { candidate, verdict: await judge({ candidate, changes }) };
      } catch (err) {
        if (process.env["SPANA_DEBUG"]) {
          process.stderr.write(
            `[spana] Decision judge failed for ${candidate.id}: ${String(err)}\n`,
          );
        }
      }
      return result;
    }),
  );

  const exclude: Record<string, string> = {};
  let calls = 0;
  let tokens = 0;
  let costUsd = 0;

  for (const entry of verdicts) {
    if (!entry) continue;
    const { candidate, verdict } = entry;
    calls += verdict.usage?.calls ?? 1;
    tokens += verdict.usage?.tokens ?? 0;
    costUsd += verdict.usage?.costUsd ?? 0;
    recordDecisionExclusion(exclude, candidate.id, verdict.probability, threshold, verdict.reason);
  }

  return {
    exclude,
    ...whenObj(calls > 0, { usage: { calls, tokens, costUsd } }),
  };
}

/**
 * Create a fail-open decision-model filter for `--changed-since`:
 *
 * Safety invariants (never skip important tests):
 * 1. Changed flow files always run.
 * 2. Config or lockfile changes run the entire suite.
 * 3. Diffs over `maxDiffBytes` (default 60 kB) run the entire suite.
 * 4. Flows tagged in `alwaysRunTags` always run.
 * 5. Any judge error or invalid probability fails open (flow runs).
 * 6. A flow is excluded only when `probability < threshold` (default 0.20).
 */
export function decisionFilter(options: DecisionFilterOptions): TestFilter {
  const filterName = options.name ?? "decision";
  const threshold = options.threshold ?? 0.2;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const maxFileBytes = options.maxFileBytes ?? 32 * 1024;
  const alwaysRunTags = new Set(options.alwaysRunTags ?? []);
  const runAllOnPaths = (options.runAllOnPaths ?? []).map(normalizeRulePath);

  return {
    name: filterName,
    async filter(flows, context): Promise<FilterDecisionOutput> {
      const { changes, configPath } = context;

      const globalFailOpen = checkGlobalFailOpen(changes, configPath, runAllOnPaths);
      if (globalFailOpen) return globalFailOpen;

      if (changes.truncated || changes.diffBytes > maxDiffBytes) {
        return {
          exclude: {},
          note: `diff exceeds ${Math.round(maxDiffBytes / 1024)}kB cap — failing open`,
        };
      }

      const changedSet = new Set(changes.files.map(normalizePath));
      const eligible = selectEligibleDecisionFlows(flows, changedSet, alwaysRunTags, maxFileBytes);
      if (eligible.length === 0) {
        return { exclude: {} };
      }

      // Fast path: evaluate all eligible flows in ONE batched model call
      if (options.batchJudge) {
        return runBatchDecisionJudge(options.batchJudge, eligible, changes, threshold);
      }

      if (!options.judge) {
        return { exclude: {}, note: "no judge configured — failed open" };
      }

      return runPerFlowDecisionJudge(options.judge, eligible, changes, threshold);
    },
  };
}

export interface OllamaDecisionJudgeOptions {
  /** Ollama model tag, e.g. `"qwen2.5:1.5b"` or `"qwen2.5:0.5b"`. */
  model: string;
  /** Ollama HTTP endpoint (default: `"http://127.0.0.1:11434"`). */
  baseUrl?: string;
  /** Request timeout in ms (default: 15000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation for testing. */
  fetchFn?: typeof fetch;
}

function buildOllamaBatchPrompt(candidates: FilterCandidate[], changes: GitChanges): string {
  const flowList = candidates
    .map((c, i) => `${i}: file="${c.file}", name="${c.name}", tags=[${c.tags.join(",")}]`)
    .join("\n");

  return [
    "You are a conservative CI test-impact classifier. Err on the side of RUNNING tests (high recall).",
    "For each E2E flow below, output a probability from 0.0 to 1.0 that the git diff could affect it.",
    "Rules:",
    "- If a flow's file path, name, or tags share the same feature/module/domain as ANY changed file, rate it 0.9.",
    "- If unsure or possibly connected via shared UI/state/API, rate it 0.5.",
    "- Rate 0.05 ONLY if the flow is clearly in a completely unrelated module.",
    `Changed files: ${changes.files.join(", ")}`,
    `Diff:\n${changes.diff.slice(0, 3000)}`,
    `Flows:\n${flowList}`,
    'Output compact single-line JSON mapping each index string to a number, e.g. {"0":0.9,"1":0.05}',
  ].join("\n");
}

function parseOllamaBatchProbabilities(
  candidates: FilterCandidate[],
  parsed: Schema.JsonObject,
): DecisionBatchJudgeResult["probabilities"] {
  const probabilities: DecisionBatchJudgeResult["probabilities"] = {};
  for (const [i, cand] of candidates.entries()) {
    const val = parsed[String(i)] ?? parsed[cand.id] ?? parsed[cand.name];
    // Missing index -> fail open (1.0)
    probabilities[cand.id] =
      typeof val === "number" && !Number.isNaN(val) ? Math.max(0, Math.min(1, val)) : 1;
  }
  return probabilities;
}

function sumTokenFields(
  record: Schema.JsonObject | undefined,
  promptKey: string,
  completionKey: string,
): number {
  return (asJsonNumber(record?.[promptKey]) ?? 0) + (asJsonNumber(record?.[completionKey]) ?? 0);
}

/**
 * Built-in local batched decision judge for Ollama (Apple Silicon / local GPU).
 * Evaluates all candidate flows against a PR diff in ONE structured JSON call
 * with `temperature: 0` and zero cloud token cost ($0.0000).
 */
export function createOllamaDecisionJudge(options: OllamaDecisionJudgeOptions): DecisionBatchJudge {
  const baseUrl = (options.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchFn = options.fetchFn ?? fetch;

  return async ({ candidates, changes }): Promise<DecisionBatchJudgeResult> => {
    const prompt = buildOllamaBatchPrompt(candidates, changes);
    const res = await fetchFn(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        prompt,
        format: "json",
        stream: false,
        options: { temperature: 0, num_predict: 256 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`Ollama returned HTTP ${res.status}`);
    }

    const payload = await decodeJsonResponseObject(res);
    const rawJson = (asJsonString(payload?.["response"]) ?? "{}").trim();
    const decodedInner = Schema.decodeOption(JsonFromString)(rawJson);
    const parsed =
      Option.isSome(decodedInner) && isJsonObject(decodedInner.value) ? decodedInner.value : {};

    return {
      probabilities: parseOllamaBatchProbabilities(candidates, parsed),
      usage: {
        calls: 1,
        tokens: sumTokenFields(payload, "prompt_eval_count", "eval_count"),
        costUsd: 0,
      },
    };
  };
}

export interface LogprobDecisionJudgeOptions {
  /** Model identifier (e.g. `"hf.co/apus-ailab/APUS-OpenJev-v1-9B-GGUF:Q8_0"`, `"jevk5-4b-v0.3:q8_0"`, `"decider4b-v2:bf16"`, `"plumb-4b"`). */
  model: string;
  /** Protocol backend: `"openai"` (vLLM / SGLang / llama-server / OpenRouter / Typesafe AI) or `"ollama"`. */
  provider: "openai" | "ollama";
  /** Base URL (default: `http://127.0.0.1:8000/v1` for openai, `http://127.0.0.1:11434` for ollama). */
  baseUrl?: string;
  /** Optional Bearer API key for hosted OpenAI-compatible endpoints. */
  apiKey?: string;
  /** Request timeout per flow judgment in ms (default: 15000). */
  timeoutMs?: number;
  /** Injectable fetch for unit tests. */
  fetchFn?: typeof fetch;
}

/**
 * Compute calibrated binary YES probability from OpenAI-style `top_logprobs`
 * on a 1-token decision model response (`max_tokens: 1`, `logprobs: true`).
 * Returns `null` when neither YES nor NO tokens appeared in top_logprobs.
 */
export function probabilityFromTopLogprobs(
  topLogprobs: Array<{ token: string; logprob: number }>,
): number | null {
  const isYes = new Set(["yes", "y", "true", "1"]);
  const isNo = new Set(["no", "n", "false", "0"]);
  const weighted = topLogprobs.flatMap((entry) => {
    if (!Number.isFinite(entry.logprob)) return [];
    const norm = entry.token.trim().toLowerCase();
    return isYes.has(norm) || isNo.has(norm) ? [{ norm, logprob: entry.logprob }] : [];
  });
  const maxLogprob = weighted.reduce((max, entry) => Math.max(max, entry.logprob), -Infinity);
  if (!Number.isFinite(maxLogprob)) return null;

  let yesProb = 0;
  let noProb = 0;
  for (const entry of weighted) {
    const p = Math.exp(entry.logprob - maxLogprob);
    if (isYes.has(entry.norm)) {
      yesProb += p;
    } else {
      noProb += p;
    }
  }

  const total = yesProb + noProb;
  if (total <= 0) return null;
  return Math.max(0, Math.min(1, yesProb / total));
}

function buildLogprobPrompt(candidate: FilterCandidate, changes: GitChanges): string {
  // Shared prefix FIRST to maximize automatic KV-cache prefix hits across flows
  return [
    "You are a binary CI test-impact classifier. Answer strictly YES or NO.",
    `Changed files: ${changes.files.join(", ")}`,
    `Git diff:\n${changes.diff.slice(0, 3500)}`,
    `Question: Could this change affect or break the E2E flow below?`,
    `Flow file: ${candidate.file}`,
    `Flow name: ${candidate.name}`,
    `Flow tags: ${candidate.tags.join(", ") || "(none)"}`,
    "Answer (YES or NO):",
  ].join("\n");
}

interface TopLogprobEntry {
  token: string;
  logprob: number;
}

function extractTopLogprobEntries(rawTop: Schema.Json | undefined): TopLogprobEntry[] | undefined {
  if (!Array.isArray(rawTop)) return undefined;
  const out: TopLogprobEntry[] = [];
  for (const entry of rawTop) {
    if (
      isJsonObject(entry) &&
      typeof entry["token"] === "string" &&
      typeof entry["logprob"] === "number"
    ) {
      out.push({ token: entry["token"], logprob: entry["logprob"] });
    }
  }
  return out;
}

function fallbackProbabilityFromToken(rawResponse: string | undefined): number {
  const tok = (rawResponse ?? "").trim().toLowerCase();
  if (tok.startsWith("n") || tok === "0" || tok === "false") return 0.05;
  return 0.95; // fail open on ambiguous token
}

function resolveLogprobProbability(
  rawTop: Schema.Json | undefined,
  fallbackToken: string | undefined,
): number {
  const top = extractTopLogprobEntries(rawTop);
  const prob = top ? probabilityFromTopLogprobs(top) : null;
  return prob ?? fallbackProbabilityFromToken(fallbackToken);
}

interface LogprobRequestConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
}

async function judgeWithOllamaLogprobs(
  config: LogprobRequestConfig,
  prompt: string,
): Promise<DecisionJudgeResult> {
  const res = await config.fetchFn(`${config.baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      prompt,
      stream: false,
      logprobs: true,
      top_logprobs: 10,
      options: { temperature: 0, num_predict: 1 },
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!res.ok) throw new Error(`Ollama returned HTTP ${res.status}`);

  const data = await decodeJsonResponseObject(res);
  const rawLogprobs = data?.["logprobs"];
  const firstLogprob = isJsonArray(rawLogprobs) ? rawLogprobs[0] : undefined;
  const rawTop = isJsonObject(firstLogprob) ? firstLogprob["top_logprobs"] : undefined;

  return {
    probability: resolveLogprobProbability(rawTop, asJsonString(data?.["response"])),
    usage: {
      calls: 1,
      tokens: sumTokenFields(data, "prompt_eval_count", "eval_count"),
      costUsd: 0,
    },
  };
}

function extractOpenAiChoice(data: Schema.JsonObject | undefined): Schema.JsonObject | undefined {
  const rawChoices = data?.["choices"];
  const firstChoice = isJsonArray(rawChoices) ? rawChoices[0] : undefined;
  return isJsonObject(firstChoice) ? firstChoice : undefined;
}

function extractOpenAiTopLogprobs(
  choiceRec: Schema.JsonObject | undefined,
): Schema.Json | undefined {
  const logprobs = isJsonObject(choiceRec?.["logprobs"]) ? choiceRec["logprobs"] : undefined;
  const rawContent = logprobs?.["content"];
  const firstContent = isJsonArray(rawContent) ? rawContent[0] : undefined;
  return isJsonObject(firstContent) ? firstContent["top_logprobs"] : undefined;
}

async function judgeWithOpenAiLogprobs(
  config: LogprobRequestConfig,
  prompt: string,
): Promise<DecisionJudgeResult> {
  // OpenAI-compatible 1-token logprob endpoint (vLLM / SGLang / llama-server / Typesafe AI / OpenRouter)
  const res = await config.fetchFn(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...ifTruthy(config.apiKey, (v) => ({ Authorization: `Bearer ${v}` })),
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0,
      max_tokens: 1,
      logprobs: true,
      top_logprobs: 10,
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!res.ok) throw new Error(`Decision endpoint returned HTTP ${res.status}`);

  const data = await decodeJsonResponseObject(res);
  const choiceRec = extractOpenAiChoice(data);
  const message = isJsonObject(choiceRec?.["message"]) ? choiceRec["message"] : undefined;
  const usageRec = isJsonObject(data?.["usage"]) ? data["usage"] : undefined;

  return {
    probability: resolveLogprobProbability(
      extractOpenAiTopLogprobs(choiceRec),
      asJsonString(message?.["content"]),
    ),
    usage: {
      calls: 1,
      tokens: sumTokenFields(usageRec, "prompt_tokens", "completion_tokens"),
      costUsd: 0,
    },
  };
}

/**
 * Native 1-Token Logprob Decision Judge for System-1 decision models
 * (OpenJev, JevK5, Decider-4B, Plumb-4B, Winnow-12B, Typesafe AI Jev).
 *
 * Places the shared git diff prefix at the start of every prompt so vLLM,
 * SGLang, and llama.cpp automatically reuse the KV cache across all flows in a PR,
 * generating only **1 single token** (`YES` / `NO`) with exact calibrated probabilities.
 */
export function createLogprobDecisionJudge(
  options: LogprobDecisionJudgeOptions,
): DecisionModelJudge {
  const defaultBaseUrl =
    options.provider === "ollama" ? "http://127.0.0.1:11434" : "http://127.0.0.1:8000/v1";
  const config: LogprobRequestConfig = {
    baseUrl: (options.baseUrl ?? defaultBaseUrl).replace(/\/$/, ""),
    model: options.model,
    ...ifDefined(options.apiKey, (value) => ({ apiKey: value })),
    timeoutMs: options.timeoutMs ?? 15_000,
    fetchFn: options.fetchFn ?? fetch,
  };

  return async ({ candidate, changes }): Promise<DecisionJudgeResult> => {
    const prompt = buildLogprobPrompt(candidate, changes);
    if (options.provider === "ollama") {
      return judgeWithOllamaLogprobs(config, prompt);
    }
    return judgeWithOpenAiLogprobs(config, prompt);
  };
}

// ── Built-in Deterministic Path-Rule Filter ─────────────────────────────────

export interface PathRule {
  /** Flow tag or path prefix this rule owns. */
  matchFlow: { tag?: string; filePrefix?: string };
  /** Source path prefixes that can affect matching flows. */
  watchPaths: string[];
}

export interface PathRuleFilterOptions {
  name?: string;
  rules: PathRule[];
  alwaysRunTags?: string[];
  runAllOnPaths?: string[];
}

function matchesPathRule(candidate: FilterCandidate, rule: PathRule): boolean {
  const { tag, filePrefix } = rule.matchFlow;
  if (!tag && !filePrefix) return false;
  const tagOk = tag ? candidate.tags.includes(tag) : true;
  const fileOk = filePrefix
    ? normalizePath(candidate.file).startsWith(normalizeRulePath(filePrefix))
    : true;
  return tagOk && fileOk;
}

/**
 * 100% deterministic zero-LLM filter mapping repo path prefixes to flow tags/files.
 * Flows not matched by any rule fail open and run automatically.
 */
export function pathRuleFilter(options: PathRuleFilterOptions): TestFilter {
  const filterName = options.name ?? "path-rules";
  const alwaysRunTags = new Set(options.alwaysRunTags ?? []);
  const runAllOnPaths = (options.runAllOnPaths ?? []).map(normalizeRulePath);

  return {
    name: filterName,
    filter(flows, context): FilterDecisionOutput {
      const { changes, configPath } = context;

      const globalFailOpen = checkGlobalFailOpen(changes, configPath, runAllOnPaths);
      if (globalFailOpen) return globalFailOpen;

      const changedFiles = changes.files.map(normalizePath);
      const changedSet = new Set(changedFiles);
      const exclude: Record<string, string> = {};

      for (const candidate of flows) {
        if (changedSet.has(normalizePath(candidate.file))) continue;
        if (candidate.tags.some((t) => alwaysRunTags.has(t))) continue;

        const matchedRules = options.rules.filter((rule) => matchesPathRule(candidate, rule));

        // No rule owns this flow -> fail open (keep it)
        if (matchedRules.length === 0) continue;

        const watchedPrefixes = matchedRules.flatMap((r) => r.watchPaths.map(normalizeRulePath));
        const affected = changedFiles.some((cf) =>
          watchedPrefixes.some((prefix) => cf.startsWith(prefix)),
        );

        if (!affected) {
          setOwnRecordValue(
            exclude,
            candidate.id,
            `no changed files matched [${watchedPrefixes.join(", ")}]`,
          );
        }
      }

      return { exclude };
    },
  };
}

// ── Built-in Deterministic Import-Graph Impact Filter (Zero AI) ─────────────

export interface DeterministicImpactFilterOptions {
  name?: string;
  /** Additional path-to-flow rules combined with automatic static import-graph tracing. */
  pathMappings?: PathRule[];
  /** Flow tags that are NEVER skipped (e.g. `["smoke"]`). */
  alwaysRunTags?: string[];
  /** Path prefixes that force the entire suite to run (e.g. `["src/shared/", "db/"]`). */
  runAllOnPaths?: string[];
  /**
   * When true (default), if a changed file is NOT imported by any flow and does not
   * match any `pathMappings`, fail open and run all flows so unmapped app changes are
   * never silently missed. Set to `false` for strict import-graph-only selection.
   */
  failOpenOnUnmappedChange?: boolean;
  /** Max recursive import depth to trace from each flow file. Default: 12. */
  maxDepth?: number;
}

const IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.{1,2}(?:\/[^"']*)?)["']|require\(\s*["'](\.{1,2}(?:\/[^"']*)?)["']\s*\)|import\(\s*["'](\.{1,2}(?:\/[^"']*)?)["']\s*\)/g;

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.mjs",
];
const INDEX_RESOLUTIONS = RESOLVE_EXTENSIONS.filter((ext) => ext.startsWith("/index"));

function resolveLocalImport(fromFileAbs: string, specifier: string): string | null {
  const baseDir = dirname(fromFileAbs);
  const rawTarget = resolve(baseDir, specifier);
  const explicitDirectory = specifier === "." || specifier === ".." || specifier.endsWith("/");
  if (explicitDirectory) {
    try {
      if (statSync(rawTarget).isDirectory()) {
        for (const ext of INDEX_RESOLUTIONS) {
          const full = rawTarget + ext;
          if (existsSync(full) && statSync(full).isFile()) return full;
        }
        return null;
      }
    } catch {
      // Missing or unreadable targets fall through to file-extension resolution.
    }
  }
  // Handle TS ESM `.js` -> `.ts` / `.tsx` extension rewriting
  const withoutJs = rawTarget.replace(/\.m?js$/, "");
  const candidates =
    rawTarget !== withoutJs
      ? [withoutJs + ".ts", withoutJs + ".tsx", withoutJs + ".mts", rawTarget]
      : [rawTarget];

  for (const base of candidates) {
    for (const ext of RESOLVE_EXTENSIONS) {
      const full = ext ? base + ext : base;
      try {
        if (existsSync(full) && statSync(full).isFile()) {
          return full;
        }
      } catch {
        // ignore unreadable paths
      }
    }
  }
  return null;
}

function readCachedImportSpecifiers(abs: string, fileCache: Map<string, string[]>): string[] {
  const cached = fileCache.get(abs);
  if (cached) return cached;

  const specs: string[] = [];
  try {
    if (existsSync(abs) && statSync(abs).isFile()) {
      const content = readFileSync(abs, "utf-8");
      IMPORT_SPECIFIER_RE.lastIndex = 0;
      let match = IMPORT_SPECIFIER_RE.exec(content);
      while (match !== null) {
        const spec = match[1] ?? match[2] ?? match[3];
        if (spec) specs.push(spec);
        match = IMPORT_SPECIFIER_RE.exec(content);
      }
    }
  } catch {
    // ignore unreadable
  }
  fileCache.set(abs, specs);
  return specs;
}

export function collectTransitiveImports(
  entryAbs: string,
  cwd: string,
  maxDepth: number,
  fileCache: Map<string, string[]>,
): Set<string> {
  const visited = new Set<string>();
  const queue: Array<{ abs: string; depth: number }> = [{ abs: entryAbs, depth: 0 }];

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (!current) continue;
    const { abs, depth } = current;
    const normRel = normalizePath(relative(cwd, abs));
    if (visited.has(normRel)) continue;
    visited.add(normRel);
    if (depth >= maxDepth) continue;

    const specs = readCachedImportSpecifiers(abs, fileCache);
    for (const spec of specs) {
      const resolved = resolveLocalImport(abs, spec);
      if (resolved) {
        queue.push({ abs: resolved, depth: depth + 1 });
      }
    }
  }

  return visited;
}

interface FlowImportGraph {
  flowDeps: Map<string, Set<string>>;
  allKnownFiles: Set<string>;
}

function buildFlowImportGraph(
  flows: FilterCandidate[],
  cwd: string,
  maxDepth: number,
): FlowImportGraph {
  const fileCache = new Map<string, string[]>();
  const flowDeps = new Map<string, Set<string>>();
  const allKnownFiles = new Set<string>();

  for (const candidate of flows) {
    const entryAbs = resolve(cwd, candidate.file);
    const deps = collectTransitiveImports(entryAbs, cwd, maxDepth, fileCache);
    deps.add(normalizePath(candidate.file));
    flowDeps.set(candidate.id, deps);
    for (const d of deps) allKnownFiles.add(d);
  }

  return { flowDeps, allKnownFiles };
}

function isCandidateTouchedByPathMappings(
  candidate: FilterCandidate,
  pathMappings: PathRule[],
  changedFiles: string[],
): boolean {
  const matchedRules = pathMappings.filter((rule) => matchesPathRule(candidate, rule));
  return matchedRules.some((rule) =>
    changedFiles.some((cf) =>
      rule.watchPaths.some((prefix) => cf.startsWith(normalizeRulePath(prefix))),
    ),
  );
}

function isCandidateAffectedByImpact(
  candidate: FilterCandidate,
  changedFiles: string[],
  changedSet: Set<string>,
  alwaysRunTags: Set<string>,
  flowDeps: Map<string, Set<string>>,
  pathMappings: PathRule[],
): boolean {
  if (changedSet.has(normalizePath(candidate.file))) return true;
  if (candidate.tags.some((t) => alwaysRunTags.has(t))) return true;

  const deps = flowDeps.get(candidate.id);
  if (deps && changedFiles.some((cf) => deps.has(cf))) return true;

  return isCandidateTouchedByPathMappings(candidate, pathMappings, changedFiles);
}

/**
 * 100% deterministic, zero-AI test impact filter for `--changed-since`.
 *
 * Recursively traces static ESM/CJS imports (`import`, `export ... from`, `require`)
 * from every `.flow.ts` file and combines them with optional `pathMappings`.
 * Fails open on config/lockfile changes, `runAllOnPaths`, and (by default) any
 * changed file not covered by any import graph or path mapping.
 */
export function deterministicImpactFilter(
  options: DeterministicImpactFilterOptions = {},
): TestFilter {
  const filterName = options.name ?? "deterministic-impact";
  const alwaysRunTags = new Set(options.alwaysRunTags ?? []);
  const runAllOnPaths = (options.runAllOnPaths ?? []).map(normalizeRulePath);
  const pathMappings = options.pathMappings ?? [];
  const failOpenOnUnmapped = options.failOpenOnUnmappedChange ?? true;
  const maxDepth = options.maxDepth ?? 12;

  return {
    name: filterName,
    filter(flows, context): FilterDecisionOutput {
      const { changes, configPath, cwd } = context;

      const globalFailOpen = checkGlobalFailOpen(changes, configPath, runAllOnPaths);
      if (globalFailOpen) return globalFailOpen;

      const changedFiles = changes.files.map(normalizePath);
      const changedSet = new Set(changedFiles);
      const { flowDeps, allKnownFiles } = buildFlowImportGraph(flows, cwd, maxDepth);
      const allWatchedPrefixes = pathMappings.flatMap((r) => r.watchPaths.map(normalizeRulePath));

      if (failOpenOnUnmapped) {
        const unmapped = changedFiles.find(
          (cf) =>
            !allKnownFiles.has(cf) && !allWatchedPrefixes.some((prefix) => cf.startsWith(prefix)),
        );
        if (unmapped) {
          return {
            exclude: {},
            note: `unmapped file changed (${unmapped}) — failing open and running all flows`,
          };
        }
      }

      const exclude: Record<string, string> = {};
      for (const candidate of flows) {
        if (
          !isCandidateAffectedByImpact(
            candidate,
            changedFiles,
            changedSet,
            alwaysRunTags,
            flowDeps,
            pathMappings,
          )
        ) {
          setOwnRecordValue(
            exclude,
            candidate.id,
            "unaffected by changed imports or path mappings",
          );
        }
      }

      return { exclude };
    },
  };
}

/**
 * Run a chain of `TestFilter`s sequentially over candidate flows.
 * Any filter that throws fails open (keeps all remaining flows) and logs a note.
 */
interface FilterItemEntry<T> {
  item: T;
  candidate: FilterCandidate;
}

async function applySingleFilter<T>(
  filter: TestFilter,
  remaining: FilterItemEntry<T>[],
  excluded: ApplyFiltersResult<T>["excluded"],
  reports: AppliedFilterReport[],
  context: FilterContext,
): Promise<FilterItemEntry<T>[]> {
  const activeCandidates = remaining.map((entry) => entry.candidate);
  const totalBefore = activeCandidates.length;

  try {
    const output = await filter.filter(activeCandidates, context);
    const excludeMap = output.exclude;
    const nextRemaining: FilterItemEntry<T>[] = [];
    let excludedCount = 0;

    for (const entry of remaining) {
      const reason = ownRecordValue(excludeMap, entry.candidate.id);
      if (reason !== undefined) {
        excludedCount += 1;
        excluded.push({
          item: entry.item,
          candidate: entry.candidate,
          filterName: filter.name,
          reason,
        });
      } else {
        nextRemaining.push(entry);
      }
    }

    reports.push({
      filterName: filter.name,
      total: totalBefore,
      kept: nextRemaining.length,
      excluded: excludedCount,
      ...ifDefined(output.note, (value) => ({ note: value })),
      ...ifDefined(output.usage, (value) => ({ usage: value })),
    });
    return nextRemaining;
  } catch (err) {
    reports.push({
      filterName: filter.name,
      total: totalBefore,
      kept: totalBefore,
      excluded: 0,
      failedOpen: true,
      note: `filter error (${Predicate.isError(err) ? err.message : String(err)}) — failed open`,
    });
    return remaining;
  }
}

export async function applyTestFilters<T>(
  items: T[],
  candidates: FilterCandidate[],
  filters: TestFilter[],
  context: FilterContext,
): Promise<ApplyFiltersResult<T>> {
  const initialRemaining: FilterItemEntry<T>[] = items.flatMap((item, i) => {
    const candidate = candidates[i];
    return candidate ? [{ item, candidate }] : [];
  });
  const excluded: ApplyFiltersResult<T>["excluded"] = [];
  const reports: AppliedFilterReport[] = [];

  const runNext = async (
    index: number,
    current: FilterItemEntry<T>[],
  ): Promise<FilterItemEntry<T>[]> => {
    const filter = filters[index];
    if (!filter) return current;
    const next = await applySingleFilter(filter, current, excluded, reports, context);
    return runNext(index + 1, next);
  };

  const remaining = await runNext(0, initialRemaining);

  return {
    kept: remaining.map((entry) => entry.item),
    excluded,
    reports,
  };
}

/** Format a concise, `e2e`-style CI summary line for each applied filter. */
export function formatFilterSummary(reports: AppliedFilterReport[]): string[] {
  return reports.map((r) => {
    const parts: string[] = [];
    if (r.usage?.calls) {
      parts.push(`${r.usage.calls} call${r.usage.calls === 1 ? "" : "s"}`);
    }
    if (r.usage?.tokens) {
      const tok =
        r.usage.tokens >= 1000 ? `${(r.usage.tokens / 1000).toFixed(1)}k` : String(r.usage.tokens);
      parts.push(`${tok} tokens`);
    }
    if (r.usage?.costUsd !== undefined && r.usage.costUsd > 0) {
      parts.push(`$${r.usage.costUsd.toFixed(4)}`);
    }
    if (r.note) {
      parts.push(r.note);
    }
    const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    return `${r.filterName} kept ${r.kept} of ${r.total} flows, left out ${r.excluded}${detail}`;
  });
}
