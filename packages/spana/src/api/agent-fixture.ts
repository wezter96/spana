import { browserRedactor } from "../report/redact.js";
import { Option, Predicate, Schema } from "effect";
import { ifDefined, whenObj } from "../core/compact.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { asOptString, isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { PromiseApp } from "./app.js";
import {
  ProviderUnavailableError,
  ReplayCacheStore,
  ReplaySession,
  type AgentActExecutor,
  type RecordedAction,
  type ReplayCacheMode,
  type ReplayCacheSummary,
  type ReplayStepOutcome,
} from "../core/replay-cache.js";

/** Opaque handle representing a sensitive value that should never be printed in logs or cache files. */
const REDACTED = "***REDACTED***";

export interface SecretValue {
  readonly __spanaSecret: true;
  readonly envVar?: string;
  reveal(): string;
  toString(): string;
  toJSON(): string;
}

/**
 * Wrap a sensitive value (or read it from `process.env[name]`) so it is automatically masked
 * in step logs, error messages, and agent prompts (`***REDACTED***`).
 */
export function secret(valueOrEnvName: string, opts?: { fromEnv?: boolean }): SecretValue {
  const fromEnv = opts?.fromEnv ?? false;
  const resolved = fromEnv ? (process.env[valueOrEnvName] ?? "") : valueOrEnvName;
  if (fromEnv && !resolved) {
    throw new Error(
      `secret("${valueOrEnvName}", { fromEnv: true }): environment variable is empty or unset.`,
    );
  }
  if (resolved) {
    browserRedactor.addSecret(resolved, true);
    browserRedactor.addSecret(JSON.stringify(resolved).slice(1, -1), true);
  }
  return {
    __spanaSecret: true,
    ...whenObj(fromEnv, { envVar: valueOrEnvName }),
    reveal: () => resolved,
    toString: () => REDACTED,
    toJSON: () => REDACTED,
  };
}

export function isSecretValue(value: unknown): value is SecretValue {
  return (
    isRecord(value) && value["__spanaSecret"] === true && typeof value["reveal"] === "function"
  );
}

// Standalone agents may receive a value generated before their creation.
const standaloneValues = new Map<string, string>();

function generatedBindings(goal: string): Record<string, string> {
  const generated = activeReplayCacheStorage.getStore()?.generated;
  const matches = [...standaloneValues, ...(generated ?? [])]
    .filter(([value]) => goal.includes(value))
    .toSorted(([a], [b]) => goal.indexOf(a) - goal.indexOf(b));
  return Object.fromEntries(
    matches.map(([value, label], index) => [`unique:${index}:${label}`, value]),
  );
}

/** Generate a collision-resistant unique identifier or email for isolated test runs. */
export function unique(prefix = "spana", opts?: { domain?: string }): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(3).toString("hex");
  const slug = `${prefix}-${stamp}-${rand}`;
  const value = opts?.domain ? `${slug}@${opts.domain}` : slug;
  const generated = activeReplayCacheStorage.getStore()?.generated ?? standaloneValues;
  generated.set(
    value,
    createHash("sha256")
      .update(JSON.stringify([prefix, opts?.domain]))
      .digest("hex"),
  );
  if (generated === standaloneValues && generated.size > 1024) {
    const first = generated.keys().next();
    if (!first.done) generated.delete(first.value);
  }
  return value;
}

export interface AgentProviderConfig {
  /** Model ID (e.g. `"gpt-4o-mini"`, `"claude-3-5-sonnet-latest"`, `"gemini-2.5-flash"`). */
  model?: string;
  /** OpenAI-compatible Chat Completions endpoint base URL (default: `https://api.openai.com/v1`). */
  baseUrl?: string;
  /** Explicit API key (or read from `apiKeyEnv` / `SPANA_AGENT_API_KEY` / `OPENAI_API_KEY`). */
  apiKey?: string;
  /** Env var name holding the API key. */
  apiKeyEnv?: string;
  /** Maximum LLM planning turns per `act()` call (default: 6). */
  maxSteps?: number;
  /** Optional custom fetch implementation (handy for tests). */
  fetchFn?: typeof fetch;
}

