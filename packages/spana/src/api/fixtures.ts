import { ifDefined, optionalItems } from "../core/compact.js";
import type { DomClearStorageOptions, DomStorageEntries } from "../channels/dom-channel.js";
import type {
  VirtualAuthenticatorOptions,
  VirtualCredential,
  VirtualCredentialInput,
} from "../drivers/raw-driver.js";
import type { FlowConfig, FlowContext, FlowDefinition } from "./flow.js";
import type { PromiseApp } from "./app.js";
import { createRequestContext, type RequestContextCookieBridge } from "./request-context.js";

/**
 * Declarative named setup state (e.g. `"admin"`, `"authenticated"`, `"seeded-cart"`).
 * Automatically uses `spana-bridge` storage injection on mobile/desktop/bridge-web
 * and Playwright `loadAuthState` / `evaluate` on web.
 */
export interface NamedSetupDefinition<T extends string = string, R extends string = string> {
  name: string;
  /** Clear storage before restoring state (default: true). */
  clearBefore?: boolean | DomClearStorageOptions;
  /** Storage entries injected via `app.setStorage(...)` (localStorage/sessionStorage/cookies/Preferences). */
  storage?: DomStorageEntries;
  /** Optional Playwright storageState JSON file path for web runs. */
  storageStatePath?: string;
  /** Optional URL/route to navigate to after injecting state (or `reload` when omitted and storage was injected). */
  navigateTo?: R;
  /** Whether to reload the WebView/page after injecting storage when `navigateTo` is omitted (default: true). */
  reloadAfterStorage?: boolean;
  /** Optional custom setup hook for seeding API state or performing extra actions. */
  run?: (ctx: FlowContext<T, R>) => Promise<void>;
}

/** Define a reusable named setup state for `{ session: "<name>" }` flows. */
export function defineSetup<T extends string = string, R extends string = string>(
  name: string,
  config: Omit<NamedSetupDefinition<T, R>, "name">,
): NamedSetupDefinition<T, R> {
  return { name, ...config };
}

async function clearSetupStorage<T extends string, R extends string>(
  setup: NamedSetupDefinition<T, R>,
  ctx: FlowContext<T, R>,
): Promise<void> {
  const clearOpts = typeof setup.clearBefore === "object" ? setup.clearBefore : undefined;
  try {
    await ctx.app.clearStorage(clearOpts);
  } catch {
    // Fallback for plain web without spana-bridge
    if (ctx.platform === "web") {
      await ctx.app.evaluate("localStorage.clear(); sessionStorage.clear();");
    }
  }
}

async function injectSetupStorage<T extends string, R extends string>(
  setup: NamedSetupDefinition<T, R>,
  storage: DomStorageEntries,
  ctx: FlowContext<T, R>,
): Promise<void> {
  try {
    await ctx.app.setStorage(storage);
  } catch {
    // Fallback for web without spana-bridge
    if (ctx.platform === "web") {
      const serialized = JSON.stringify(storage);
      await ctx.app.evaluate(
        `(() => { const entries = ${serialized}; if (entries.localStorage) { for (const [k, v] of Object.entries(entries.localStorage)) localStorage.setItem(k, v); } if (entries.sessionStorage) { for (const [k, v] of Object.entries(entries.sessionStorage)) sessionStorage.setItem(k, v); } })()`,
      );
      return;
    }
    throw new Error(
      `Named setup "${setup.name}" requires spana-bridge or a DOM channel to inject storage on ${ctx.platform}.`,
    );
  }
}

async function reloadAfterSetupStorage<T extends string, R extends string>(
  ctx: FlowContext<T, R>,
): Promise<void> {
  try {
    await ctx.app.resetFast();
  } catch {
    if (ctx.platform === "web") {
      await ctx.app.evaluate("window.location.reload();");
    }
  }
}

