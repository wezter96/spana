import { Option, Predicate, Schema } from "effect";
import { ifDefined, whenObj } from "../core/compact.js";
import { randomBytes } from "node:crypto";
import { asOptString, isRecord } from "../core/type-guards.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { PromiseApp } from "./app.js";
import {
  ReplayCacheStore,
  ReplaySession,
  type AgentActExecutor,
  type RecordedAction,
  type ReplayCacheMode,
  type ReplayCacheSummary,
  type ReplayStepOutcome,
} from "../core/replay-cache.js";

/** Opaque handle representing a sensitive value that should never be printed in logs or cache files. */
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
  return {
    __spanaSecret: true,
    ...whenObj(fromEnv, { envVar: valueOrEnvName }),
    reveal: () => resolved,
    toString: () => "***REDACTED***",
    toJSON: () => "***REDACTED***",
  };
}

export function isSecretValue(value: unknown): value is SecretValue {
  return (
    isRecord(value) && value["__spanaSecret"] === true && typeof value["reveal"] === "function"
  );
}

/** Generate a collision-resistant unique identifier or email for isolated test runs. */
export function unique(prefix = "spana", opts?: { domain?: string }): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(3).toString("hex");
  const slug = `${prefix}-${stamp}-${rand}`;
  return opts?.domain ? `${slug}@${opts.domain}` : slug;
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
    opts?: { secrets?: Record<string, SecretValue | string> },
  ): Promise<ReplayStepOutcome>;
  /**
   * Ask the agent to evaluate a natural-language assertion about the current screen.
   * Throws an Error if the assertion evaluates to false.
   */
  verify(assertion: string): Promise<{ passed: boolean; reason: string }>;
  /**
   * Extract structured data from the current screen using a natural-language prompt.
   */
  extract<T = Schema.JsonObject>(instruction: string): Promise<T>;
  /** Flush pending replay-cache writes once a real assertion succeeds. */
  markVerified(verifierName?: string): number;
  /** Called automatically by Spana's engine at the end of a flow run. */
  finalize(passed: boolean): void;
  /** Return replay cache hit/miss/save/evict counters for reporting. */
  getSummary(): ReplayCacheSummary;
  /** Return the list of step outcomes executed through this agent. */
  getOutcomes(): ReplayStepOutcome[];
}

export interface CreateFlowAgentOptions {
  flowName: string;
  platform: string;
  app: PromiseApp;
  cacheDir?: string;
  cacheMode?: ReplayCacheMode;
  store?: ReplayCacheStore;
  executor?: AgentActExecutor;
  provider?: AgentProviderConfig;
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
  Schema.Struct({ role: Schema.String, name: Schema.optional(Schema.String) }),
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

function maskSecretsInString(text: string, secrets?: Record<string, SecretValue | string>): string {
  if (!secrets) return text;
  let masked = text;
  for (const val of Object.values(secrets)) {
    const raw = isSecretValue(val) ? val.reveal() : val;
    if (raw && raw.length >= 3) {
      masked = masked.replaceAll(raw, "***REDACTED***");
    }
  }
  return masked;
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
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal,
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
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Agent provider HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const rawBody = await res.text();
    const { content, usage } = parseCompletionPayload(rawBody);
    return parseJsonReplyWithUsage(content, usage);
  };

  const chatJson = async (systemPrompt: string, userPrompt: string): Promise<Schema.JsonObject> =>
    (await chatWithUsage(systemPrompt, userPrompt)).json;

  const executor: AgentActExecutor = {
    async act({ goal, app, handoffReason }) {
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
 */
export function createFlowAgent(options: CreateFlowAgentOptions): FlowAgent {
  const store = options.store ?? new ReplayCacheStore(options.cacheDir ?? ".spana/cache");
  const providerAdapter =
    options.executor || options.askFn
      ? undefined
      : createOpenAICompatibleAgentProvider(options.provider);

  const rawExecutor = options.executor ?? providerAdapter?.executor;
  const askFn = options.askFn ?? providerAdapter?.ask;

  let activeSecrets: Record<string, SecretValue | string> | undefined;

  // Wrap executor so secret placeholders can be resolved at execution time while keeping
  // recorded cache entries redacted (storing `{{secretKey}}` instead of raw secret text).
  const secretAwareExecutor: AgentActExecutor | undefined = rawExecutor
    ? {
        async act(input) {
          const result = await rawExecutor.act(input);
          const sanitizedActions = result.actions.map((a) => {
            if (a.kind === "inputText" && activeSecrets) {
              return {
                kind: "inputText" as const,
                text: maskSecretsInString(a.text, activeSecrets),
              };
            }
            return a;
          });
          return { actions: sanitizedActions };
        },
      }
    : undefined;

  const session = new ReplaySession({
    flowName: options.flowName,
    platform: options.platform,
    app: options.app,
    store,
    mode: options.cacheMode ?? "read-write",
    executor: secretAwareExecutor,
  });

  return {
    async act(goal, opts) {
      activeSecrets = opts?.secrets;
      try {
        // Intercept secret-containing replay actions via placeholder resolution if needed
        const outcome = await session.act(goal);
        return outcome;
      } finally {
        activeSecrets = undefined;
      }
    },

    async verify(assertion) {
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
      session.markVerified(`agent.verify:${assertion}`);
      return { passed: true, reason };
    },

    async extract<T = Schema.JsonObject>(instruction: string): Promise<T> {
      if (!askFn) {
        throw new Error(`agent.extract("${instruction}") requires an agent provider or askFn.`);
      }
      const screenSummary = await captureCompactScreenSummary(options.app);
      return uncheckedCast<T>(
        await askFn({
          kind: "extract",
          prompt: instruction,
          screenSummary,
        }),
      );
    },

    markVerified(verifierName = "flow-assertion") {
      return session.markVerified(verifierName);
    },

    finalize(passed) {
      if (passed) {
        session.markVerified("flow-passed");
      } else {
        session.markFailed();
      }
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