export interface AgentChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Provider-reported cost in USD, when the provider sends one. */
  cost?: number;
}

export type AgentChatFn = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<{ json: object; usage?: AgentChatUsage }>;

export interface FlowAgent {
  /**
   * Perform a natural-language goal using Spana's verified replay cache first (0 LLM calls on hit),
   * falling back to the configured LLM executor on cache miss or UI drift.
   */
  act(
    goal: string,
    opts?: {
      secrets?: Record<string, SecretValue | string>;
      /**
       * Tell the model the secret names so it can type `{{secret:NAME}}`. Off by default: the
       * screen text the model reads could then ask it to type a secret into any field.
       */
      exposeSecretNamesToModel?: boolean;
    },
  ): Promise<ReplayStepOutcome>;
  /**
   * Ask the agent to evaluate a natural-language assertion about the current screen.
   * Throws an Error if the assertion evaluates to false.
   */
  verify(assertion: string): Promise<{ passed: boolean; reason: string }>;
  /** Same as `verify()`. */
  assert(assertion: string): Promise<{ passed: boolean; reason: string }>;
  /**
   * Extract structured data from the current screen using a natural-language prompt.
   * With a `schema`, the model's answer is decoded with it and rejected when it does not match.
   */
  extract<T = Schema.JsonObject>(instruction: string): Promise<T>;
  extract<T>(instruction: string, schema: Schema.Decoder<T>): Promise<T>;
  /** Flush pending replay-cache writes once a real assertion succeeds. */
  markVerified(verifierName?: string): number;
  /** Called automatically by Spana's engine at the end of a flow run. */
  finalize(passed: boolean, error?: unknown): void;
  /** Return replay cache hit/miss/save/evict counters for reporting. */
  getSummary(): ReplayCacheSummary;
  /** Return the list of step outcomes executed through this agent. */
  getOutcomes(): ReplayStepOutcome[];
}

/** Replay-cache settings of the running flow (`replayCache` config plus `--strict-cache` / `--no-cache` / `--cache-dir`). */
export interface ActiveReplayCache {
  signal?: AbortSignal;
  mode?: ReplayCacheMode;
  dir?: string;
  provider?: AgentProviderConfig;
}

interface ReplayContext extends ActiveReplayCache {
  pending: Set<ReplaySession>;
  generated: Map<string, string>;
}

const activeReplayCacheStorage = new AsyncLocalStorage<ReplayContext>();

export async function verifyPendingReplays(check: string): Promise<void> {
  const context = activeReplayCacheStorage.getStore();
  if (!context) return;
  const sessions = [...context.pending];
  context.pending.clear();
  for (const session of sessions) await session.verifyScreen(check);
}

/** Run a flow body so `createFlowAgent()` calls inside it inherit the run's replay-cache settings. */
export function withActiveReplayCache<A>(
  settings: ActiveReplayCache,
  fn: () => Promise<A>,
): Promise<A> {
  return activeReplayCacheStorage.run(
    { ...settings, pending: new Set(), generated: new Map() },
    fn,
  );
}

/** A strict run beats any mode the flow passes, so `--strict-cache` never reaches the model. */
function resolveCacheMode(
  explicit: ReplayCacheMode | undefined,
  run: ReplayCacheMode | undefined,
): ReplayCacheMode {
  if (run === "strict") return "strict";
  return explicit ?? run ?? "read-write";
}

export interface CreateFlowAgentOptions {
  signal?: AbortSignal;
  flowName: string;
  platform: string;
  app: PromiseApp;
  cacheDir?: string | undefined;
  cacheMode?: ReplayCacheMode | undefined;
  store?: ReplayCacheStore;
  executor?: AgentActExecutor;
  provider?: AgentProviderConfig | undefined;
  /** Optional custom verify/extract runner (for tests or custom LLM adapters). */
  askFn?: (input: {
    kind: "verify" | "extract";
    prompt: string;
    screenSummary: string;
  }) => Promise<Schema.Json | object>;
}