/** Apply a named setup state to the active `FlowContext`. */
export async function applyNamedSetup<T extends string = string, R extends string = string>(
  setup: NamedSetupDefinition<T, R>,
  ctx: FlowContext<T, R>,
): Promise<void> {
  if (setup.storageStatePath && ctx.platform === "web") {
    await ctx.app.loadAuthState(setup.storageStatePath);
  }

  if (setup.storage) {
    if (setup.clearBefore !== false) {
      await clearSetupStorage(setup, ctx);
    }
    await injectSetupStorage(setup, setup.storage, ctx);
    if (setup.navigateTo) {
      await ctx.app.openLink(setup.navigateTo);
    } else if (setup.reloadAfterStorage !== false) {
      await reloadAfterSetupStorage(ctx);
    }
  } else if (setup.navigateTo) {
    await ctx.app.openLink(setup.navigateTo);
  }

  if (setup.run) {
    await setup.run(ctx);
  }
}

// ── Composable Lazy Fixtures ────────────────────────────────────────────────

export type FixtureFn<
  Value,
  Deps extends Record<string, unknown>,
  T extends string = string,
  R extends string = string,
> = (ctx: FlowContext<T, R> & Deps, use: (value: Value) => Promise<void>) => Promise<void>;

export type FixtureDefinition<
  Value,
  Deps extends Record<string, unknown>,
  T extends string = string,
  R extends string = string,
> =
  | FixtureFn<Value, Deps, T, R>
  | {
      setup: FixtureFn<Value, Deps, T, R>;
      /** When true, always runs for every flow even if not destructured. */
      auto?: boolean;
      /** Explicit fixture dependency names (optional — also inferred from parameter destructuring). */
      deps?: Array<keyof Deps & string>;
    };

export type FixtureMap<
  Fixtures extends Record<string, unknown>,
  T extends string = string,
  R extends string = string,
> = {
  [K in keyof Fixtures]: FixtureDefinition<Fixtures[K], Omit<Fixtures, K>, T, R>;
};

export interface ExtendedFlowConfig<
  R extends string = string,
  SessionName extends string = string,
> extends FlowConfig<R> {
  /** Optional named setup state applied before any lazy fixtures run. */
  session?: SessionName;
  /** Optional explicit fixture names to activate (in addition to destructured params). */
  uses?: string[];
}

function extractFirstDestructuredBlock(src: string): string | null {
  const openParen = src.indexOf("(");
  if (openParen < 0) return null;

  let i = openParen + 1;
  while (i < src.length && /\s/.test(src.charAt(i))) i++;
  if (src[i] !== "{") return null;

  let depth = 0;
  const start = i + 1;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i);
    }
  }
  return null;
}

function splitTopLevelCommas(inner: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let nested = 0;
  for (const ch of inner) {
    if (ch === "{" || ch === "[" || ch === "(") nested++;
    else if (ch === "}" || ch === "]" || ch === ")") nested--;
    else if (ch === "," && nested === 0) {
      tokens.push(token);
      token = "";
      continue;
    }
    token += ch;
  }
  tokens.push(token);
  return tokens;
}

/**
 * Extract top-level destructured parameter names from the first argument of a function:
 *   `async ({ app, project, task: t }) => ...` -> `["app", "project", "task"]`
 */
export function extractDestructuredParamNames(fn: (...args: never[]) => unknown): string[] {
  const inner = extractFirstDestructuredBlock(fn.toString().trim());
  if (inner === null) return [];
  const names: string[] = [];
  for (const token of splitTopLevelCommas(inner)) {
    const parsed = parseDestructuredKey(token);
    if (parsed) names.push(parsed);
  }
  return names;
}

function parseDestructuredKey(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.startsWith("...")) return null;
  // Strip default value (`foo = 1`) and alias (`foo: bar`)
  const keyMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
  return keyMatch?.[1] ?? null;
}

interface NormalizedFixture<
  Fixtures extends Record<string, unknown>,
  T extends string,
  R extends string,
> {
  name: string;
  setup: (
    ctx: FlowContext<T, R> & Fixtures,
    use: (value: Fixtures[keyof Fixtures]) => Promise<void>,
  ) => Promise<void>;
  auto: boolean;
  deps: string[];
}

