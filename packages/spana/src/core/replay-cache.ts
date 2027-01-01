import { ifDefined } from "./compact.js";
import { readReplayState, changedControls, checkReplayEnd } from "./replay-state.js";
import { Option, Predicate, Result, Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { createHash } from "node:crypto";
import type { ExtendedSelector } from "../schemas/selector.js";
import type { PromiseApp } from "../api/app.js";
import { asOptString, isRecord } from "./type-guards.js";

const ReplayCacheJsonSchema = Schema.fromJsonString(Schema.JsonObject);

const MAX_SERIALIZED_SELECTOR_DEPTH = 24;
const SYSTEM_UI_ELEMENT_TYPES = new Set([
  "textField",
  "secureTextField",
  "button",
  "switch",
  "link",
  "text",
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isValidSerializedSelector(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return true;
  if (!isRecord(value) || depth > MAX_SERIALIZED_SELECTOR_DEPTH) return false;

  if ("point" in value) {
    const point = value["point"];
    return isRecord(point) && isFiniteNumber(point["x"]) && isFiniteNumber(point["y"]);
  }

  if ("selector" in value) {
    if (!isValidSerializedSelector(value["selector"], depth + 1)) return false;
    for (const key of ["below", "above", "leftOf", "rightOf", "childOf"] as const) {
      if (value[key] !== undefined && !isValidSerializedSelector(value[key], depth + 1)) {
        return false;
      }
    }
    return true;
  }

  let primaryCount = 0;
  const stringPrimaries = [
    "testID",
    "text",
    "accessibilityLabel",
    "label",
    "placeholder",
    "altText",
    "title",
    "role",
    "css",
  ] as const;
  for (const key of stringPrimaries) {
    if (value[key] === undefined) continue;
    primaryCount++;
    if (typeof value[key] !== "string") return false;
  }
  if (value["type"] !== undefined) {
    primaryCount++;
    if (typeof value["type"] !== "string" || !SYSTEM_UI_ELEMENT_TYPES.has(value["type"])) {
      return false;
    }
  }
  for (const key of ["anyOf", "allOf"] as const) {
    if (value[key] === undefined) continue;
    primaryCount++;
    const nested = value[key];
    if (
      !Array.isArray(nested) ||
      !nested.every((selector) => isValidSerializedSelector(selector, depth + 1))
    ) {
      return false;
    }
  }
  if (primaryCount !== 1) return false;

  for (const key of ["within", "frame", "has", "hasNot"] as const) {
    if (value[key] !== undefined && !isValidSerializedSelector(value[key], depth + 1)) {
      return false;
    }
  }
  if (!isOptionalString(value["hasText"]) || !isOptionalString(value["hasNotText"])) return false;
  if (!isOptionalString(value["name"])) return false;
  if (value["nth"] !== undefined && !Number.isInteger(value["nth"])) return false;
  if (value["level"] !== undefined && !Number.isInteger(value["level"])) return false;
  for (const key of [
    "first",
    "last",
    "systemUI",
    "exact",
    "pressed",
    "checked",
    "selected",
    "expanded",
    "disabled",
    "includeHidden",
  ] as const) {
    if (!isOptionalBoolean(value[key])) return false;
  }
  return true;
}

function isRecordedAction(value: unknown): value is RecordedAction {
  if (!isRecord(value)) return false;
  switch (value["kind"]) {
    case "tap":
    case "doubleTap":
    case "longPress":
    case "scrollUntilVisible":
      return isValidSerializedSelector(value["selector"]);
    case "inputText": {
      const secretRefs = value["secretRefs"];
      return (
        typeof value["text"] === "string" &&
        (secretRefs === undefined ||
          (Array.isArray(secretRefs) && secretRefs.every((name) => typeof name === "string")))
      );
    }
    case "pressKey":
      return typeof value["key"] === "string";
    case "scroll":
      return (
        value["direction"] === "up" ||
        value["direction"] === "down" ||
        value["direction"] === "left" ||
        value["direction"] === "right"
      );
    case "openLink":
      return typeof value["url"] === "string";
    default:
      return false;
  }
}

function isReplayCacheEntry(value: unknown): value is ReplayCacheEntry {
  return (
    isRecord(value) &&
    value["schemaVersion"] === 1 &&
    Array.isArray(value["actions"]) &&
    value["actions"].every(isRecordedAction) &&
    (value["startRoute"] === undefined || typeof value["startRoute"] === "string") &&
    (value["verificationMs"] === undefined ||
      (typeof value["verificationMs"] === "number" &&
        Number.isFinite(value["verificationMs"]) &&
        value["verificationMs"] >= 0)) &&
    (value["changedControls"] === undefined ||
      (Array.isArray(value["changedControls"]) &&
        value["changedControls"].every((id: unknown) => typeof id === "string"))) &&
    asOptString(value["key"]) !== undefined &&
    asOptString(value["goal"]) !== undefined &&
    asOptString(value["flowName"]) !== undefined &&
    asOptString(value["platform"]) !== undefined &&
    asOptString(value["recordedAt"]) !== undefined &&
    asOptString(value["verifiedBy"]) !== undefined
  );
}

/** A deterministic action recorded from an `agent.act(goal)` execution. */
export type RecordedAction =
  | { kind: "tap"; selector: ExtendedSelector }
  | { kind: "doubleTap"; selector: ExtendedSelector }
  | { kind: "longPress"; selector: ExtendedSelector }
  | {
      kind: "inputText";
      text: string;
      /** Secrets whose `{{secret:NAME}}` placeholders replay may fill in; others are typed as is. */
      secretRefs?: string[];
    }
  | { kind: "pressKey"; key: string }
  | { kind: "scroll"; direction: "up" | "down" | "left" | "right" }
  | { kind: "scrollUntilVisible"; selector: ExtendedSelector }
  | { kind: "openLink"; url: string };

export interface ReplayCacheEntry {
  schemaVersion: 1;
  key: string;
  goal: string;
  flowName: string;
  platform: string;
  actions: RecordedAction[];
  recordedAt: string;
  verifiedBy: string;
  startRoute?: string;
  changedControls?: string[];
  /** Elapsed time from live execution to a verified screen. */
  verificationMs?: number;
}

/**
 * - `read-write` (default): replay on hit, hand off to the model on miss or drift, record after verification.
 * - `strict` (`--strict-cache`): replay only; a miss or drift throws `ReplayCacheError`, nothing is written.
 * - `refresh` (`--no-cache`): ignore recordings, run the model live, still record after verification.
 * - `off`: ignore recordings and never record.
 */
export type ReplayCacheMode = "read-write" | "strict" | "refresh" | "off";

/** Thrown in `strict` mode instead of calling the model. */
export class ReplayCacheError extends Schema.TaggedError<
  ReplayCacheError,
  { readonly brand: unique symbol }
>()("ReplayCacheError", {
  code: Schema.Literals(["REPLAY_CACHE_MISS", "REPLAY_STALE"]),
  goal: Schema.String,
  key: Schema.String,
  cacheDir: Schema.String,
  hint: Schema.String,
  message: Schema.String,
}) {}

const STRICT_HINT =
  "Run once without --strict-cache (with an agent model configured) to record or heal it, then commit the cache directory.";

export type CacheWriteStatus = "saved" | "kept" | "unconfirmed" | "evicted" | "skipped";

export interface ReplayStepOutcome {
  goal: string;
  key: string;
  status: "replayed" | "handed-off" | "missed" | "live";
  writeStatus?: CacheWriteStatus;
  actionCount: number;
  error?: string;
}

export interface ReplayCacheSummary {
  replayed: number;
  handedOff: number;
  missed: number;
  saved: number;
  evicted: number;
  unconfirmed: number;
}

/**
 * Pluggable agent executor called ONLY on cache miss or self-healing handoff.
 * Returns the deterministic list of actions it executed to achieve `goal`.
 */
export interface AgentActExecutor {
  act(input: {
    goal: string;
    app: PromiseApp;
    handoffReason?: string;
    /** Secrets the executor may type as `{{secret:NAME}}`; their values are never sent. */
    secretNames?: readonly string[];
  }): Promise<{ actions: RecordedAction[]; cacheable?: boolean }>;
}

/** Compute a stable cache key for a `(flowName, platform, goal)` tuple. */
export function buildReplayCacheKey(flowName: string, platform: string, goal: string): string {
  const hash = createHash("sha256")
    .update(`${flowName}\0${platform}\0${goal.trim()}`)
    .digest("hex")
    .slice(0, 16);
  const slug = flowName
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "")
    .slice(0, 40);
  const platformSlug = platform.replaceAll(/[\\/<>:"|?*]+/g, "-").slice(0, 40);
  return `${slug || "flow"}-${platformSlug || "platform"}-${hash}`;
}

let cacheWriteCounter = 0;

function writeFileAtomically(path: string, content: string): void {
  const tempPath = `${path}.${process.pid}.${++cacheWriteCounter}.tmp`;
  try {
    writeFileSync(tempPath, content, "utf-8");
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/** Disk-backed replay cache store (default directory: `.spana/cache`). */
export class ReplayCacheStore {
  readonly cacheDir: string;

  constructor(cacheDir: string = ".spana/cache") {
    this.cacheDir = cacheDir;
  }

  private filePath(key: string): string {
    const base = resolvePath(this.cacheDir);
    const candidate = resolvePath(base, `${key}.json`);
    const inside = relative(base, candidate);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new Error(`Replay cache key escapes outside the replay cache directory: ${key}`);
    }
    return join(this.cacheDir, `${key}.json`);
  }

  get(key: string): ReplayCacheEntry | null {
    const p = this.filePath(key);
    if (!existsSync(p)) return null;
    const raw = Result.getOrUndefined(Result.try(() => readFileSync(p, "utf-8")));
    if (raw === undefined) return null;
    const decoded = Schema.decodeOption(ReplayCacheJsonSchema)(raw);
    return Option.isSome(decoded) && isReplayCacheEntry(decoded.value) && decoded.value.key === key
      ? decoded.value
      : null;
  }

  set(entry: ReplayCacheEntry): void {
    const p = this.filePath(entry.key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileAtomically(p, JSON.stringify(entry, null, 2));
  }

  delete(key: string): boolean {
    const p = this.filePath(key);
    if (!existsSync(p)) return false;
    rmSync(p, { force: true });
    return true;
  }
}

/** Execute a single recorded deterministic action against `PromiseApp`. */
export async function replayRecordedAction(app: PromiseApp, action: RecordedAction): Promise<void> {
  switch (action.kind) {
    case "tap":
      await app.tap(action.selector);
      break;
    case "doubleTap":
      await app.doubleTap(action.selector);
      break;
    case "longPress":
      await app.longPress(action.selector);
      break;
    case "inputText":
      await app.inputText(action.text);
      break;
    case "pressKey":
      await app.pressKey(action.key);
      break;
    case "scroll":
      await app.scroll(action.direction);
      break;
    case "scrollUntilVisible":
      await app.scrollUntilVisible(action.selector);
      break;
    case "openLink":
      await app.openLink(action.url);
      break;
  }
}

async function replayActionsSequentially(
  app: PromiseApp,
  actions: readonly RecordedAction[],
): Promise<void> {
  let chain = Promise.resolve();
  for (const action of actions) {
    chain = chain.then(() => replayRecordedAction(app, action));
  }
  await chain;
}

export interface ReplaySessionOptions {
  signal?: AbortSignal | undefined;
  flowName: string;
  platform: string;
  app: PromiseApp;
  store?: ReplayCacheStore;
  mode?: ReplayCacheMode;
  executor?: AgentActExecutor | undefined;
  /** Prepares each cached action before replay (e.g. fills in secrets); throwing counts as a mismatch. */
  resolveAction?: (action: RecordedAction) => RecordedAction;
}

/**
 * Verified Replay Cache session inspired by `e2e-inc/e2e`:
 *
 * - On cache hit: replays deterministic `{ testID }` / `systemUI()` actions with ZERO LLM calls.
 * - In `strict` mode (`--strict-cache`): fails deterministically if a recording is missing or no longer matches.
 * - In `read-write` mode: hands off to `executor` on miss or mismatch (self-healing), and ONLY commits
 *   new/healed recordings to `.spana/cache/` after `markVerified(verifierName)` is called by a real assertion!
 */
const OUTCOME_STATUS_SUMMARY_FIELD: Record<
  ReplayStepOutcome["status"],
  keyof ReplayCacheSummary | undefined
> = {
  replayed: "replayed",
  "handed-off": "handedOff",
  missed: "missed",
  live: undefined,
};

const WRITE_STATUS_SUMMARY_FIELD: Record<CacheWriteStatus, keyof ReplayCacheSummary | undefined> = {
  saved: "saved",
  evicted: "evicted",
  unconfirmed: "unconfirmed",
  kept: undefined,
  skipped: undefined,
};

export class ProviderUnavailableError extends Error {
  override readonly name = "ProviderUnavailableError";
}

function isProviderUnavailable(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    if (current instanceof ProviderUnavailableError) return true;
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return false;
}

export class ReplaySession {
  private readonly flowName: string;
  private readonly platform: string;
  private readonly app: PromiseApp;
  private readonly store: ReplayCacheStore;
  private readonly mode: ReplayCacheMode;
  private readonly executor: AgentActExecutor | undefined;
  private readonly resolveAction: ((action: RecordedAction) => RecordedAction) | undefined;

  private pendingWrites: Array<{
    entry: ReplayCacheEntry;
    completedAt: number;
    readChanges: () => Promise<string[]>;
    outcomeIndex: number;
    wasExisting: boolean;
  }> = [];
  private replayedKeys: Array<{ key: string; outcomeIndex: number }> = [];
  private handoffKeys: Array<{ key: string; outcomeIndex: number }> = [];
  private outcomes: ReplayStepOutcome[] = [];

  private readonly signal: AbortSignal | undefined;

  constructor(options: ReplaySessionOptions) {
    this.signal = options.signal;
    this.flowName = options.flowName;
    this.platform = options.platform;
    this.app = options.app;
    this.store = options.store ?? new ReplayCacheStore();
    this.mode = options.mode ?? "read-write";
    this.executor = options.executor;
    this.resolveAction = options.resolveAction;
  }

  /** Execute a natural-language goal using replay cache first, falling back to `executor`. */
  async act(
    liveGoal: string,
    normalize: (text: string) => string = (value) => value,
  ): Promise<ReplayStepOutcome> {
    this.signal?.throwIfAborted();
    const goal = normalize(liveGoal);
    const key = buildReplayCacheKey(this.flowName, this.platform, goal);
    const stored = this.mode === "off" || this.mode === "refresh" ? null : this.store.get(key);
    const cached =
      stored &&
      stored.goal.trim() === goal.trim() &&
      stored.flowName === this.flowName &&
      stored.platform === this.platform
        ? stored
        : null;

    // 1. Try deterministic replay first (zero LLM calls)
    if (cached && cached.actions.length > 0) {
      let actionsCompleted = false;
      try {
        // Resolve every action first, so a missing secret fails before anything is typed.
        const resolve = this.resolveAction;
        const actions = resolve ? cached.actions.map((a) => resolve(a)) : cached.actions;
        const read = () => readReplayState(this.app, normalize);
        const before =
          cached.startRoute || cached.changedControls?.length ? await read() : undefined;
        if (cached.startRoute && before?.route !== cached.startRoute) {
          throw new Error("Replay start route differs from recording");
        }
        this.signal?.throwIfAborted();
        await replayActionsSequentially(this.app, actions);
        actionsCompleted = true;
        if (before)
          await checkReplayEnd(
            read,
            before,
            cached.changedControls ?? [],
            cached.verificationMs,
            this.signal,
          );
        const outcome: ReplayStepOutcome = {
          goal,
          key,
          status: "replayed",
          writeStatus: "kept",
          actionCount: cached.actions.length,
        };
        const idx = this.outcomes.push(outcome) - 1;
        this.replayedKeys.push({ key, outcomeIndex: idx });
        return outcome;
      } catch (err) {
        this.signal?.throwIfAborted();
        const errMsg = Predicate.isError(err) ? err.message : String(err);
        // A completed action may have submitted a purchase. Never retry it on an ambiguous result.
        if (actionsCompleted && this.mode === "read-write") this.store.delete(key);
        if (actionsCompleted || this.mode === "strict") {
          throw new ReplayCacheError({
            code: "REPLAY_STALE",
            goal,
            key,
            cacheDir: this.store.cacheDir,
            hint: STRICT_HINT,
            message: `${this.mode === "strict" ? "Strict replay" : "Replay"} cache mismatch for "${goal}" (${key}): ${errMsg}. ${STRICT_HINT}`,
          });
        }
        // Hand off to executor for self-healing
        return this.runLiveAndQueue(liveGoal, normalize, key, true, errMsg);
      }
    }

    // 2. Cache miss
    if (this.mode === "strict") {
      throw new ReplayCacheError({
        code: "REPLAY_CACHE_MISS",
        goal,
        key,
        cacheDir: this.store.cacheDir,
        hint: STRICT_HINT,
        message: `Strict replay cache miss for "${goal}" (${key}). No verified recording found in ${this.store.cacheDir}. ${STRICT_HINT}`,
      });
    }

    return this.runLiveAndQueue(liveGoal, normalize, key, false);
  }

  private records(): boolean {
    return this.mode === "read-write" || this.mode === "refresh";
  }

  private async runLiveAndQueue(
    liveGoal: string,
    normalize: (text: string) => string,
    key: string,
    wasExisting: boolean,
    handoffReason?: string,
  ): Promise<ReplayStepOutcome> {
    const goal = normalize(liveGoal);
    if (!this.executor) {
      throw new Error(
        `No agent executor configured for goal "${goal}" and no cached replay exists.`,
      );
    }

    const before = this.records() ? await readReplayState(this.app, normalize) : undefined;
    const result = await this.executor.act({
      goal: liveGoal,
      app: this.app,
      ...ifDefined(handoffReason, (value) => ({ handoffReason: value })),
    });

    const cacheable = result.cacheable !== false && result.actions.every(isRecordedAction);
    const outcome: ReplayStepOutcome = {
      goal,
      key,
      status: wasExisting ? "handed-off" : this.mode === "read-write" ? "missed" : "live",
      writeStatus: this.mode === "off" || !cacheable ? "skipped" : "unconfirmed",
      actionCount: result.actions.length,
    };
    const idx = this.outcomes.push(outcome) - 1;
    if (wasExisting) this.handoffKeys.push({ key, outcomeIndex: idx });

    if (before && cacheable && result.actions.length > 0) {
      const completedAt = performance.now();
      const after = await readReplayState(this.app, normalize);
      this.pendingWrites.push({
        wasExisting,
        completedAt,
        readChanges: async () =>
          changedControls(before, await readReplayState(this.app, normalize)),
        outcomeIndex: idx,
        entry: {
          schemaVersion: 1,
          key,
          goal,
          flowName: this.flowName,
          platform: this.platform,
          actions: result.actions,
          ...ifDefined(before.route, (startRoute) => ({ startRoute })),
          changedControls: changedControls(before, after),
          recordedAt: new Date().toISOString(),
          verifiedBy: "",
        },
      });
    }

    return outcome;
  }

  async verifyScreen(check: string): Promise<void> {
    // Only the most recent action can claim changes that appeared during the caller's wait.
    const last = this.pendingWrites.at(-1);
    if (last && last.outcomeIndex === this.outcomes.length - 1) {
      const changes = await last.readChanges();
      if (changes.length) {
        last.entry.changedControls = changes;
        last.entry.verificationMs = Math.ceil(performance.now() - last.completedAt);
      }
    }
    this.markVerified(check);
  }

  /**
   * Call when a real post-action assertion (`expect(...).toBeVisible()`, `toHaveText()`, etc.)
   * succeeds. Flushes all preceding pending recordings to disk in `read-write` mode.
   */
  markVerified(verifierName: string): number {
    if (!this.records()) return 0;
    let saved = 0;
    for (const pending of this.pendingWrites) {
      pending.entry.verifiedBy = verifierName;
      this.store.set(pending.entry);
      const outcome = this.outcomes[pending.outcomeIndex];
      if (outcome) outcome.writeStatus = "saved";
      saved += 1;
    }
    this.pendingWrites = [];
    this.handoffKeys = [];
    return saved;
  }

  private evictEntry(key: string, outcomeIndex: number): boolean {
    if (!this.store.delete(key)) return false;
    const outcome = this.outcomes[outcomeIndex];
    if (outcome) outcome.writeStatus = "evicted";
    return true;
  }

  /**
   * Call when the flow attempt fails: evicts any replayed recordings involved in the
   * failure (in `read-write` mode) and discards unconfirmed recordings so broken paths
   * are never persisted.
   */
  markFailed(error?: unknown): number {
    let evicted = 0;
    if (this.mode === "read-write" && !isProviderUnavailable(error)) {
      for (const replayed of this.replayedKeys) {
        if (this.evictEntry(replayed.key, replayed.outcomeIndex)) evicted += 1;
      }
      for (const handoff of this.handoffKeys) {
        if (this.evictEntry(handoff.key, handoff.outcomeIndex)) evicted += 1;
      }
      for (const pending of this.pendingWrites) {
        if (pending.wasExisting && this.evictEntry(pending.entry.key, pending.outcomeIndex)) {
          evicted += 1;
        }
      }
    }
    this.discardPending();
    return evicted;
  }

  discardPending(): void {
    this.pendingWrites = [];
    this.replayedKeys = [];
    this.handoffKeys = [];
  }

  getOutcomes(): ReplayStepOutcome[] {
    return [...this.outcomes];
  }

  getSummary(): ReplayCacheSummary {
    const summary: ReplayCacheSummary = {
      replayed: 0,
      handedOff: 0,
      missed: 0,
      saved: 0,
      evicted: 0,
      unconfirmed: 0,
    };
    for (const o of this.outcomes) {
      const statusField = OUTCOME_STATUS_SUMMARY_FIELD[o.status];
      if (statusField) summary[statusField]++;
      const writeField = o.writeStatus ? WRITE_STATUS_SUMMARY_FIELD[o.writeStatus] : undefined;
      if (writeField) summary[writeField]++;
    }
    return summary;
  }
}