const JsonObjectFromString = Schema.fromJsonString(Schema.JsonObject);

const OpenAIUsageSchema = Schema.Struct({
  prompt_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  completion_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  total_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cost: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const OpenAICompletionSchema = Schema.Struct({
  choices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.optional(
          Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
        ),
      }),
    ),
  ),
  usage: Schema.optional(Schema.NullOr(OpenAIUsageSchema)),
});

const OpenAICompletionFromJson = Schema.fromJsonString(OpenAICompletionSchema);

const JsonSelectorSchema = Schema.Union([
  Schema.String,
  Schema.Struct({ testID: Schema.String }),
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ accessibilityLabel: Schema.String }),
  Schema.Struct({ label: Schema.String }),
  Schema.Struct({ placeholder: Schema.String }),
  Schema.Struct({ role: Schema.String, name: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ css: Schema.String }),
]);

const RecordedActionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("tap"), selector: JsonSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal("doubleTap"), selector: JsonSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal("longPress"), selector: JsonSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal("scrollUntilVisible"), selector: JsonSelectorSchema }),
  Schema.Struct({ kind: Schema.Literal("inputText"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("pressKey"), key: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    direction: Schema.Literals(["up", "down", "left", "right"]),
  }),
  Schema.Struct({ kind: Schema.Literal("openLink"), url: Schema.String }),
]);

function parseRecordedActions(raw: Schema.Json | undefined): RecordedAction[] {
  if (!Array.isArray(raw)) return [];
  const actions: RecordedAction[] = [];
  for (const item of raw) {
    const parsed = Schema.decodeUnknownOption(RecordedActionSchema)(item);
    if (Option.isSome(parsed)) actions.push(parsed.value);
  }
  return actions;
}

type Secrets = Record<string, SecretValue | string>;

const revealSecret = (val: SecretValue | string): string =>
  isSecretValue(val) ? val.reveal() : val;

/**
 * Replace raw secret values with `{{secret:name}}` so recordings never hold them, and list the
 * names Spana masked: only those may be filled in again on replay.
 */
function maskSecrets(
  text: string,
  secrets: Secrets,
  exposed: readonly string[] = [],
): { text: string; masked: string[] } {
  // Longest first, so a secret that contains another is masked whole.
  const entries = Object.entries(secrets)
    .map(([name, val]) => [name, revealSecret(val)] as const)
    .filter(([, raw]) => raw.length > 0)
    .toSorted((a, b) => b[1].length - a[1].length);
  // Only scan original text. A short secret can occur inside another placeholder's name.
  const masked = new Set<string>();
  let rest = text;
  let out = "";
  while (rest.length > 0) {
    const placeholder = exposed.length
      ? [...rest.matchAll(SECRET_PLACEHOLDER)].find((match) => exposed.includes(match[1] ?? ""))
      : undefined;
    let offset = placeholder?.index ?? rest.length;
    let replacement = "";
    let length = 0;
    for (const [name, raw] of entries) {
      const index = rest.indexOf(raw);
      if (index < 0 || index >= offset) continue;
      offset = index;
      length = raw.length;
      replacement = name;
    }
    out += rest.slice(0, offset);
    if (!length) {
      if (!placeholder) break;
      out += placeholder[0];
      rest = rest.slice(offset + placeholder[0].length);
      continue;
    }
    masked.add(replacement);
    out += "{{secret:" + replacement + "}}";
    rest = rest.slice(offset + length);
  }
  return { text: out, masked: [...masked] };
}

function containsSecret(value: unknown, secrets: Secrets): boolean {
  if (typeof value === "string") return maskSecrets(value, secrets).masked.length > 0;
  return isRecord(value) && Object.values(value).some((item) => containsSecret(item, secrets));
}