interface FixtureExecutionState {
  useCalled: boolean;
  hasFlowError: boolean;
  flowError: unknown;
}

export interface CreateFixturesOptions<
  Fixtures extends Record<string, unknown>,
  SessionName extends string = string,
  T extends string = string,
  R extends string = string,
> {
  fixtures?: FixtureMap<Fixtures, T, R>;
  setups?: Record<SessionName, NamedSetupDefinition<T, R>>;
}

/**
 * Create a `flow()` builder enhanced with lazy composable fixtures and named
 * setup states (`{ session: "admin" }`), inspired by Playwright and `e2e`.
 *
 * - Fixtures only run when destructured by the flow (or marked `{ auto: true }`).
 * - Fixtures can depend on other fixtures; cycles are detected immediately.
 * - Teardown runs in strict reverse (LIFO) order even when the flow throws.
 */
export function createFlowWithFixtures<
  Fixtures extends Record<string, unknown> = Record<string, never>,
  SessionName extends string = string,
  T extends string = string,
  R extends string = string,
>(options: CreateFixturesOptions<Fixtures, SessionName, T, R>) {
  const fixtureMap = new Map<string, NormalizedFixture<Fixtures, T, R>>();
  const setups = new Map<string, NamedSetupDefinition<T, R>>(Object.entries(options.setups ?? {}));

  function registerFixture<K extends keyof Fixtures & string>(
    name: K,
    def: FixtureDefinition<Fixtures[K], Omit<Fixtures, K>, T, R>,
  ): void {
    const fn = typeof def === "function" ? def : def.setup;
    const auto = typeof def === "function" ? false : Boolean(def.auto);
    const explicitDeps = typeof def === "function" ? undefined : def.deps;
    const inferredDeps = explicitDeps ?? extractDestructuredParamNames(fn);
    fixtureMap.set(name, {
      name,
      setup: (ctx, use) => fn(ctx, (val) => use(val)),
      auto,
      deps: inferredDeps,
    });
  }

  if (options.fixtures) {
    const fixtures = options.fixtures;
    for (const name in fixtures) {
      if (!Object.prototype.hasOwnProperty.call(fixtures, name)) continue;
      registerFixture(name, fixtures[name]);
    }
  }

  function resolveFixtureOrder(requested: string[]): NormalizedFixture<Fixtures, T, R>[] {
    const ordered: NormalizedFixture<Fixtures, T, R>[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (name: string) => {
      if (visited.has(name)) return;
      const fix = fixtureMap.get(name);
      if (!fix) return;
      if (visiting.has(name)) {
        throw new Error(`Circular fixture dependency detected involving "${name}"`);
      }
      visiting.add(name);
      for (const dep of fix.deps) {
        if (fixtureMap.has(dep)) {
          visit(dep);
        }
      }
      visiting.delete(name);
      visited.add(name);
      ordered.push(fix);
    };

    // Always run `auto: true` fixtures first
    for (const fix of fixtureMap.values()) {
      if (fix.auto) visit(fix.name);
    }
    for (const name of requested) {
      visit(name);
    }
    return ordered;
  }

  function extendedFlow(
    name: string,
    fn: (ctx: FlowContext<T, R> & Fixtures) => Promise<void>,
  ): FlowDefinition<T, R>;
  function extendedFlow(
    name: string,
    config: ExtendedFlowConfig<R, SessionName>,
    fn: (ctx: FlowContext<T, R> & Fixtures) => Promise<void>,
  ): FlowDefinition<T, R>;
  function extendedFlow(
    name: string,
    configOrFn:
      | ExtendedFlowConfig<R, SessionName>
      | ((ctx: FlowContext<T, R> & Fixtures) => Promise<void>),
    maybeFn?: (ctx: FlowContext<T, R> & Fixtures) => Promise<void>,
  ): FlowDefinition<T, R> {
    const isFnOnly = typeof configOrFn === "function";
    const extConfig: ExtendedFlowConfig<R, SessionName> = isFnOnly ? {} : configOrFn;
    const userFn = isFnOnly ? configOrFn : maybeFn;
    if (!userFn) {
      throw new Error(`Flow "${name}" requires a flow function.`);
    }

    const requestedNames = [
      ...optionalItems(extConfig.uses),
      ...extractDestructuredParamNames(userFn).filter((n) => fixtureMap.has(n)),
    ];

    const wrappedFn = async (baseCtx: FlowContext<T, R>): Promise<void> => {
      // 1. Restore named session setup before fixtures run
      if (extConfig.session) {
        const setup = setups.get(extConfig.session);
        if (!setup) {
          throw new Error(
            `Unknown setup session "${extConfig.session}". Registered setups: ${
              [...setups.keys()].join(", ") || "(none)"
            }`,
          );
        }
        await applyNamedSetup(setup, baseCtx);
      }

      // 2. Resolve lazy fixture graph & run nested setup -> use -> LIFO teardown
      const orderedFixtures = resolveFixtureOrder(requestedNames);
      const extras: Partial<Fixtures> = {};
      const mergedCtx: FlowContext<T, R> & Partial<Fixtures> = Object.assign(extras, baseCtx);

      const hasResolvedFixtures = (
        ctx: FlowContext<T, R> & Partial<Fixtures>,
        requiredNames: readonly string[],
      ): ctx is FlowContext<T, R> & Fixtures =>
        requiredNames.every((reqName) => Object.prototype.hasOwnProperty.call(ctx, reqName));

      const runChain = async (idx: number): Promise<void> => {
        const fix = orderedFixtures[idx];
        if (!fix) {
          if (
            !hasResolvedFixtures(
              mergedCtx,
              orderedFixtures.map((f) => f.name),
            )
          ) {
            throw new Error("Fixture context is missing one or more resolved fixtures.");
          }
          await userFn(mergedCtx);
          return;
        }
        const requiredDeps = fix.deps.filter((dep) => fixtureMap.has(dep));
        if (!hasResolvedFixtures(mergedCtx, requiredDeps)) {
          throw new Error(`Fixture "${fix.name}" is missing one or more resolved dependencies.`);
        }
        const state: FixtureExecutionState = {
          useCalled: false,
          hasFlowError: false,
          flowError: undefined,
        };

        await fix.setup(mergedCtx, async (val) => {
          state.useCalled = true;
          Object.assign(mergedCtx, { [fix.name]: val });
          try {
            await runChain(idx + 1);
          } catch (err) {
            state.flowError = err;
            state.hasFlowError = true;
          }
        });

        if (!state.useCalled) {
          throw new Error(`Fixture "${fix.name}" finished without calling use(value).`);
        }
        if (state.hasFlowError) {
          throw state.flowError;
        }
      };

      await runChain(0);
    };

    const { session: _session, uses: _uses, ...baseFlowConfig } = extConfig;
    return {
      name,
      config: baseFlowConfig,
      fn: wrappedFn,
    };
  }

  return extendedFlow;
}

// ── First-Class API Setup Client & Per-Persona Auth Cache ───────────────────

export interface ApiClientOptions {
  /** Base URL for API/test-control endpoints (e.g. `"http://localhost:3000/api"`). */
  baseUrl: string;
  /** Default headers attached to every request (e.g. `{ Authorization: "Bearer ..." }`). */
  headers?: Record<string, string>;
  /** Optional custom fetch implementation for testing. */
  fetchFn?: typeof fetch;
  /**
   * When used inside `createApiFixture`, automatically share cookies with the active browser
   * context via `request-context.ts` (default: `true` when `ctx.app` is present).
   */
  shareBrowserAuth?: boolean;
}

export interface ApiClientRequestOptions {
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
}

export interface ApiClientResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
}