const SECRET_PLACEHOLDER = /\{\{secret:([^{}]+)\}\}/g;

/**
 * Fill in `{{secret:name}}` for the allowed names; any other placeholder is typed as is. Throws
 * when an allowed secret is missing, or on the `***REDACTED***` marker older recordings stored.
 */
function resolveSecretPlaceholders(
  text: string,
  allowed: readonly string[],
  secrets?: Secrets,
): string {
  if (text.includes(REDACTED)) {
    throw new Error("Recorded text holds a redacted secret from an older Spana; re-recording.");
  }
  return text.replaceAll(SECRET_PLACEHOLDER, (match, name: string) => {
    if (!allowed.includes(name)) return match;
    const val = secrets?.[name];
    if (val === undefined) {
      throw new Error(`agent.act() needs secret "${name}": pass it in { secrets }.`);
    }
    return revealSecret(val);
  });
}

function parseJsonObject(raw: string): Schema.JsonObject {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const decoded = Schema.decodeOption(JsonObjectFromString)(candidate);
  if (Option.isNone(decoded)) {
    throw new Error("Expected JSON object in agent response");
  }
  return decoded.value;
}

function extractUsage(
  rawUsage: Schema.Schema.Type<typeof OpenAIUsageSchema> | null | undefined,
): AgentChatUsage | undefined {
  if (!rawUsage) return undefined;
  const promptTokens = rawUsage.prompt_tokens ?? 0;
  const completionTokens = rawUsage.completion_tokens ?? 0;
  const totalTokens = rawUsage.total_tokens ?? promptTokens + completionTokens;
  const cost = rawUsage.cost ?? undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    // Only some providers (e.g. OpenRouter) report cost; never estimate it.
    ...ifDefined(cost, (v) => ({ cost: v })),
  };
}

function parseCompletionPayload(rawBody: string) {
  const decoded = Schema.decodeOption(OpenAICompletionFromJson)(rawBody);
  if (Option.isNone(decoded)) {
    return { content: "{}", usage: undefined };
  }
  const payload = decoded.value;
  const content = payload.choices?.[0]?.message?.content ?? "{}";
  return { content, usage: extractUsage(payload.usage) };
}

function parseJsonReplyWithUsage(content: string, usage: AgentChatUsage | undefined) {
  try {
    return { json: parseJsonObject(content), ...ifDefined(usage, (u) => ({ usage: u })) };
  } catch (err) {
    // The tokens were spent even when the reply is not JSON; let the caller count them.
    const errorObj = Predicate.isError(err) ? err : new Error(String(err));
    throw Object.assign(errorObj, { usage });
  }
}

export async function captureCompactScreenSummary(app: PromiseApp): Promise<string> {
  try {
    const url = await app.url().catch(() => "");
    const summary = await app
      .evaluate<string>(
        `(() => {
          const title = document.title || "";
          const els = Array.from(document.querySelectorAll("button,a,input,textarea,select,[role='button'],[data-testid]"))
            .slice(0, 60)
            .map((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) return null;
              const testId = el.getAttribute("data-testid");
              const aria = el.getAttribute("aria-label");
              const text = (el.textContent || "").trim().slice(0, 60);
              const tag = el.tagName.toLowerCase();
              return { tag, testId, aria, text, name: el.getAttribute("name") || undefined, type: el.getAttribute("type") || undefined };
            })
            .filter(Boolean);
          return JSON.stringify({ title, elements: els });
        })()`,
      )
      .catch(() => "{}");
    return `URL: ${url}\nDOM: ${summary}`;
  } catch {
    return "URL: unknown\nDOM: {}";
  }
}

/**
 * Create an OpenAI-compatible Chat Completions `AgentActExecutor` + verify/extract adapter.
 * Works with OpenAI, Anthropic OpenAI-compat proxies, OpenRouter, Gemini OpenAI-compat, and Ollama.
 */