export interface ApiClient {
  get<T = unknown>(path: string, opts?: ApiClientRequestOptions): Promise<ApiClientResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    opts?: ApiClientRequestOptions,
  ): Promise<ApiClientResponse<T>>;
  put<T = unknown>(
    path: string,
    body?: unknown,
    opts?: ApiClientRequestOptions,
  ): Promise<ApiClientResponse<T>>;
  patch<T = unknown>(
    path: string,
    body?: unknown,
    opts?: ApiClientRequestOptions,
  ): Promise<ApiClientResponse<T>>;
  delete<T = unknown>(path: string, opts?: ApiClientRequestOptions): Promise<ApiClientResponse<T>>;
  /** Register an automatic teardown callback (runs in strict LIFO order on `cleanup()`). */
  onCleanup(fn: () => Promise<void> | void): void;
  /** Run all registered cleanup callbacks in reverse (LIFO) order and clear the queue. */
  cleanup(): Promise<void>;
}

/**
 * First-class HTTP client for seeding and tearing down test data via API/test-control
 * endpoints inside Spana flows and lazy fixtures (far faster than UI setup).
 * Backed by `createRequestContext()` so cookies are automatically shared with the browser when
 * `cookieBridge` is supplied (as in `createApiFixture`).
 */
export function createApiClient(
  options: ApiClientOptions,
  cookieBridge?: RequestContextCookieBridge,
): ApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const requestCtx = createRequestContext({
    baseURL: `${baseUrl}/`,
    ...(options.headers ? { extraHTTPHeaders: options.headers } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(cookieBridge ? { cookieBridge } : {}),
  });
  const cleanups: Array<() => Promise<void> | void> = [];

  const resolveEndpoint = (path: string): string =>
    path.startsWith("http://") || path.startsWith("https://")
      ? path
      : `${baseUrl}/${path.replace(/^\/+/, "")}`;

  const request = async <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiClientRequestOptions,
  ): Promise<ApiClientResponse<T>> => {
    const res = await requestCtx.fetch<T>(resolveEndpoint(path), {
      method,
      ...(opts?.headers ? { headers: opts.headers } : {}),
      ...(opts?.query ? { params: opts.query } : {}),
      ...(body !== undefined ? { data: body } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    const headers = new Headers();
    for (const entry of res.headersArray()) {
      headers.append(entry.name, entry.value);
    }

    return {
      status: res.status,
      ok: res.ok,
      headers,
      data: res.data,
    };
  };

  return {
    get: <T = unknown>(path: string, opts?: ApiClientRequestOptions) =>
      request<T>("GET", path, undefined, opts),
    post: <T = unknown>(path: string, body?: unknown, opts?: ApiClientRequestOptions) =>
      request<T>("POST", path, body, opts),
    put: <T = unknown>(path: string, body?: unknown, opts?: ApiClientRequestOptions) =>
      request<T>("PUT", path, body, opts),
    patch: <T = unknown>(path: string, body?: unknown, opts?: ApiClientRequestOptions) =>
      request<T>("PATCH", path, body, opts),
    delete: <T = unknown>(path: string, opts?: ApiClientRequestOptions) =>
      request<T>("DELETE", path, undefined, opts),
    onCleanup: (fn) => {
      cleanups.push(fn);
    },
    cleanup: async () => {
      const pending = cleanups.splice(0, cleanups.length).toReversed();
      const errors: unknown[] = [];
      await pending.reduce<Promise<void>>(async (chain, fn) => {
        await chain;
        try {
          await fn();
        } catch (err) {
          errors.push(err);
        }
      }, Promise.resolve());
      await requestCtx.dispose();
      if (errors.length > 0) {
        throw errors[0];
      }
    },
  };
}

/**
 * Convenience lazy fixture builder for `createFlowWithFixtures`:
 * provides a fresh `ApiClient` to each flow and automatically executes all
 * `api.onCleanup(...)` hooks in LIFO order even when the flow throws.
 *
 * By default (`shareBrowserAuth !== false`), shares cookies with `ctx.app`'s live browser
 * context using the `request-context.ts` cookie jar engine.
 */
export function createApiFixture<
  Deps extends Record<string, unknown> = Record<string, never>,
  T extends string = string,
  R extends string = string,
>(
  options: ApiClientOptions | ((ctx: FlowContext<T, R> & Deps) => ApiClientOptions),
): FixtureFn<ApiClient, Deps, T, R> {
  return async (ctx, use) => {
    const resolved = typeof options === "function" ? options(ctx) : options;
    const shareAuth = resolved.shareBrowserAuth ?? true;
    const cookieBridge: RequestContextCookieBridge | undefined =
      shareAuth && ctx.app
        ? {
            getCookies: (urls) => ctx.app.getCookies(urls),
            setCookies: (cookies) => ctx.app.setCookies(cookies),
            getCurrentUrl: () => ctx.app.url(),
          }
        : undefined;
    const api = createApiClient(resolved, cookieBridge);
    try {
      await use(api);
    } finally {
      await api.cleanup();
    }
  };
}

export interface PersonaDefinition<T extends string = string, R extends string = string> {
  name: string;
  /** Sign in once (via API, virtual passkey, or UI) and return storage entries, storageStatePath, or virtualCredentials. */
  signIn: (ctx: FlowContext<T, R>) => Promise<{
    storage?: DomStorageEntries;
    storageStatePath?: string;
    virtualCredentials?: VirtualCredential[];
  } | void>;
  /** Optional cache key discriminator (e.g. base URL or tenant ID). */
  cacheKey?: string;
  /** Optional route to navigate to after restoring cached auth state. */
  navigateTo?: R;
  /** Automatically capture active WebAuthn virtual credentials after `signIn` and re-import into fresh contexts (default: true). */
  captureVirtualCredentials?: boolean;
  /** Options used when re-enabling the virtual authenticator on cache hits. */
  authenticatorOptions?: VirtualAuthenticatorOptions;
}

/** Define a reusable authenticated persona for `PersonaAuthCache`. */
export function definePersona<T extends string = string, R extends string = string>(
  name: string,
  config: Omit<PersonaDefinition<T, R>, "name">,
): PersonaDefinition<T, R> {
  return { name, ...config };
}

export interface CachedPersonaState {
  storage?: DomStorageEntries;
  storageStatePath?: string;
  virtualCredentials?: VirtualCredential[];
  cachedAt: number;
}

function toImportableCredentials(creds: VirtualCredential[] | undefined): VirtualCredentialInput[] {
  if (!creds) return [];
  return creds.flatMap((c) => {
    if (typeof c.privateKey !== "string" || c.privateKey.length === 0) return [];
    const input: VirtualCredentialInput = {
      credentialId: c.credentialId,
      isResidentCredential: c.isResidentCredential,
      privateKey: c.privateKey,
      signCount: c.signCount,
    };
    if (c.rpId !== undefined) input.rpId = c.rpId;
    if (c.userHandle !== undefined) input.userHandle = c.userHandle;
    if (c.userName !== undefined) input.userName = c.userName;
    return [input];
  });
}

/**
 * Per-persona WebAuthn virtual passkey store that survives fresh browser contexts.
 * Save credentials after registering once (`store.save("alice", await app.getVirtualCredentials())`)
 * and restore them into any fresh context (`await store.restore("alice", app)`).
 */
export class VirtualCredentialStore {
  private readonly store = new Map<string, VirtualCredentialInput[]>();

  save(persona: string, credentials: VirtualCredential[]): void {
    const importable = toImportableCredentials(credentials);
    if (importable.length > 0) {
      this.store.set(persona, importable);
    }
  }

  get(persona: string): VirtualCredentialInput[] {
    return [...optionalItems(this.store.get(persona))];
  }

  has(persona: string): boolean {
    return (this.store.get(persona)?.length ?? 0) > 0;
  }

  clear(persona?: string): void {
    if (!persona) {
      this.store.clear();
      return;
    }
    this.store.delete(persona);
  }

  async restore(
    persona: string,
    app: Pick<PromiseApp, "enableVirtualAuthenticator" | "addVirtualCredential">,
    opts?: VirtualAuthenticatorOptions,
  ): Promise<number> {
    const creds = this.store.get(persona);
    if (!creds || creds.length === 0) return 0;
    const authId = await app.enableVirtualAuthenticator(opts);
    await Promise.all(creds.map((cred) => app.addVirtualCredential(cred, authId)));
    return creds.length;
  }
}

/**
 * In-memory per-persona auth state cache (single-flight safe across parallel workers).
 * Signs a persona in ONCE (including passkey / WebAuthn flows), caches its auth state
 * AND virtual passkey credentials, and restores them in milliseconds across fresh contexts.
 */
export class PersonaAuthCache {
  private readonly cache = new Map<string, CachedPersonaState>();
  private readonly inflight = new Map<string, Promise<CachedPersonaState>>();
  readonly credentials = new VirtualCredentialStore();

  private keyFor(persona: Pick<PersonaDefinition, "name" | "cacheKey">): string {
    return `${persona.name}::${persona.cacheKey ?? "default"}`;
  }

  get(name: string, cacheKey = "default"): CachedPersonaState | undefined {
    return this.cache.get(`${name}::${cacheKey}`);
  }

  invalidate(name?: string, cacheKey = "default"): void {
    if (!name) {
      this.cache.clear();
      this.credentials.clear();
      return;
    }
    this.cache.delete(`${name}::${cacheKey}`);
    this.credentials.clear(`${name}::${cacheKey}`);
  }

  /**
   * Ensure `persona` is authenticated in `ctx`. On cache miss, executes `persona.signIn(ctx)`
   * once (coalescing concurrent callers); on cache hit, restores cookies/storageState and
   * imports any stored WebAuthn virtual passkeys directly into the fresh context.
   */
  async authenticate<T extends string = string, R extends string = string>(
    persona: PersonaDefinition<T, R>,
    ctx: FlowContext<T, R>,
  ): Promise<CachedPersonaState> {
    const key = this.keyFor(persona);
    const app = ctx.app;
    let state = this.cache.get(key);
    let wasMiss = false;

    if (!state) {
      wasMiss = true;
      let pending = this.inflight.get(key);
      if (!pending) {
        pending = (async () => {
          const produced = (await persona.signIn(ctx)) ?? {};
          let virtualCredentials = produced.virtualCredentials;
          if (
            !virtualCredentials &&
            persona.captureVirtualCredentials !== false &&
            ctx.platform === "web"
          ) {
            try {
              const captured = await app.getVirtualCredentials();
              if (captured.length > 0) {
                virtualCredentials = captured;
              }
            } catch {
              // No virtual authenticator active on this signIn — totally fine
            }
          }
          if (virtualCredentials && virtualCredentials.length > 0) {
            this.credentials.save(key, virtualCredentials);
          }
          const entry: CachedPersonaState = {
            ...ifDefined(produced.storage, (value) => ({ storage: value })),
            ...ifDefined(produced.storageStatePath, (value) => ({ storageStatePath: value })),
            ...ifDefined(virtualCredentials, (value) => ({ virtualCredentials: value })),
            cachedAt: Date.now(),
          };
          this.cache.set(key, entry);
          return entry;
        })().finally(() => {
          this.inflight.delete(key);
        });
        this.inflight.set(key, pending);
      }
      state = await pending;
    }

    if (!wasMiss) {
      if (state.storageStatePath && ctx.platform === "web") {
        await app.loadAuthState(state.storageStatePath);
      }
      if (state.storage) {
        await app.setStorage(state.storage);
      }
      if (ctx.platform === "web" && this.credentials.has(key)) {
        await this.credentials.restore(key, app, persona.authenticatorOptions);
      }
    }
    if (persona.navigateTo) {
      await app.openLink(persona.navigateTo);
    }
    return state;
  }
}