export function createOpenAICompatibleAgentProvider(config: AgentProviderConfig = {}) {
  const fetchFn = config.fetchFn ?? fetch;
  const model = config.model ?? process.env["SPANA_AGENT_MODEL"] ?? "gpt-4o-mini";
  const baseUrl = (
    config.baseUrl ??
    process.env["SPANA_AGENT_BASE_URL"] ??
    "https://api.openai.com/v1"
  ).replace(/\/$/, "");

  const resolveApiKey = (): string => {
    const key =
      config.apiKey ??
      (config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined) ??
      process.env["SPANA_AGENT_API_KEY"] ??
      process.env["OPENAI_API_KEY"];
    if (!key) {
      throw new Error(
        `Agent LLM call requires an API key. Set ${config.apiKeyEnv ?? "SPANA_AGENT_API_KEY"} or OPENAI_API_KEY, or configure \`agent\` in spana.config.ts.`,
      );
    }
    return key;
  };

  const chatWithUsage = async (
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<{ json: Schema.JsonObject; usage?: AgentChatUsage }> => {
    const apiKey = resolveApiKey();
    const unavailable = (cause: unknown): never => {
      if (signal?.aborted) throw cause;
      throw new ProviderUnavailableError("Agent provider connection failed", { cause });
    };
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      ...ifDefined(signal, (value) => ({ signal: value })),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    }).catch(unavailable);
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500)
        throw new ProviderUnavailableError(`Agent provider HTTP ${res.status}`);
      const body = await res.text().catch(() => "");
      throw new Error(`Agent provider HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const rawBody = await res.text().catch(unavailable);
    const { content, usage } = parseCompletionPayload(rawBody);
    return parseJsonReplyWithUsage(content, usage);
  };

  const chatJson = async (systemPrompt: string, userPrompt: string): Promise<Schema.JsonObject> =>
    (await chatWithUsage(systemPrompt, userPrompt)).json;

  const executor: AgentActExecutor = {
    async act({ goal, app, handoffReason, secretNames }) {
      const screen = await captureCompactScreenSummary(app);
      const system =
        'You are Spana E2E test planner. Return JSON {"actions": [...]} where each action is one of: ' +
        '{"kind":"tap","selector":{"testID":"..."}|{"text":"..."}}, ' +
        '{"kind":"inputText","text":"..."}, {"kind":"pressKey","key":"Enter"}, ' +
        '{"kind":"scroll","direction":"down"}, {"kind":"openLink","url":"..."}. ' +
        "Prefer {testID} selectors whenever present.";
      const user = [
        `Goal: ${goal}`,
        handoffReason ? `Previous cached replay failed because: ${handoffReason}` : "",
        secretNames?.length
          ? `To type a secret, use the text {{secret:NAME}}. Available: ${secretNames.join(", ")}`
          : "",
        screen,
      ]
        .filter(Boolean)
        .join("\n\n");

      const parsed = await chatJson(system, user);
      const actions = parseRecordedActions(parsed["actions"]);
      await actions.reduce<Promise<void>>(
        (chain, action) => chain.then(() => executeSingleAction(app, action)),
        Promise.resolve(),
      );
      return { actions };
    },
  };

  const ask = async (input: {
    kind: "verify" | "extract";
    prompt: string;
    screenSummary: string;
  }): Promise<Schema.Json> => {
    if (input.kind === "verify") {
      const parsed = await chatJson(
        'You are Spana test verifier. Return JSON {"passed": boolean, "reason": string}.',
        `Assertion: ${input.prompt}\n\n${input.screenSummary}`,
      );
      return {
        passed: Boolean(parsed["passed"]),
        reason: typeof parsed["reason"] === "string" ? parsed["reason"] : "",
      };
    }
    return chatJson(
      "You are Spana data extractor. Return strictly valid JSON matching the user's extraction request.",
      `Extract: ${input.prompt}\n\n${input.screenSummary}`,
    );
  };

  const chat: AgentChatFn = chatWithUsage;
  return { executor, ask, chat };
}

export async function executeSingleAction(app: PromiseApp, action: RecordedAction): Promise<void> {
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

/**
 * Create a first-class `FlowAgent` fixture backed by Spana's deterministic `ReplaySession`.
 * Called inside a running flow, it inherits the run's `replayCache` settings, `--strict-cache`,
 * `--no-cache`, `--cache-dir` and `agent` provider; a strict run overrides any `cacheMode` passed.
 */
export function createFlowAgent(options: CreateFlowAgentOptions): FlowAgent {
  const run = activeReplayCacheStorage.getStore();
  const store =
    options.store ?? new ReplayCacheStore(options.cacheDir ?? run?.dir ?? ".spana/cache");
  const providerAdapter =
    options.executor || options.askFn
      ? undefined
      : createOpenAICompatibleAgentProvider(options.provider ?? run?.provider);

  const rawExecutor = options.executor ?? providerAdapter?.executor;
  const askFn = options.askFn ?? providerAdapter?.ask;

  let activeSecrets: Secrets | undefined;
  let exposedNames: string[] = [];

  // With secret names exposed, the model types `{{secret:NAME}}` and this app fills them in.
  const resolvingApp: PromiseApp = {
    ...options.app,
    inputText: (text) =>
      options.app.inputText(resolveSecretPlaceholders(text, exposedNames, activeSecrets)),
  };

  // Recordings store `{{secret:name}}`, never a raw value, plus the names replay may fill in.
  const secretAwareExecutor: AgentActExecutor | undefined = rawExecutor
    ? {
        async act(input) {
          const secrets = activeSecrets;
          const expose = exposedNames.length > 0;
          const result = await rawExecutor.act({
            ...input,
            app: expose ? resolvingApp : options.app,
            ...ifDefined(expose ? exposedNames : undefined, (value) => ({
              secretNames: value,
            })),
          });
          const actions = result.actions.map((a): RecordedAction => {
            if (a.kind !== "inputText" || !secrets) return a;
            const { text, masked } = maskSecrets(a.text, secrets, exposedNames);
            // A placeholder the model wrote counts only when the caller exposed the names.
            const written = expose
              ? [...a.text.matchAll(SECRET_PLACEHOLDER)].flatMap((m) => m[1] ?? [])
              : [];
            const secretRefs = [
              ...new Set([...masked, ...written.filter((name) => exposedNames.includes(name))]),
            ];
            return secretRefs.length > 0
              ? { kind: "inputText", text, secretRefs }
              : { kind: "inputText", text };
          });
          return {
            actions,
            cacheable:
              result.cacheable !== false &&
              (!secrets ||
                actions.every((a) => a.kind === "inputText" || !containsSecret(a, secrets))),
          };
        },
      }
    : undefined;

  const session = new ReplaySession({
    signal: run?.signal ?? options.signal,
    flowName: options.flowName,
    platform: options.platform,
    app: options.app,
    store,
    mode: resolveCacheMode(options.cacheMode, run?.mode),
    executor: secretAwareExecutor,
    resolveAction: (a) =>
      a.kind === "inputText"
        ? { ...a, text: resolveSecretPlaceholders(a.text, a.secretRefs ?? [], activeSecrets) }
        : a,
  });

  const verify = async (assertion: string) => {
    if (!askFn) {
      throw new Error(`agent.verify("${assertion}") requires an agent provider or askFn.`);
    }
    const screenSummary = await captureCompactScreenSummary(options.app);
    const rawResult = await askFn({
      kind: "verify",
      prompt: assertion,
      screenSummary,
    });
    const result = isRecord(rawResult) ? rawResult : undefined;
    const passed = Boolean(result?.["passed"]);
    const reason = asOptString(result?.["reason"]) ?? (passed ? "Verified" : "Assertion failed");
    if (!passed) {
      throw new Error(`agent.verify("${assertion}") failed: ${reason}`);
    }
    await session.verifyScreen("agent.assert");
    return { passed: true, reason };
  };

  async function extract<T>(instruction: string, schema?: Schema.Decoder<T>): Promise<T> {
    if (!askFn) {
      throw new Error(`agent.extract("${instruction}") requires an agent provider or askFn.`);
    }
    const screenSummary = await captureCompactScreenSummary(options.app);
    const raw = await askFn({ kind: "extract", prompt: instruction, screenSummary });
    return schema ? Schema.decodePromise(schema)(raw) : uncheckedCast<T>(raw);
  }

  return {
    async act(goal, opts) {
      if (activeSecrets) throw new Error("Await the previous agent.act() before starting another");
      activeSecrets = { ...generatedBindings(goal), ...opts?.secrets };
      exposedNames = opts?.exposeSecretNamesToModel ? Object.keys(opts.secrets ?? {}) : [];
      try {
        const bindings = activeSecrets;
        const outcome = await session.act(goal, (text) => maskSecrets(text, bindings).text);
        activeReplayCacheStorage.getStore()?.pending.add(session);
        return outcome;
      } finally {
        activeSecrets = undefined;
        exposedNames = [];
      }
    },

    verify,
    assert: verify,
    extract,

    markVerified(verifierName = "flow-assertion") {
      return session.markVerified(verifierName);
    },

    finalize(passed, error) {
      activeReplayCacheStorage.getStore()?.pending.delete(session);
      if (passed) session.discardPending();
      else session.markFailed(error);
    },

    getSummary() {
      return session.getSummary();
    },

    getOutcomes() {
      return session.getOutcomes();
    },
  };
}

export interface ExploreSessionResult {
  goal: string;
  actions: RecordedAction[];
  flowCode: string;
}

/**
 * Format recorded agent actions into a clean, deterministic TypeScript `.flow.ts` file
 * (used by `spana explore "<goal>"`).
 */
export function formatActionsAsFlowCode(flowName: string, actions: RecordedAction[]): string {
  const lines = actions.map((action) => {
    switch (action.kind) {
      case "tap":
        return `  await app.tap(${JSON.stringify(action.selector)});`;
      case "doubleTap":
        return `  await app.doubleTap(${JSON.stringify(action.selector)});`;
      case "longPress":
        return `  await app.longPress(${JSON.stringify(action.selector)});`;
      case "inputText":
        return `  await app.inputText(${JSON.stringify(action.text)});`;
      case "pressKey":
        return `  await app.pressKey(${JSON.stringify(action.key)});`;
      case "scroll":
        return `  await app.scroll(${JSON.stringify(action.direction)});`;
      case "scrollUntilVisible":
        return `  await app.scrollUntilVisible(${JSON.stringify(action.selector)});`;
      case "openLink":
        return `  await app.openLink(${JSON.stringify(action.url)});`;
      default:
        return "";
    }
  });
  const body = lines.length > 0 ? lines.join("\n") : "  // No actions recorded";
  return `import { flow } from "spana-test";\n\nexport default flow(${JSON.stringify(flowName)}, async ({ app }) => {\n${body}\n});\n`;
}

/**
 * Run an autonomous exploration session against a live `PromiseApp` and return both the
 * executed deterministic actions and a ready-to-commit `.flow.ts` source string.
 */
export async function runExploreSession(options: {
  goal: string;
  app: PromiseApp;
  flowName?: string;
  executor?: AgentActExecutor;
  provider?: AgentProviderConfig;
}): Promise<ExploreSessionResult> {
  const executor =
    options.executor ?? createOpenAICompatibleAgentProvider(options.provider).executor;
  const { actions } = await executor.act({ goal: options.goal, app: options.app });
  const flowName = options.flowName ?? options.goal.slice(0, 60);
  return {
    goal: options.goal,
    actions,
    flowCode: formatActionsAsFlowCode(flowName, actions),
  };
}
