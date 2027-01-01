import { createBrowserLogs } from "./browser-logs.js";
import { ifDefined, ifTruthy, optionalItems, whenItemsLazy, whenObj } from "../core/compact.js";
import { INSTANT_ANIMATIONS_INIT_SCRIPT } from "./instant-animations.js";
import { PAGE_NATIVE, UNINSTALL_CLOCK_SNIPPET } from "./virtual-clock.js";
import { WEB_PERF_INIT_SCRIPT } from "../diagnostics/web-perf.js";
import { resourceBlockPatterns } from "./resource-block.js";
import { mkdtempSync, rmSync } from "node:fs";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Predicate, Schema } from "effect";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { DriverError, formatError } from "../errors.js";
import { asOptString, isRecord } from "../core/type-guards.js";
import { firstEvent } from "../channels/first-event.js";
import { resolveNetworkConditions } from "./network-profiles.js";
import type { Selector } from "../schemas/selector.js";
import type {
  BrowserCookie,
  BrowserDialogHandler,
  BrowserDialogInfo,
  BrowserDownloadInfo,
  BrowserEmulationOptions,
  BrowserMockResponse,
  BrowserRequestInfo,
  BrowserResponseInfo,
  BrowserRoute,
  BrowserRouteHandler,
  BrowserRouteMatcher,
  CdpSessionHandle,
  HttpCredentials,
  NetworkConditions,
  RawDriverService,
  UploadFileInput,
  VirtualAuthenticatorOptions,
  VirtualCredential,
  VirtualCredentialInput,
} from "./raw-driver.js";
import {
  CdpDomChannel,
  INJECTED_RUNTIME_PARAMS,
  type CdpJsonObject,
  type CdpJsonValue,
} from "../channels/cdp-client.js";
import { navigateWithStallRecovery } from "./cdp-navigate.js";
import {
  buildDomAriaSnapshotScript,
  buildDomFindUploadTargetScript,
  serializeEvaluateArg,
  SPANA_INJECTED_RUNTIME_SCRIPT,
} from "../channels/dom-channel.js";
import {
  isWasmTrapError,
  SPANA_WASM_HOOK_SCRIPT,
  type WasmMetrics,
  type WasmTrap,
} from "./wasm-utils.js";
import { handledByLaterAwait, ignoreBestEffortFailure } from "../core/rejections.js";
import type { CdpHarRecorder } from "../channels/cdp-har.js";
import {
  WARM_DOCUMENT_PATH,
  buildWarmDocument,
  cacheableLifetimeMs,
  isCacheableRequest,
  lowerHeaders,
  type WarmResourceType,
} from "./cdp-static-cache.js";
import {
  buildDirectChromiumLaunchArgs as buildDirectChromiumLaunchArgsImpl,
  fetchBrowserWsUrl,
  type DirectChromiumLaunchArgsOptions,
} from "./cdp-browser-launch.js";
import {
  CDP_DUMP_HIERARCHY_SCRIPT,
  HISTORY_SETTLE_SCRIPT,
  buildAcceptLanguage,
  buildCorsPreflightHeaders,
  buildEmulationMediaFeatures,
  buildFulfillRequestHeaders,
  cdpErrorReason,
  isDirectNavigationUrl,
  isWarmResourceType,
  mapPermissionToCdpDescriptor,
  mapPermissionToCdpGrantNames,
  matchUrl,
  modifierBitForName,
  normalizeCdpHeaders,
  normalizeMediaFeatureValue,
  parseCdpKeyDescriptor,
  parseFetchResponseHeaders,
  parseHttpOrigin,
  parseJsonOrNull,
  resolveActiveMouseButton,
  resolveAgainstBaseUrl,
  resolveInitialDriverConfig,
  resolveMouseInputArgs,
  stringMatcherToCdpUrlPattern,
  type LightweightCdpDriverOptions,
} from "./cdp-browser-utils.js";

export {
  launchDirectCdpBrowser,
  resolveDirectCdpExecutable,
  type DirectCdpBrowserHandle,
  type DirectCdpBrowserLaunchOptions,
} from "./cdp-browser-launch.js";
export type { DirectChromiumLaunchArgsOptions };
export function buildDirectChromiumLaunchArgs(options: DirectChromiumLaunchArgsOptions): string[] {
  return buildDirectChromiumLaunchArgsImpl(options);
}
export {
  cdpErrorReason,
  mapPermissionToCdpDescriptor,
  mapPermissionToCdpGrantName,
  mapPermissionToCdpGrantNames,
  type LightweightCdpDriverOptions,
} from "./cdp-browser-utils.js";

interface CdpTabEntry {
  tabId: string;
  targetId: string;
  sessionId: string;
  authenticatorId?: string | undefined;
}

interface CdpContextSlot {
  browserContextId: string;
  targetId: string;
  sessionId: string;
  authenticatorId?: string | undefined;
  tabs: CdpTabEntry[];
}

interface CdpRouteRule {
  kind: "mock" | "block" | "handler";
  matcher: BrowserRouteMatcher;
  response?: BrowserMockResponse;
  handler?: BrowserRouteHandler;
}

/**
 * Empties the page's OPFS. With the injected runtime's `getDirectory` hook in place, only when the
 * page called it; without the hook (no injected runtime) always, as nothing tracks use.
 */
const OPFS_WIPE_SNIPPET = `try {
  const opfsMaybeUsed = window.__spanaOpfsUsed || !(navigator.storage && navigator.storage.__spanaOpfsHooked);
  if (opfsMaybeUsed && navigator.storage && typeof navigator.storage.getDirectory === "function") {
    const root = await navigator.storage.getDirectory();
    if (root && typeof root.entries === "function") {
      for await (const [name] of root.entries()) {
        await root.removeEntry(name, { recursive: true }).catch(() => {});
      }
    }
  }
} catch {}`;

export const UPLOAD_ATTACH_TIMEOUT_MS = 30_000;
/** How long uploadFile() waits for a clicked non-input target to open a file chooser. */
export const FILE_CHOOSER_TIMEOUT_MS = 2_000;

const CdpJsonFromString = Schema.fromJsonString(Schema.Json);

const ParsedStorageStateSchema = Schema.fromJsonString(
  Schema.Struct({
    cookies: Schema.optional(Schema.Array(Schema.JsonObject)),
    origins: Schema.optional(
      Schema.Array(
        Schema.Struct({
          origin: Schema.String,
          localStorage: Schema.optional(
            Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
          ),
        }),
      ),
    ),
  }),
);

type ParsedStorageState = Schema.Schema.Type<typeof ParsedStorageStateSchema>;

const BindingCalledPayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    args: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
);

interface FetchEnableParams {
  readonly patterns: ReadonlyArray<{ readonly urlPattern: string }>;
  readonly handleAuthRequests?: boolean;
}

type ExposedBrowserFunction = NonNullable<
  Parameters<NonNullable<RawDriverService["exposeFunction"]>>[1]
>;

function recordScriptId(
  map: Map<string | null, string[]>,
  sessionId: string | null,
  res: CdpJsonValue,
): void {
  const id = isRecord(res) ? res["identifier"] : undefined;
  if (typeof id === "string" && id.length > 0) {
    const list = map.get(sessionId) ?? [];
    list.push(id);
    map.set(sessionId, list);
  }
}

interface VoidDeferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function noopVoid(): void {}

function createVoidDeferred(): VoidDeferred {
  let resolveFn: () => void = noopVoid;
  const promise = new Promise<void>((r) => {
    resolveFn = r;
  });
  return { promise, resolve: resolveFn };
}

function toDialogType(value: string | undefined): BrowserDialogInfo["type"] {
  if (value === "confirm" || value === "prompt" || value === "beforeunload") {
    return value;
  }
  return "alert";
}

/**
 * Text for one `Runtime.consoleAPICalled` argument. Objects arrive as a description ("Object",
 * "Array(2)") plus a preview, so print the preview the way DevTools does.
 */
export function formatConsoleArg(arg: unknown): string {
  if (!isRecord(arg)) return "";
  const value = arg["value"];
  if (value !== undefined) return typeof value === "string" ? value : JSON.stringify(value);
  const preview = arg["preview"];
  if (isRecord(preview) && Array.isArray(preview["properties"])) {
    const isArray = preview["subtype"] === "array";
    const parts = preview["properties"].filter(isRecord).map((p) => {
      const raw = asOptString(p["value"]) ?? "";
      const shown = p["type"] === "string" ? JSON.stringify(raw) : raw;
      return isArray ? shown : `${String(p["name"])}: ${shown}`;
    });
    if (preview["overflow"] === true) parts.push("…");
    return isArray ? `[${parts.join(", ")}]` : `{${parts.join(", ")}}`;
  }
  return asOptString(arg["unserializableValue"]) ?? asOptString(arg["description"]) ?? "";
}

function buildRequestInfo(
  req: {
    readonly url: string;
    readonly method?: string;
    readonly headers?: CdpJsonValue;
    readonly postData?: CdpJsonValue;
  },
  resourceType: string | undefined,
): BrowserRequestInfo {
  const postDataStr = typeof req.postData === "string" ? req.postData : null;
  return {
    url: req.url,
    method: req.method ?? "GET",
    headers: normalizeCdpHeaders(req.headers),
    ...ifDefined(
      typeof resourceType === "string" ? resourceType.toLowerCase() : undefined,
      (value) => ({ resourceType: value }),
    ),
    postData: () => postDataStr,
    postDataJSON: () => uncheckedCast(parseJsonOrNull(postDataStr)),
  };
}

function makeHarRequestKey(sid: string | undefined, reqId: string): string {
  return `${sid ?? ""}:${reqId}`;
}

function isNonBlankUrl(url: string): boolean {
  return url.length > 0 && url !== "about:blank";
}

function resolveUploadAttachTimeout(): number {
  const envTimeout = Number(process.env["SPANA_UPLOAD_TIMEOUT_MS"]);
  return Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : UPLOAD_ATTACH_TIMEOUT_MS;
}

function dispatchCdpChar(cdpChannel: CdpDomChannel, ch: string): Array<Promise<CdpJsonObject>> {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp > 0x7e) {
    // Non-ASCII characters (e.g. Swedish åäö, accented Latin, CJK, emoji) have no US
    // virtual keyCode and can be dropped by raw Input.dispatchKeyEvent on Linux Chromium.
    // Dispatch keyDown + Input.insertText + keyUp (matching Playwright CRKeyboard).
    return [
      cdpChannel.sendCommand("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ch,
        modifiers: 0,
      }),
      cdpChannel.sendCommand("Input.insertText", { text: ch }),
      cdpChannel.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ch,
        modifiers: 0,
      }),
    ];
  }
  const desc = parseCdpKeyDescriptor(ch);
  return [
    cdpChannel.sendCommand("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: desc.key,
      ...ifTruthy(desc.code, (v) => ({ code: v })),
      ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
        windowsVirtualKeyCode: v,
        nativeVirtualKeyCode: v,
      })),
      modifiers: desc.modifiers,
      text: ch,
      unmodifiedText: ch,
    }),
    cdpChannel.sendCommand("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      ...ifTruthy(desc.code, (v) => ({ code: v })),
      ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
        windowsVirtualKeyCode: v,
        nativeVirtualKeyCode: v,
      })),
      modifiers: desc.modifiers,
    }),
  ];
}

function matchersEqual(a: BrowserRouteMatcher, b: BrowserRouteMatcher): boolean {
  return Predicate.isRegExp(a) && Predicate.isRegExp(b)
    ? a.source === b.source && a.flags === b.flags
    : a === b;
}

function getSlotSessions(slot: CdpContextSlot | undefined): Set<string> | null {
  if (!slot) return null;
  const set = new Set<string>([slot.sessionId]);
  for (const t of slot.tabs) {
    if (t.sessionId) set.add(t.sessionId);
  }
  return set;
}

/**
 * Direct CDP Chromium / Lightpanda driver speaking raw WebSocket CDP directly
 * from Bun/Node to the browser — completely eliminating Playwright's Node
 * client↔server IPC pipe!
 *
 * Supports:
 * - Page-level attach (Lightpanda or existing tab)
 * - Full browser-level isolated contexts (`Target.createBrowserContext`), pre-warmed
 *   context pooling (`freshContextPerFlow`), background async context disposal,
 *   built-in WebAuthn virtual passkeys, network mocking (`Fetch`), cookies/auth state,
 *   and single-round-trip MutationObserver actionability via `CdpDomChannel`.
 */
function finiteCdpGestureValue(value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error("CDP gesture coordinates and durations must be finite");
  }
  return value;
}

export const makeLightweightCdpDriver = Effect.fn("Spana.makeLightweightCdpDriver")(function* (
  options: LightweightCdpDriverOptions,
): Effect.fn.Return<RawDriverService, DriverError> {
  const cfg = resolveInitialDriverConfig(options);
  const {
    useContexts,
    effectiveFreshContextPerFlow,
    httpEndpoint,
    initialWidth,
    initialHeight,
    initialDeviceScaleFactor,
    initialMobile,
    initialHasTouch,
    label,
    contextIsolation,
    warmList,
    readyInitScript,
    hasExplicitUserAgent,
    useInjectedRuntime,
    navigationTimeoutMs,
  } = cfg;

  let connectWsUrl: string | undefined = cfg.initialWsUrl;
  if (useContexts && !connectWsUrl) {
    connectWsUrl = yield* Effect.tryPromise({
      try: () => fetchBrowserWsUrl(httpEndpoint, 5000),
      catch: (e) =>
        new DriverError({
          message: `Failed to resolve browser CDP WebSocket at ${options.cdpUrl}: ${formatError(e)}`,
        }),
    });
  }

  const cdpChannel = new CdpDomChannel({
    endpointUrl: httpEndpoint,
    ...ifTruthy(connectWsUrl, (val) => ({ webSocketUrl: val })),
    timeoutMs: cfg.evaluateTimeoutMs,
    fetchFn: options.fetchFn,
    createWebSocket: options.createWebSocket,
  });

  yield* Effect.tryPromise({
    try: () => cdpChannel.connect(),
    catch: (e) =>
      new DriverError({
        message: `Failed to connect lightweight CDP browser at ${options.cdpUrl}: ${formatError(e)}`,
      }),
  });
  let width = initialWidth;
  let height = initialHeight;
  let currentDeviceScaleFactor = initialDeviceScaleFactor;
  let currentMobile = initialMobile;
  let currentHasTouch = initialHasTouch;
  let activeUserAgent: string | undefined = options.emulation?.userAgent;
  let activeLocale: string | undefined = options.emulation?.locale;
  const activeHttpCredentials: HttpCredentials | undefined = options.httpCredentials;
  let mainFrameId: string | null = null;
  let lastNavigationStatus: number | null = null;
  const authAttemptedRequestIds = new Set<string>();
  let hasDeviceMetricsDirty = false;
  let hasTouchEmulationDirty = false;
  let hasUserAgentDirty = false;
  let hasLocaleDirty = false;
  let hasEmulatedMediaDirty = false;
  let hasTimezoneDirty = false;
  let hasNetworkConditionsDirty = false;
  let hasSubframeNavigation = false;
  let slotNeedsHealthCheck = false;
  let geolocationMutated = false;
  let permissionsMutated = false;
  // Browser.grantPermissions replaces an origin's grants, so each call sends everything granted so far (3.34).
  const grantedPermissions = new Map<string, Set<string>>();
  const grantPermissionsMerged = async (names: string[], origin?: string) => {
    const ctxId = activeSlot?.browserContextId;
    const key = `${ctxId ?? ""}|${origin ?? ""}`;
    const existing = grantedPermissions.get(key);
    if (existing && names.every((n) => existing.has(n))) {
      return;
    }
    // Kept only once Chrome accepts it: a rejected name must not break later grants.
    const granted = new Set([...optionalItems(existing), ...names]);
    permissionsMutated = true;
    await cdpChannel.sendCommand(
      "Browser.grantPermissions",
      {
        permissions: [...granted],
        ...ifTruthy(origin, (v) => ({ origin: v })),
        ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
      },
      null,
    );
    grantedPermissions.set(key, granted);
  };
  const networkEnabledSessions = new Set<string | null>();
  const ensureNetworkEnabled = async (sid: string | null = null): Promise<void> => {
    if (networkEnabledSessions.has(sid)) return;
    await cdpChannel.sendCommand("Network.enable", {}, sid).catch(() => {});
    networkEnabledSessions.add(sid);
  };
  let slotHasCustomStorageState = false;
  let isAtBlank = true;
  // `contextIsolation: "hydrated"`: the origin whose page the reset hook already put back at its
  // clean start, so the next launchApp to that origin skips the document reload.
  let hydratedResetReadyOrigin: string | null = null;
  let fastScreencastUnsub: (() => void) | undefined;
  let fastScreencastLatest: { bytes: Uint8Array; seq: number; timestampMs: number } | null = null;
  let fastScreencastSeq = 0;

  const warmStats = { warmed: 0, assets: 0, totalMs: 0, waitedMs: 0 };
  let currentTopOrigin: string | undefined;
  // requestId → asset of a warmable request seen on the active slot, until its response arrives.
  const warmCandidates = new Map<
    string,
    {
      url: string;
      type: WarmResourceType;
      lifetime?: number;
      varies?: boolean;
      origin?: string | undefined;
      setsCookie?: boolean;
    }
  >();
  // URLs that ever answered with Set-Cookie: never warmed.
  const neverWarm = new Set<string>();
  // Warm-up tab sessions → the document Spana answers their navigation with.
  const warmSessions = new Map<string, string>();
  const warmsInFlight = new Set<Promise<void>>();

  let activeSlot: CdpContextSlot | undefined;
  let prefetchedSlotPromise: Promise<CdpContextSlot> | undefined;
  let hasRunFirstFlow = false;
  let activeAuthenticatorId: string | undefined;
  const activateSlotTab = (slot: CdpContextSlot, tab: CdpTabEntry) => {
    slot.targetId = tab.targetId;
    slot.sessionId = tab.sessionId;
    slot.authenticatorId = tab.authenticatorId;
    activeAuthenticatorId = tab.authenticatorId;
    cdpChannel.setSessionId(tab.sessionId);
  };
  const setSlotAuthenticatorId = (slot: CdpContextSlot, authenticatorId: string | undefined) => {
    slot.authenticatorId = authenticatorId;
    const activeTab = slot.tabs.find((t) => t.sessionId === slot.sessionId);
    if (activeTab) activeTab.authenticatorId = authenticatorId;
    activeAuthenticatorId = authenticatorId;
  };
  let dialogHandler: BrowserDialogHandler | null = null;
  const backgroundDisposals: Array<Promise<unknown>> = [];
  const browserLogs = createBrowserLogs();
  const routeRules: CdpRouteRule[] = [];
  // route.fetch() continues a paused request with response interception and waits here for
  // its response stage (keyed by requestId).
  interface FetchPausedResponseParams {
    readonly requestId?: string;
    readonly responseStatusCode?: number;
    readonly responseStatusText?: string;
    readonly responseHeaders?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly responseErrorReason?: string;
  }
  const responseWaiters = new Map<string, (params: FetchPausedResponseParams) => void>();
  // Flow-scoped init scripts, fake-clock init script, and exposed bindings (cleared in beginFlow — 1.19)
  const flowInitScripts: string[] = [];
  const flowInitScriptIds = new Map<string | null, string[]>();
  let clockInitScript: string | null = null;
  const clockInitScriptIds = new Map<string | null, string[]>();
  const flowExposedFunctions = new Map<string, ExposedBrowserFunction>();
  const flowExposedBindingNames = new Map<string | null, Set<string>>();
  const flowExposedScriptIds = new Map<string | null, string[]>();
  const requestListeners = new Set<(req: BrowserRequestInfo) => void>();
  const navigationUrls: string[] = [];
  const observedOrigins = new Set<string>();
  const observedStorageKeys = new Set<string>();
  const uploadTempDirs: string[] = [];

  const removeTrackedScripts = async (map: Map<string | null, string[]>) => {
    const ops: Array<Promise<unknown>> = [];
    for (const [sid, ids] of map.entries()) {
      for (const identifier of ids) {
        ops.push(
          cdpChannel
            .sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid)
            .catch(() => {}),
        );
      }
    }
    map.clear();
    if (ops.length > 0) {
      await Promise.all(ops);
    }
  };

  const cleanupFlowScopedHooks = async () => {
    if (
      flowInitScripts.length === 0 &&
      clockInitScript === null &&
      flowExposedFunctions.size === 0 &&
      flowExposedBindingNames.size === 0 &&
      flowInitScriptIds.size === 0 &&
      clockInitScriptIds.size === 0 &&
      flowExposedScriptIds.size === 0
    ) {
      return;
    }
    flowInitScripts.length = 0;
    clockInitScript = null;
    flowExposedFunctions.clear();
    const bindingOps: Array<Promise<unknown>> = [];
    for (const [sid, names] of flowExposedBindingNames.entries()) {
      for (const name of names) {
        bindingOps.push(
          cdpChannel.sendCommand("Runtime.removeBinding", { name }, sid).catch(() => {}),
        );
      }
    }
    flowExposedBindingNames.clear();
    await Promise.all([
      removeTrackedScripts(flowInitScriptIds),
      removeTrackedScripts(clockInitScriptIds),
      removeTrackedScripts(flowExposedScriptIds),
      ...bindingOps,
    ]);
  };
  let currentNetworkConditions: NetworkConditions | undefined;
  let cachedUserAgent: string | undefined;
  let defaultCleanUserAgent: string | undefined;

  const sanitizeHeadlessUserAgent = (ua: string): string =>
    hasExplicitUserAgent ? ua : ua.replaceAll(/HeadlessChrome\//gi, "Chrome/");
  const fetchEnabledSessions = new Set<string | null>();
  let heldModifiers = 0;
  let pressedMouseButtons = 0;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let activeResponseWatchers = 0;
  let nextTabSeq = 1;
  let downloadDir: string | undefined;
  const downloadConfiguredContexts = new Set<string>();

  const popupWaiters: Array<{
    resolve: (tabId: string) => void;
    reject: (err: Error) => void;
  }> = [];
  interface CompletedCdpDownload {
    filePath: string;
    suggestedFilename: string;
    url: string;
  }
  const completedDownloads: CompletedCdpDownload[] = [];
  const downloadWaiters: Array<{
    resolve: (dl: CompletedCdpDownload) => void;
    reject: (err: Error) => void;
  }> = [];
  const pendingDownloadGuids = new Map<string, CompletedCdpDownload>();

  cdpChannel.onEvent("Browser.downloadWillBegin", (params) => {
    if (params.guid && downloadDir) {
      const guid = params.guid;
      pendingDownloadGuids.set(guid, {
        filePath: join(downloadDir, guid),
        suggestedFilename: params.suggestedFilename ?? guid,
        url: params.url ?? "",
      });
    }
  });

  cdpChannel.onEvent("Browser.downloadProgress", (params) => {
    if (params.state === "completed" && params.guid) {
      const guid = params.guid;
      const entry: CompletedCdpDownload | undefined =
        pendingDownloadGuids.get(guid) ??
        (downloadDir
          ? {
              filePath: join(downloadDir, guid),
              suggestedFilename: guid,
              url: "",
            }
          : undefined);
      pendingDownloadGuids.delete(guid);
      if (!entry) return;
      const waiter = downloadWaiters.shift();
      if (waiter) waiter.resolve(entry);
      else completedDownloads.push(entry);
    }
  });

  const storageStateCache = new Map<
    string,
    { mtimeMs: number; size: number; value: ParsedStorageState }
  >();
  const loadStorageStateFile = async (path?: string): Promise<ParsedStorageState | null> => {
    if (!path) return null;
    try {
      const info = await stat(path);
      const cached = storageStateCache.get(path);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.value;
      }
      const raw = await readFile(path, "utf8");
      const parsed = Option.getOrNull(Schema.decodeOption(ParsedStorageStateSchema)(raw));
      if (!parsed) {
        storageStateCache.delete(path);
        return null;
      }
      storageStateCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, value: parsed });
      return parsed;
    } catch {
      storageStateCache.delete(path);
      return null;
    }
  };

  const attachVirtualAuthenticatorForSession = async (
    sessionId: string | null,
    opts?: VirtualAuthenticatorOptions,
  ): Promise<string> => {
    await cdpChannel.sendCommand("WebAuthn.enable", { enableUI: false }, sessionId);
    const res = await cdpChannel.sendCommand<{ authenticatorId?: string }>(
      "WebAuthn.addVirtualAuthenticator",
      {
        options: {
          protocol: opts?.protocol ?? "ctap2",
          transport: opts?.transport ?? "internal",
          hasResidentKey: opts?.hasResidentKey ?? true,
          hasUserVerification: opts?.hasUserVerification ?? true,
          isUserVerified: opts?.isUserVerified ?? true,
          automaticPresenceSimulation: opts?.automaticPresenceSimulation ?? true,
        },
      },
      sessionId,
    );
    return res.authenticatorId ?? "cdp-virtual-auth-1";
  };

  cdpChannel.enableInjectedRuntime(useInjectedRuntime);
  // Network.enable runs on every page and frame session (attach batch below), so the channel
  // can tell when the network is quiet without wrapping fetch/XHR in the page.
  cdpChannel.enableHostNetworkTracking();

  const resolveEffectiveUserAgent = async (
    sessionId: string | null,
    explicitUserAgent?: string,
  ): Promise<string> => {
    if (explicitUserAgent) return explicitUserAgent;
    if (activeUserAgent) return activeUserAgent;
    if (options.emulation?.userAgent) return options.emulation.userAgent;
    if (defaultCleanUserAgent) return defaultCleanUserAgent;
    if (!cachedUserAgent) {
      const ua = await cdpChannel
        .evaluateOnSession<string>(sessionId, "navigator.userAgent")
        .catch(() => "");
      if (ua) cachedUserAgent = sanitizeHeadlessUserAgent(ua);
    }
    return cachedUserAgent || "Mozilla/5.0";
  };

  const applyLocaleOverride = async (
    sessionId: string | null,
    locale: string,
    explicitUserAgent?: string,
  ) => {
    await cdpChannel
      .sendCommand("Emulation.setLocaleOverride", { locale }, sessionId)
      .catch(() => {});
    const acceptLanguage = buildAcceptLanguage(locale);
    const effectiveUa = await resolveEffectiveUserAgent(sessionId, explicitUserAgent);
    await cdpChannel
      .sendCommand(
        "Emulation.setUserAgentOverride",
        {
          userAgent: effectiveUa,
          ...ifTruthy(acceptLanguage, (v) => ({ acceptLanguage: v })),
        },
        sessionId,
      )
      .catch(() => {});
  };

  const buildFetchEnableParams = (): FetchEnableParams => {
    if (
      !activeHttpCredentials &&
      routeRules.length > 0 &&
      routeRules.every((r) => typeof r.matcher === "string")
    ) {
      const seen = new Set<string>();
      const patterns: Array<{ urlPattern: string }> = [];
      for (const r of routeRules) {
        if (typeof r.matcher !== "string") continue;
        const urlPattern = stringMatcherToCdpUrlPattern(r.matcher);
        if (!seen.has(urlPattern)) {
          seen.add(urlPattern);
          patterns.push({ urlPattern });
        }
      }
      if (patterns.length > 0) {
        return { patterns };
      }
    }
    const needsAllSchemes = routeRules.some((r) =>
      typeof r.matcher === "string"
        ? /^(?:file|data|blob):/i.test(r.matcher)
        : /file:|data:|blob:/i.test(r.matcher.source),
    );
    const patterns = needsAllSchemes
      ? [{ urlPattern: "*" }]
      : [{ urlPattern: "http://*" }, { urlPattern: "https://*" }];
    return {
      patterns,
      ...whenObj(activeHttpCredentials, { handleAuthRequests: true }),
    };
  };

  const sendEmulateNetworkConditions = async (
    sessionId: string | null | undefined,
    params: {
      readonly offline: boolean;
      readonly latency: number;
      readonly downloadThroughput: number;
      readonly uploadThroughput: number;
    },
  ) => {
    try {
      await cdpChannel.sendCommand("Network.emulateNetworkConditions", params, sessionId);
    } catch {
      // Chromium 161+ returns "Not supported" for Network.emulateNetworkConditions on
      // dedicated worker targets; fall back to Network.emulateNetworkConditionsByRule.
      const hasConstraint =
        params.offline ||
        params.latency > 0 ||
        params.downloadThroughput >= 0 ||
        params.uploadThroughput >= 0;
      await cdpChannel
        .sendCommand(
          "Network.emulateNetworkConditionsByRule",
          {
            offline: params.offline,
            matchedNetworkConditions: hasConstraint
              ? [
                  {
                    urlPattern: "",
                    latency: params.latency,
                    downloadThroughput: params.downloadThroughput,
                    uploadThroughput: params.uploadThroughput,
                  },
                ]
              : [],
          },
          sessionId,
        )
        .catch(() => {});
    }
  };

  const applyNetworkConditionsToSession = async (
    sessionId: string | null,
    conditions: NetworkConditions,
  ) => {
    const resolved = resolveNetworkConditions(conditions);
    await ensureNetworkEnabled(sessionId);
    await sendEmulateNetworkConditions(sessionId, {
      offline: resolved.offline,
      latency: resolved.latencyMs,
      downloadThroughput:
        resolved.downloadThroughputKbps < 0
          ? -1
          : Math.max(Math.round((resolved.downloadThroughputKbps * 1024) / 8), 0),
      uploadThroughput:
        resolved.uploadThroughputKbps < 0
          ? -1
          : Math.max(Math.round((resolved.uploadThroughputKbps * 1024) / 8), 0),
    });
  };

  const installExposeFunctionOnSession = async (sessionId: string | null, name: string) => {
    const bindingName = `__spana_bind_${name}`;
    await cdpChannel
      .sendCommand("Runtime.addBinding", { name: bindingName }, sessionId)
      .catch(() => {});
    const boundSet = flowExposedBindingNames.get(sessionId) ?? new Set<string>();
    boundSet.add(bindingName);
    flowExposedBindingNames.set(sessionId, boundSet);
    const wrapperSource = `(() => {
        if (window[${JSON.stringify(name)}]) return;
        let seq = 0;
        const pending = (window.__spanaBindPending = window.__spanaBindPending || {});
        window[${JSON.stringify(name)}] = (...args) => new Promise((resolve, reject) => {
          const id = ${JSON.stringify(name)} + ":" + (++seq);
          pending[id] = { resolve, reject };
          window[${JSON.stringify(bindingName)}](JSON.stringify({ id, name: ${JSON.stringify(name)}, args }));
        });
      })();`;
    const addRes = await cdpChannel
      .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: wrapperSource }, sessionId)
      .catch(() => null);
    recordScriptId(flowExposedScriptIds, sessionId, addRes);
    await cdpChannel.evaluateOnSession(sessionId, wrapperSource).catch(() => {});
  };

  const addInitScriptBestEffort = (sessionId: string | null, source: string) =>
    cdpChannel
      .sendCommand(
        "Page.addScriptToEvaluateOnNewDocument",
        source === SPANA_INJECTED_RUNTIME_SCRIPT ? INJECTED_RUNTIME_PARAMS : { source },
        sessionId,
      )
      .catch(() => {});

  const resolveSessionViewportMetrics = (includeFlowState: boolean) =>
    includeFlowState
      ? {
          width,
          height,
          deviceScaleFactor: currentDeviceScaleFactor,
          mobile: currentMobile,
          hasTouch: currentHasTouch,
        }
      : {
          width: initialWidth,
          height: initialHeight,
          deviceScaleFactor: initialDeviceScaleFactor,
          mobile: initialMobile,
          hasTouch: initialHasTouch,
        };

  const pushFlowScopedScriptsAndBindings = (
    sessionId: string | null,
    tasks: Array<Promise<unknown>>,
  ) => {
    for (const scriptSource of flowInitScripts) {
      tasks.push(
        cdpChannel
          .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: scriptSource }, sessionId)
          .then((res) => recordScriptId(flowInitScriptIds, sessionId, res))
          .catch(() => {}),
      );
    }
    if (clockInitScript) {
      tasks.push(
        cdpChannel
          .sendCommand(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: clockInitScript },
            sessionId,
          )
          .then((res) => recordScriptId(clockInitScriptIds, sessionId, res))
          .catch(() => {}),
      );
    }
    for (const fnName of flowExposedFunctions.keys()) {
      tasks.push(installExposeFunctionOnSession(sessionId, fnName).catch(() => {}));
    }
  };

  const pushFlowStateSetupTasks = (
    sessionId: string | null,
    includeFlowState: boolean,
    setupTasks: Array<Promise<unknown>>,
  ) => {
    if (includeFlowState) {
      pushFlowScopedScriptsAndBindings(sessionId, setupTasks);
      if (routeRules.length > 0 || activeHttpCredentials) {
        fetchEnabledSessions.add(sessionId);
        setupTasks.push(
          cdpChannel
            .sendCommand("Fetch.enable", buildFetchEnableParams(), sessionId)
            .catch(() => {}),
        );
      }
      if (currentNetworkConditions) {
        setupTasks.push(applyNetworkConditionsToSession(sessionId, currentNetworkConditions));
      }
      return;
    }
    if (activeHttpCredentials) {
      fetchEnabledSessions.add(sessionId);
      setupTasks.push(
        cdpChannel.sendCommand("Fetch.enable", buildFetchEnableParams(), sessionId).catch(() => {}),
      );
    }
  };

  const pushStorageStateSetupTasks = (
    sessionId: string | null,
    state: ParsedStorageState | null,
    setupTasks: Array<Promise<unknown>>,
  ) => {
    if (state?.cookies && state.cookies.length > 0) {
      setupTasks.push(
        cdpChannel
          .sendCommand("Network.setCookies", { cookies: state.cookies }, sessionId)
          .catch(() => {}),
      );
    }
    if (state?.origins && state.origins.length > 0) {
      const originsJson = JSON.stringify(state.origins);
      setupTasks.push(
        addInitScriptBestEffort(
          sessionId,
          `(() => {
                  try {
                    const seedKey = "__spana_storage_seeded__:" + window.location.origin;
                    if (window.sessionStorage.getItem(seedKey)) return;
                    const origins = ${originsJson};
                    const hit = origins.find((o) => o.origin === window.location.origin);
                    if (hit && Array.isArray(hit.localStorage)) {
                      for (const item of hit.localStorage) {
                        try { window.localStorage.setItem(item.name, item.value); } catch {}
                      }
                      window.sessionStorage.setItem(seedKey, "1");
                    }
                  } catch {}
                })();`,
        ),
      );
    }
  };

  const pushEmulationSetupTasks = (
    sessionId: string | null,
    emulation: BrowserEmulationOptions | undefined,
    setupTasks: Array<Promise<unknown>>,
  ) => {
    if (!emulation) return;
    const emuFeatures = buildEmulationMediaFeatures(emulation);
    if (emuFeatures.length > 0) {
      setupTasks.push(
        cdpChannel
          .sendCommand("Emulation.setEmulatedMedia", { features: emuFeatures }, sessionId)
          .catch(() => {}),
      );
    }
    if (emulation.locale) {
      setupTasks.push(applyLocaleOverride(sessionId, emulation.locale, emulation.userAgent));
    } else if (emulation.userAgent) {
      setupTasks.push(
        cdpChannel
          .sendCommand(
            "Emulation.setUserAgentOverride",
            { userAgent: emulation.userAgent },
            sessionId,
          )
          .catch(() => {}),
      );
    }
    if (emulation.timezoneId) {
      setupTasks.push(
        cdpChannel
          .sendCommand(
            "Emulation.setTimezoneOverride",
            { timezoneId: emulation.timezoneId },
            sessionId,
          )
          .catch(() => {}),
      );
    }
  };

  const pushStaticSessionSetupTasks = (
    sessionId: string | null,
    setupTasks: Array<Promise<unknown>>,
  ) => {
    if (options.instantAnimations) {
      setupTasks.push(addInitScriptBestEffort(sessionId, INSTANT_ANIMATIONS_INIT_SCRIPT));
    }
    if (options.profiling) {
      setupTasks.push(addInitScriptBestEffort(sessionId, WEB_PERF_INIT_SCRIPT));
    }
    if (options.blockResources && options.blockResources.length > 0) {
      const urls = resourceBlockPatterns(options.blockResources);
      if (urls.length > 0) {
        setupTasks.push(
          cdpChannel.sendCommand("Network.setBlockedURLs", { urls }, sessionId).catch(() => {}),
        );
      }
    }
  };

  const configureSession = async (
    sessionId: string | null,
    storageStatePath?: string,
    includeFlowState = false,
  ) => {
    const state = await loadStorageStateFile(storageStatePath);
    const metrics = resolveSessionViewportMetrics(includeFlowState);
    const useDefaultCleanUa =
      !options.emulation?.userAgent && !options.emulation?.locale && Boolean(defaultCleanUserAgent);
    await Promise.all([
      cdpChannel.sendCommand("Page.enable", {}, sessionId).catch(() => {}),
      cdpChannel.sendCommand("Runtime.enable", {}, sessionId).catch(() => {}),
      // Enable Network in the initial parallel batch (0 extra RTTs) so waitForResponse / app.cdp() never race fast localhost loads.
      ensureNetworkEnabled(sessionId),
      // Emulate focused page on headless Linux so :focus / focus-visible / hover states match desktop Chrome.
      cdpChannel
        .sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId)
        .catch(() => {}),
      cdpChannel
        .sendCommand(
          "Target.setAutoAttach",
          // Pause child targets (iframes and workers) until the attach handler installs the
          // session's current emulation and scripts, so a worker created around setOffline
          // cannot run its first fetch before offline/throttle conditions apply.
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          sessionId,
        )
        .catch(() => {}),
      cdpChannel
        .sendCommand(
          "Emulation.setDeviceMetricsOverride",
          {
            width: metrics.width,
            height: metrics.height,
            deviceScaleFactor: metrics.deviceScaleFactor,
            mobile: metrics.mobile,
          },
          sessionId,
        )
        .catch(() => {}),
      ...whenItemsLazy(metrics.hasTouch, () => [
        cdpChannel
          .sendCommand(
            "Emulation.setTouchEmulationEnabled",
            { enabled: true, maxTouchPoints: 5 },
            sessionId,
          )
          .catch(() => {}),
      ]),
      ...whenItemsLazy(useDefaultCleanUa, () => [
        cdpChannel
          .sendCommand(
            "Emulation.setUserAgentOverride",
            { userAgent: defaultCleanUserAgent },
            sessionId,
          )
          .catch(() => {}),
      ]),
      // Last: the browser parses this script before it answers any command sent after it.
      ...whenItemsLazy(useInjectedRuntime, () => [
        addInitScriptBestEffort(sessionId, SPANA_INJECTED_RUNTIME_SCRIPT),
      ]),
      ...whenItemsLazy(readyInitScript, () => [
        addInitScriptBestEffort(sessionId, readyInitScript ?? ""),
      ]),
    ]);

    // Pipeline independent CDP session setup commands over the ordered WebSocket so Chrome
    // processes them in 1 round-trip instead of 6-12 serial awaits (preserving init-script order).
    const setupTasks: Promise<unknown>[] = [];
    pushStaticSessionSetupTasks(sessionId, setupTasks);
    pushFlowStateSetupTasks(sessionId, includeFlowState, setupTasks);
    pushStorageStateSetupTasks(sessionId, state, setupTasks);
    pushEmulationSetupTasks(sessionId, options.emulation, setupTasks);
    if (setupTasks.length > 0) {
      await Promise.all(setupTasks);
    }

    if (!options.virtualAuthenticator) return undefined;
    const authOpts =
      typeof options.virtualAuthenticator === "object" ? options.virtualAuthenticator : undefined;
    return attachVirtualAuthenticatorForSession(sessionId, authOpts).catch(() => undefined);
  };

  const createContextSlot = async (storageStatePath?: string): Promise<CdpContextSlot> => {
    const ctxRes = await cdpChannel.sendCommand<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true },
      null,
    );
    const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        browserContextId: ctxRes.browserContextId,
        width: initialWidth,
        height: initialHeight,
      },
      null,
    );
    const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: targetRes.targetId, flatten: true },
      null,
    );

    const authenticatorId = await configureSession(
      attachRes.sessionId,
      storageStatePath ?? options.storageState,
    );
    const firstTabId = `tab-${nextTabSeq++}`;
    return {
      browserContextId: ctxRes.browserContextId,
      targetId: targetRes.targetId,
      sessionId: attachRes.sessionId,
      authenticatorId,
      tabs: [
        {
          tabId: firstTabId,
          targetId: targetRes.targetId,
          sessionId: attachRes.sessionId,
          authenticatorId,
        },
      ],
    };
  };

  const disposeSlotInBackground = (slot: CdpContextSlot) => {
    downloadConfiguredContexts.delete(slot.browserContextId);
    // At once: Blood Browser gives the freed renderer to the next context instead of starting one.
    const p = cdpChannel
      .sendCommand(
        "Target.disposeBrowserContext",
        { browserContextId: slot.browserContextId },
        null,
      )
      .catch(() => {})
      .finally(() => {
        const idx = backgroundDisposals.indexOf(p);
        if (idx >= 0) void backgroundDisposals.splice(idx, 1);
      });
    backgroundDisposals.push(p);
  };

  // Pre-load the assets earlier flows on `currentTopOrigin` kept using into `slot`'s HTTP cache,
  // from a throwaway background tab on that origin. The tab's fetches omit credentials, so they
  // neither send nor store cookies; the flow does not wait for them (Chromium's cache lock makes
  // a page request for an asset still in flight wait for that response instead of refetching).
  // Never throws.
  const awaitWarmDocumentComplete = async (
    sid: string,
    deadline: number,
  ): Promise<number | undefined> => {
    const warmAwaitExpr = `(async () => {
          if (!window.__spanaWarmDone && document.readyState === "loading") {
            await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
          }
          return window.__spanaWarmDone ? await window.__spanaWarmDone : null;
        })()`;
    while (Date.now() < deadline) {
      const res = await cdpChannel
        .sendCommand<{ result?: { value?: unknown } }>(
          "Runtime.evaluate",
          { expression: warmAwaitExpr, awaitPromise: true, returnByValue: true },
          sid,
          Math.max(100, deadline - Date.now()),
        )
        .catch(() => null);
      if (typeof res?.result?.value === "number") return res.result.value;
      await new Promise((r) => setTimeout(r, 10));
    }
    return undefined;
  };

  const warmSlotCache = async (slot: CdpContextSlot): Promise<void> => {
    const origin = currentTopOrigin;
    if (!warmList || !origin) return;
    const assets = warmList.get(origin);
    if (assets.length === 0) return;
    const t0 = Date.now();
    const phases: Array<[string, number]> = [];
    const mark = (n: string) => phases.push([n, Date.now() - t0]);
    let targetId: string | undefined;
    let sid: string | undefined;
    try {
      targetId = (
        await cdpChannel.sendCommand<{ targetId: string }>(
          "Target.createTarget",
          { url: "about:blank", background: true, browserContextId: slot.browserContextId },
          null,
          5_000,
        )
      ).targetId;
      sid = (
        await cdpChannel.sendCommand<{ sessionId: string }>(
          "Target.attachToTarget",
          { targetId, flatten: true },
          null,
          5_000,
        )
      ).sessionId;
      mark("target");
      const { html, identity } = buildWarmDocument(assets);
      warmSessions.set(sid, html);
      await Promise.all([
        cdpChannel.sendCommand(
          "Fetch.enable",
          {
            patterns: [{ urlPattern: `${origin}${WARM_DOCUMENT_PATH}*`, requestStage: "Request" }],
          },
          sid,
          5_000,
        ),
        // Uncompressed is cheaper for the server; only when no asset varies on encoding, so the
        // entry still answers the page's own `Accept-Encoding: br, gzip` request.
        identity
          ? cdpChannel
              .sendCommand("Network.enable", {}, sid, 5_000)
              .then(() =>
                cdpChannel.sendCommand(
                  "Network.setExtraHTTPHeaders",
                  { headers: { "Accept-Encoding": "identity" } },
                  sid,
                  5_000,
                ),
              )
              .catch(() => {})
          : undefined,
      ]);
      await cdpChannel.sendCommand(
        "Page.navigate",
        { url: `${origin}${WARM_DOCUMENT_PATH}` },
        sid,
        5_000,
      );
      mark("navigated");
      const fetchedCount = await awaitWarmDocumentComplete(sid, t0 + 15_000);
      if (fetchedCount !== undefined) {
        mark("fetched");
        warmStats.warmed++;
        warmStats.assets += fetchedCount;
      }
    } catch {
      // best effort: the flow just starts with a colder cache
    } finally {
      if (sid) warmSessions.delete(sid);
      if (targetId) {
        await cdpChannel
          .sendCommand("Target.closeTarget", { targetId }, null, 5_000)
          .catch(() => {});
      }
      warmStats.totalMs += Date.now() - t0;
      mark("done");
      if (process.env["SPANA_DEBUG_CACHE_WARM"] === "1") {
        console.error(`[spana] warm ${assets.length}: ${JSON.stringify(phases)}`);
      }
    }
  };

  const schedulePrefetch = () => {
    if (
      !useContexts ||
      !effectiveFreshContextPerFlow ||
      contextIsolation === "hot-cache" ||
      contextIsolation === "hydrated" ||
      prefetchedSlotPromise
    ) {
      return;
    }
    prefetchedSlotPromise = createContextSlot(options.storageState).then((slot) => {
      const warm = warmSlotCache(slot).finally(() => warmsInFlight.delete(warm));
      warmsInFlight.add(warm);
      return slot;
    });
    prefetchedSlotPromise.catch(() => {
      prefetchedSlotPromise = undefined;
    });
  };

  // Track Web Worker / Service Worker sessions so worker logs & WASM traps are captured cleanly
  const workerSessions = new Map<string, string>();

  /**
   * The flow-scoped emulation the flow changed (permissions, geolocation, viewport/touch,
   * locale, user agent, media, timezone, network conditions), back to the run's defaults. Used
   * by every beginFlow path that keeps the page: hot-cache, and the default reused context
   * (0.30.1: that path reset none of it, so a flow that ended offline left the next one offline).
   */
  const resetTouchAndDeviceMetrics = async () => {
    await cdpChannel.sendCommand("Emulation.clearDeviceMetricsOverride", {}).catch(() => {});
    await cdpChannel
      .sendCommand("Emulation.setTouchEmulationEnabled", {
        enabled: initialHasTouch,
        ...whenObj(initialHasTouch, { maxTouchPoints: 5 }),
      })
      .catch(() => {});
    if (!initialHasTouch && !initialMobile) {
      await cdpChannel
        .sendCommand("Emulation.setEmitTouchEventsForMouse", {
          enabled: false,
          configuration: "desktop",
        })
        .catch(() => {});
    }
    await cdpChannel
      .sendCommand("Emulation.setDeviceMetricsOverride", {
        width: initialWidth,
        height: initialHeight,
        deviceScaleFactor: initialDeviceScaleFactor,
        mobile: initialMobile,
      })
      .catch(() => {});
  };

  const pushDeviceMetricsReset = (resetOps: Array<Promise<unknown>>) => {
    if (!hasDeviceMetricsDirty && !hasTouchEmulationDirty) return;
    const needsTouchReset = hasTouchEmulationDirty;
    hasDeviceMetricsDirty = false;
    hasTouchEmulationDirty = false;
    width = initialWidth;
    height = initialHeight;
    currentDeviceScaleFactor = initialDeviceScaleFactor;
    currentMobile = initialMobile;
    currentHasTouch = initialHasTouch;
    if (needsTouchReset) {
      resetOps.push(resetTouchAndDeviceMetrics());
      return;
    }
    resetOps.push(
      cdpChannel
        .sendCommand("Emulation.setDeviceMetricsOverride", {
          width: initialWidth,
          height: initialHeight,
          deviceScaleFactor: initialDeviceScaleFactor,
          mobile: initialMobile,
        })
        .catch(() => {}),
    );
  };

  const pushLocaleAndMediaResets = (resetOps: Array<Promise<unknown>>) => {
    const defaultLocale = options.emulation?.locale ?? "";
    if (hasLocaleDirty) {
      hasLocaleDirty = false;
      activeLocale = options.emulation?.locale;
      resetOps.push(
        cdpChannel
          .sendCommand("Emulation.setLocaleOverride", { locale: defaultLocale })
          .catch(() => {}),
      );
    }
    if (hasUserAgentDirty) {
      hasUserAgentDirty = false;
      activeUserAgent = options.emulation?.userAgent;
      const fallbackUa =
        options.emulation?.userAgent || defaultCleanUserAgent || cachedUserAgent || "Mozilla/5.0";
      resetOps.push(
        cdpChannel
          .sendCommand("Emulation.setUserAgentOverride", {
            userAgent: fallbackUa,
            acceptLanguage: buildAcceptLanguage(defaultLocale) ?? "",
          })
          .catch(() => {}),
      );
    }
    if (hasEmulatedMediaDirty) {
      hasEmulatedMediaDirty = false;
      resetOps.push(
        cdpChannel
          .sendCommand("Emulation.setEmulatedMedia", {
            media: "",
            features: [
              {
                name: "prefers-color-scheme",
                value: normalizeMediaFeatureValue(options.emulation?.colorScheme),
              },
              {
                name: "prefers-reduced-motion",
                value: normalizeMediaFeatureValue(options.emulation?.reducedMotion),
              },
            ],
          })
          .catch(() => {}),
      );
    }
  };

  const pushNetworkAndTimezoneResets = (resetOps: Array<Promise<unknown>>) => {
    if (hasTimezoneDirty) {
      hasTimezoneDirty = false;
      resetOps.push(
        cdpChannel
          .sendCommand("Emulation.setTimezoneOverride", {
            timezoneId: options.emulation?.timezoneId ?? "",
          })
          .catch(() => {}),
      );
    }
    if (!hasNetworkConditionsDirty) return;
    hasNetworkConditionsDirty = false;
    // The page and any worker still attached (a service worker outlives its page).
    for (const sid of [undefined, ...workerSessions.keys()]) {
      resetOps.push(
        sendEmulateNetworkConditions(sid, {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        }),
      );
    }
  };

  const pushEmulationResets = (resetOps: Array<Promise<unknown>>) => {
    if (permissionsMutated) {
      permissionsMutated = false;
      grantedPermissions.clear();
      resetOps.push(
        cdpChannel
          .sendCommand(
            "Browser.resetPermissions",
            { browserContextId: activeSlot?.browserContextId },
            null,
          )
          .catch(() => {}),
      );
    }
    if (geolocationMutated) {
      geolocationMutated = false;
      resetOps.push(
        cdpChannel.sendCommand("Emulation.clearGeolocationOverride", {}).catch(() => {}),
      );
    }
    pushDeviceMetricsReset(resetOps);
    pushLocaleAndMediaResets(resetOps);
    pushNetworkAndTimezoneResets(resetOps);
  };

  const wasmTraps: WasmTrap[] = [];
  const handlingPopupTargets = new Set<string>();

  const pushPopupSupplementalSetup = (childSid: string, setupCalls: Array<Promise<unknown>>) => {
    if (currentNetworkConditions) {
      setupCalls.push(applyNetworkConditionsToSession(childSid, currentNetworkConditions));
    }
    if (routeRules.length > 0 || activeHttpCredentials) {
      fetchEnabledSessions.add(childSid);
      setupCalls.push(
        cdpChannel.sendCommand("Fetch.enable", buildFetchEnableParams(), childSid).catch(() => {}),
      );
    }
    if (useInjectedRuntime) {
      setupCalls.push(addInitScriptBestEffort(childSid, SPANA_INJECTED_RUNTIME_SCRIPT));
    }
    if (readyInitScript) {
      setupCalls.push(addInitScriptBestEffort(childSid, readyInitScript));
    }
    pushFlowScopedScriptsAndBindings(childSid, setupCalls);
  };

  const setupPopupSession = async (
    targetId: string,
    childSid: string,
    waitingForDebugger: boolean,
  ) => {
    if (!activeSlot) {
      if (waitingForDebugger) {
        await cdpChannel
          .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
          .catch(() => {});
      }
      return;
    }
    const newTabId = `tab-${nextTabSeq++}`;
    if (!activeSlot.tabs.some((t) => t.targetId === targetId)) {
      activeSlot.tabs.push({ tabId: newTabId, targetId, sessionId: childSid });
    }
    const popupUa = activeUserAgent || options.emulation?.userAgent || defaultCleanUserAgent;
    const popupAcceptLang = buildAcceptLanguage(activeLocale || options.emulation?.locale);
    const setupCalls: Array<Promise<unknown>> = [
      // Enable Network FIRST unconditionally so fast popup fetch/XHR bodies are buffered before requestWillBeSent
      cdpChannel
        .sendCommand("Network.enable", {}, childSid)
        .catch(() => {})
        .finally(() => markPopupNetworkReady(targetId)),
      cdpChannel.sendCommand("Page.enable", {}, childSid).catch(() => {}),
      cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
      cdpChannel
        .sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }, childSid)
        .catch(() => {}),
      ...whenItemsLazy(popupUa, () => [
        cdpChannel
          .sendCommand(
            "Emulation.setUserAgentOverride",
            {
              userAgent: popupUa,
              ...ifTruthy(popupAcceptLang, (v) => ({ acceptLanguage: v })),
            },
            childSid,
          )
          .catch(() => {}),
      ]),
    ];
    pushPopupSupplementalSetup(childSid, setupCalls);
    await Promise.all(setupCalls);
    if (waitingForDebugger) {
      await cdpChannel.sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid).catch(() => {});
    }
    popupWaiters.shift()?.resolve(newTabId);
  };

  // A popup reached through the targetCreated fallback below gets its Network.enable on the
  // fallback's own (unpaused) session. The browser-level auto-attach pauses the same popup at
  // birth; it is resumed only once that Network.enable is in, so the popup's first requests are
  // tracked and their bodies buffered (#11e: "No resource with given identifier found").
  const popupNetworkReady = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const markPopupNetworkReady = (targetId: string) => {
    popupNetworkReady.get(targetId)?.resolve();
  };

  // Fallback popup discovery if Target.setAutoAttach did not pause/attach the popup first
  cdpChannel.onEvent("Target.targetCreated", (params) => {
    const targetInfo = params.targetInfo;
    if (
      targetInfo?.type !== "page" ||
      !targetInfo.targetId ||
      !targetInfo.openerId ||
      !activeSlot ||
      targetInfo.browserContextId !== activeSlot.browserContextId
    ) {
      return;
    }
    const targetId = targetInfo.targetId;
    if (
      handlingPopupTargets.has(targetId) ||
      activeSlot.tabs.some((t) => t.targetId === targetId)
    ) {
      return;
    }
    handlingPopupTargets.add(targetId);
    const { promise: ready, resolve: resolveReady } = createVoidDeferred();
    popupNetworkReady.set(targetId, { promise: ready, resolve: resolveReady });
    // Never hold a paused popup for long, whatever happens to the fallback attach.
    const readyTimer = setTimeout(() => resolveReady(), 2_000);
    readyTimer.unref();
    void (async () => {
      try {
        const attachRes = await cdpChannel.sendCommand<{ sessionId?: string }>(
          "Target.attachToTarget",
          { targetId, flatten: true },
          null,
        );
        const childSid = attachRes.sessionId;
        if (!childSid) return;
        await setupPopupSession(targetId, childSid, false);
      } catch {
        // ignore popup attach errors if popup closed immediately
      } finally {
        resolveReady();
        clearTimeout(readyTimer);
        popupNetworkReady.delete(targetId);
      }
    })();
  });

  // Auto-track popup pages (paused at birth so Network.enable & init scripts never race),
  // cross-origin iframe (OOPIF) child targets, and Web Workers.
  // IMPORTANT: Never call Target.detachFromTarget on foreign contexts' pages — detaching
  // triggers Chromium's WebAuthnHandler::Disable() and wipes the foreign context's passkey (2.14, 1.26).
  const resumeWaitingDebugger = (childSid: string) => {
    void cdpChannel
      .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
      .catch(ignoreBestEffortFailure);
  };

  const handleAttachedPageTarget = (
    targetInfo: {
      readonly targetId?: string;
      readonly openerId?: string;
      readonly browserContextId?: string;
    },
    childSid: string,
    waiting: boolean,
  ) => {
    const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : "";
    const isOurPopup = Boolean(
      targetId &&
      targetInfo.openerId &&
      activeSlot &&
      targetInfo.browserContextId === activeSlot.browserContextId,
    );
    if (isOurPopup && !handlingPopupTargets.has(targetId)) {
      handlingPopupTargets.add(targetId);
      void setupPopupSession(targetId, childSid, waiting).catch(ignoreBestEffortFailure);
      return;
    }
    if (!waiting) return;
    const networkReady = popupNetworkReady.get(targetId);
    if (networkReady) {
      void networkReady.promise.then(() => resumeWaitingDebugger(childSid));
      return;
    }
    resumeWaitingDebugger(childSid);
  };

  const handleAttachedWorkerTarget = (
    targetUrl: string | undefined,
    childSid: string,
    waiting: boolean,
  ) => {
    workerSessions.set(childSid, typeof targetUrl === "string" ? targetUrl : "");
    void (async () => {
      // A worker of an offline / throttled page is offline / throttled too, like Playwright's
      // context.setOffline (0.30.1): its own fetches do not go through the page's emulation.
      const conditions = currentNetworkConditions;
      if (conditions) await applyNetworkConditionsToSession(childSid, conditions);
      // A target paused at attach (waitForDebuggerOnStart) must resume before Runtime.enable or
      // Runtime.evaluate: those wait for a paused worker to run and would deadlock here.
      if (waiting) {
        await cdpChannel
          .sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid)
          .catch(() => {});
      }
      await Promise.all([
        cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
        cdpChannel.evaluateOnSession(childSid, SPANA_WASM_HOOK_SCRIPT).catch(() => {}),
      ]);
    })();
  };

  const handleAttachedIframeTarget = (
    targetInfo: { readonly targetId?: string; readonly url?: string },
    childSid: string,
    waiting: boolean,
    parentSessionId: string | undefined,
  ) => {
    const frameTargetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : undefined;
    cdpChannel.addChildSession(childSid, {
      ...ifDefined(frameTargetId, (defined) => ({ targetId: defined })),
      ...ifDefined(typeof targetInfo.url === "string" ? targetInfo.url : undefined, (defined) => ({
        url: defined,
      })),
    });
    const origin = parseHttpOrigin(targetInfo.url);
    if (origin) observedOrigins.add(origin);
    void (async () => {
      const initTasks: Promise<unknown>[] = [
        cdpChannel.sendCommand("Runtime.enable", {}, childSid).catch(() => {}),
      ];
      if (frameTargetId) {
        initTasks.push(
          (async () => {
            const res = await cdpChannel.sendCommand<{ storageKey?: string }>(
              "Storage.getStorageKeyForFrame",
              { frameId: frameTargetId },
              childSid,
            );
            if (res.storageKey) observedStorageKeys.add(res.storageKey);
          })().catch(() => {}),
        );
      }
      if (useInjectedRuntime) {
        initTasks.push(addInitScriptBestEffort(childSid, SPANA_INJECTED_RUNTIME_SCRIPT));
      }
      await Promise.all(initTasks);
      const postTasks: Promise<unknown>[] = [cdpChannel.reapplyDeviceMetrics(parentSessionId)];
      if (waiting) {
        postTasks.unshift(
          cdpChannel.sendCommand("Runtime.runIfWaitingForDebugger", {}, childSid).catch(() => {}),
        );
      }
      await Promise.all(postTasks);
    })();
  };

  cdpChannel.onEvent("Target.attachedToTarget", (params, parentSessionId) => {
    const targetInfo = params.targetInfo;
    const childSid = params.sessionId;
    if (typeof childSid !== "string") return;
    const waiting = Boolean(params.waitingForDebugger);
    const kind = targetInfo?.type;
    if (kind === "page" && targetInfo) {
      handleAttachedPageTarget(targetInfo, childSid, waiting);
    } else if (kind === "worker" || kind === "service_worker") {
      handleAttachedWorkerTarget(targetInfo?.url, childSid, waiting);
    } else if (kind === "iframe" && targetInfo) {
      handleAttachedIframeTarget(targetInfo, childSid, waiting, parentSessionId);
    } else if (waiting) {
      resumeWaitingDebugger(childSid);
    }
  });

  cdpChannel.onEvent("Target.targetInfoChanged", (params) => {
    const targetInfo = params.targetInfo;
    if (!targetInfo?.targetId || typeof targetInfo.url !== "string") return;
    cdpChannel.updateChildSessionByTargetId(targetInfo.targetId, {
      url: targetInfo.url,
    });
    try {
      const parsed = new URL(targetInfo.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        observedOrigins.add(parsed.origin);
      }
    } catch {
      // ignore non-http(s) URLs
    }
  });

  cdpChannel.onEvent("Target.detachedFromTarget", (params) => {
    if (typeof params.sessionId === "string") {
      workerSessions.delete(params.sessionId);
      cdpChannel.removeChildSession(params.sessionId);
      fetchEnabledSessions.delete(params.sessionId);
      if (activeSlot) {
        const wasActive = activeSlot.sessionId === params.sessionId;
        activeSlot.tabs = activeSlot.tabs.filter((t) => t.sessionId !== params.sessionId);
        if (wasActive && activeSlot.tabs.length > 0) {
          const fallback = activeSlot.tabs[0];
          if (!fallback) return;
          activateSlotTab(activeSlot, fallback);
        } else if (wasActive) {
          slotNeedsHealthCheck = true;
        }
      }
    }
  });
  cdpChannel.onEvent("Target.targetDestroyed", (params) => {
    if (
      activeSlot &&
      typeof params.targetId === "string" &&
      params.targetId === activeSlot.targetId
    ) {
      slotNeedsHealthCheck = true;
    }
  });
  cdpChannel.onEvent("Target.targetCrashed", (params) => {
    if (
      activeSlot &&
      typeof params.targetId === "string" &&
      params.targetId === activeSlot.targetId
    ) {
      slotNeedsHealthCheck = true;
    }
  });

  // Handle JS dialogs (alert/confirm/prompt/beforeunload) via registered custom handler,
  // falling back to safe auto-handling so dialogs never freeze subsequent CDP commands.
  cdpChannel.onEvent("Page.javascriptDialogOpening", (params, sid) => {
    const targetSid = sid ?? null;
    const dialogType = toDialogType(params.type);
    const message = params.message ?? "";
    const defaultValue = params.defaultPrompt ?? "";
    const activeHandler = dialogHandler;
    if (!activeHandler) {
      const accept = dialogType === "beforeunload";
      void cdpChannel
        .sendCommand("Page.handleJavaScriptDialog", { accept }, targetSid)
        .catch(ignoreBestEffortFailure);
      return;
    }

    let handled = false;
    const info: BrowserDialogInfo = {
      type: dialogType,
      message,
      defaultValue,
      accept: async (promptText?: string) => {
        if (handled) return;
        handled = true;
        await cdpChannel.sendCommand(
          "Page.handleJavaScriptDialog",
          {
            accept: true,
            ...ifDefined(promptText, (v) => ({ promptText: v })),
          },
          targetSid,
        );
      },
      dismiss: async () => {
        if (handled) return;
        handled = true;
        await cdpChannel.sendCommand("Page.handleJavaScriptDialog", { accept: false }, targetSid);
      },
    };

    void Promise.resolve(activeHandler(info))
      .catch((err) => {
        console.warn("[cdp-browser] dialog handler failed:", err);
      })
      .finally(() => {
        if (!handled) {
          handled = true;
          void cdpChannel
            .sendCommand(
              "Page.handleJavaScriptDialog",
              { accept: dialogType === "beforeunload" },
              targetSid,
            )
            .catch(ignoreBestEffortFailure);
        }
      });
  });

  type FrameOffset = { x: number; y: number; scaleX: number; scaleY: number };
  // CSS transform: scale(...) and border offsets are read in the page. A detached owner reads
  // as null, so a handle kept for a removed iframe is never trusted.
  const readFrameOffset = async (objectId: string): Promise<FrameOffset | undefined> => {
    const callRes = await cdpChannel.sendCommand<{ result?: { value?: FrameOffset | null } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: `function() {
                if (!this.isConnected) return null;
                var r = this.getBoundingClientRect();
                var win = (this.ownerDocument && this.ownerDocument.defaultView) || window;
                var cs = win && win.getComputedStyle ? win.getComputedStyle(this) : null;
                var bLeft = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
                var bTop = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
                var bRight = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
                var bBottom = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
                var layoutW = this.offsetWidth || (this.clientWidth + bLeft + bRight);
                var layoutH = this.offsetHeight || (this.clientHeight + bTop + bBottom);
                var sx = layoutW > 0 ? (r.width / layoutW) : 1;
                var sy = layoutH > 0 ? (r.height / layoutH) : 1;
                if (!isFinite(sx) || sx <= 0) sx = 1;
                if (!isFinite(sy) || sy <= 0) sy = 1;
                return { x: r.left + bLeft * sx, y: r.top + bTop * sy, scaleX: sx, scaleY: sy };
              }`,
        returnByValue: true,
      },
    );
    return callRes.result?.value ?? undefined;
  };
  const releaseHandle = (objectId: string) => {
    void cdpChannel
      .sendCommand("Runtime.releaseObject", { objectId })
      .catch(ignoreBestEffortFailure);
  };
  // The iframe element of each out-of-process frame (`<sessionId>:<targetId>`): a framed action
  // reads the frame's offset in 1 round trip instead of 4 (it reads it up to 3 times per tap).
  // The geometry itself is always read live; a handle whose document went away is looked up again.
  const frameOwnerHandles = new Map<string, string>();
  const readCachedFrameOffset = async (handleKey: string): Promise<FrameOffset | undefined> => {
    const cached = frameOwnerHandles.get(handleKey);
    if (!cached) return undefined;
    const value = await readFrameOffset(cached).catch(() => undefined);
    if (value) return value;
    frameOwnerHandles.delete(handleKey);
    releaseHandle(cached);
    return undefined;
  };
  const resolveFrameOwnerOffsetViaObject = async (
    objectId: string,
    handleKey: string,
  ): Promise<FrameOffset | undefined> => {
    const value = await readFrameOffset(objectId).catch(() => undefined);
    if (value) frameOwnerHandles.set(handleKey, objectId);
    else releaseHandle(objectId);
    return value;
  };

  const resolveFrameOwnerOffsetViaBoxModel = async (boxParams: {
    backendNodeId?: number;
    nodeId?: number;
  }): Promise<{ x: number; y: number; scaleX: number; scaleY: number } | undefined> => {
    const box = await cdpChannel.sendCommand<{
      model?: { content?: number[]; border?: number[] };
    }>("DOM.getBoxModel", boxParams);
    const quad = box.model?.content ?? box.model?.border;
    if (Array.isArray(quad) && quad.length >= 2) {
      return { x: quad[0] ?? 0, y: quad[1] ?? 0, scaleX: 1, scaleY: 1 };
    }
    return undefined;
  };

  cdpChannel.setFrameOffsetResolver(async (child) => {
    const zero = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
    if (!child.targetId) return zero;
    const handleKey = `${cdpChannel.sessionId ?? ""}:${child.targetId}`;
    const cachedOffset = await readCachedFrameOffset(handleKey);
    if (cachedOffset) return cachedOffset;
    try {
      await cdpChannel.sendCommand("DOM.enable");
      const owner = await cdpChannel.sendCommand<{ backendNodeId?: number; nodeId?: number }>(
        "DOM.getFrameOwner",
        { frameId: child.targetId },
      );
      const boxParams = owner.backendNodeId
        ? { backendNodeId: owner.backendNodeId }
        : ifDefined(owner.nodeId, (nodeId) => ({ nodeId }));
      // Prefer Runtime.callFunctionOn so CSS transform: scale(...) + border offsets are computed accurately
      const resolved = await cdpChannel
        .sendCommand<{ object?: { objectId?: string } }>("DOM.resolveNode", boxParams)
        .catch(() => null);
      if (resolved?.object?.objectId) {
        const viaObject = await resolveFrameOwnerOffsetViaObject(
          resolved.object.objectId,
          handleKey,
        );
        if (viaObject) return viaObject;
      }
      return (await resolveFrameOwnerOffsetViaBoxModel(boxParams)) ?? zero;
    } catch {
      // Cross-origin frame owner unavailable — default to (0, 0)
    }
    return zero;
  });

  // Capture console logs, JS errors, worker WASM traps, and Fetch interception over the single raw WS
  cdpChannel.onEvent("Runtime.consoleAPICalled", (params, sid) => {
    const isWorker = typeof sid === "string" && workerSessions.has(sid);
    if (!isWorker && activeSlot && sid && sid !== activeSlot.sessionId) return;
    const args = params.args ? params.args.map(formatConsoleArg).join(" ") : "";
    browserLogs.log({
      type: params.type ?? "log",
      text: isWorker ? `[worker] ${args}` : args,
      ...ifDefined(params.args?.length, (argumentCount) => ({ argumentCount })),
      timestampMs: Date.now(),
    });
  });

  const recordWasmTrapIfMatched = (
    name: string,
    message: string,
    isWorker: boolean,
    sid: string | undefined,
  ) => {
    if (!isWasmTrapError({ name, message })) return;
    const workerUrl = isWorker && sid ? workerSessions.get(sid) : undefined;
    wasmTraps.push({
      name,
      message,
      source: isWorker ? "worker" : "main",
      ...ifDefined(workerUrl, (url) => ({ workerUrl: url })),
      timestamp: Date.now(),
    });
  };

  cdpChannel.onEvent("Runtime.exceptionThrown", (params, sid) => {
    const isWorker = typeof sid === "string" && workerSessions.has(sid);
    if (!isWorker && activeSlot && sid && sid !== activeSlot.sessionId) return;
    const detail = params.exceptionDetails;
    const name = detail?.exception?.className ?? "Error";
    const message = detail?.exception?.description ?? detail?.text ?? "Uncaught exception";
    browserLogs.error({
      name,
      message: isWorker ? `[worker] ${message}` : message,
    });
    recordWasmTrapIfMatched(name, message, isWorker, sid);
  });

  // Track committed navigation URLs so waitForURL catches rapid redirects (2.13)
  const recordNavUrl = (url: string | undefined, sid?: string) => {
    if (activeSlot && sid && sid !== activeSlot.sessionId) return;
    if (typeof url === "string" && url.length > 0) {
      navigationUrls.push(url);
      if (navigationUrls.length > 50) navigationUrls.shift();
    }
  };
  const handleMainFrameNavigated = (
    frame: { readonly id?: string; readonly url?: string } | undefined,
    sid: string | undefined,
  ) => {
    if (warmList && activeSlot && sid === activeSlot.sessionId) {
      const origin = parseHttpOrigin(frame?.url);
      if (origin) {
        currentTopOrigin = origin;
        warmList.observeFlowOrigin(origin);
      }
    }
    const isMainSession = !activeSlot || !sid || sid === activeSlot.sessionId;
    if (isMainSession && typeof frame?.id === "string") {
      mainFrameId = frame.id;
    }
    recordNavUrl(frame?.url, sid);
  };

  cdpChannel.onEvent("Page.frameNavigated", (params, sid) => {
    if (!params.frame?.parentId) {
      handleMainFrameNavigated(params.frame, sid);
      return;
    }
    hasSubframeNavigation = true;
    const subframeOrigin = parseHttpOrigin(params.frame.url);
    if (subframeOrigin) observedOrigins.add(subframeOrigin);
  });
  cdpChannel.onEvent("Page.navigatedWithinDocument", (params, sid) => {
    recordNavUrl(params.url, sid);
  });
  // Capture main-document HTTP navigation status (200, 404, 500, etc.) for app.lastNavigationStatus()
  if (warmList) {
    const onActiveSlot = (sid?: string) =>
      Boolean(
        activeSlot &&
        sid &&
        (sid === activeSlot.sessionId || activeSlot.tabs.some((t) => t.sessionId === sid)),
      );
    cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
      if (!onActiveSlot(sid) || !currentTopOrigin) return;
      const req = params.request;
      const type = params.type;
      if (!req?.url || typeof params.requestId !== "string" || !isWarmResourceType(type)) {
        return;
      }
      const ok = isCacheableRequest({
        method: req.method ?? "GET",
        url: req.url,
        resourceType: type,
        headers: lowerHeaders(isRecord(req.headers) ? req.headers : undefined),
      });
      if (!ok) return;
      if (warmCandidates.size > 2_000) warmCandidates.clear();
      warmCandidates.set(params.requestId, { url: req.url, type });
    });
    // Decided at loadingFinished: Chromium reports Set-Cookie only in ...ExtraInfo, which can
    // come after responseReceived.
    cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
      const reqId = params.requestId;
      if (!reqId) return;
      const cand = warmCandidates.get(reqId);
      if (!cand) return;
      if (!onActiveSlot(sid)) {
        warmCandidates.delete(reqId);
        return;
      }
      const res = params.response ?? {};
      const headers = lowerHeaders(isRecord(res.headers) ? res.headers : undefined);
      cand.lifetime = cacheableLifetimeMs({ status: Number(res.status), headers, url: cand.url });
      cand.varies = Boolean(headers["vary"]);
      cand.origin = currentTopOrigin;
    });
    cdpChannel.onEvent("Network.responseReceivedExtraInfo", (params) => {
      const cand = params.requestId ? warmCandidates.get(params.requestId) : undefined;
      if (!cand) return;
      const headers = lowerHeaders(isRecord(params.headers) ? params.headers : undefined);
      if (headers["set-cookie"] !== undefined) cand.setsCookie = true;
    });
    cdpChannel.onEvent("Network.loadingFinished", (params) => {
      const reqId = params.requestId;
      if (!reqId) return;
      const cand = warmCandidates.get(reqId);
      if (!cand) return;
      warmCandidates.delete(reqId);
      if (cand.setsCookie) neverWarm.add(cand.url);
      if (neverWarm.has(cand.url) || !cand.origin || !((cand.lifetime ?? 0) >= 60_000)) {
        warmList.remove(cand.url);
        return;
      }
      warmList.add(cand.origin, cand.url, cand.type, Boolean(cand.varies));
    });
    cdpChannel.onEvent("Network.loadingFailed", (params) => {
      if (params.requestId) warmCandidates.delete(params.requestId);
    });
    // The warm-up tab's own document never reaches the server.
    cdpChannel.onEvent("Fetch.requestPaused", (params, sid) => {
      const html = sid ? warmSessions.get(sid) : undefined;
      if (html === undefined || typeof params.requestId !== "string") return;
      void cdpChannel
        .sendCommand(
          "Fetch.fulfillRequest",
          {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "Content-Type", value: "text/html; charset=utf-8" },
              { name: "Cache-Control", value: "no-store" },
            ],
            body: Buffer.from(html, "utf8").toString("base64"),
          },
          sid,
        )
        .catch(ignoreBestEffortFailure);
    });
  }

  cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
    if (activeSlot && sid && sid !== activeSlot.sessionId) return;
    if (params.type !== "Document") return;
    if (mainFrameId && params.frameId && params.frameId !== mainFrameId) return;
    const status = params.response?.status;
    if (typeof status === "number" && Number.isFinite(status)) {
      lastNavigationStatus = status;
    }
  });

  // Dispatch exposed Node bindings called from browser code (3.6)
  cdpChannel.onEvent("Runtime.bindingCalled", (params, sid) => {
    const payloadRaw = params.payload;
    if (typeof payloadRaw !== "string") return;
    const parsed = Option.getOrUndefined(
      Schema.decodeOption(BindingCalledPayloadSchema)(payloadRaw),
    );
    if (!parsed?.id || !parsed.name) return;
    const fn = flowExposedFunctions.get(parsed.name);
    if (!fn) return;
    void (async () => {
      try {
        const val = await fn(...optionalItems(parsed.args));
        const serialized = val === undefined ? "undefined" : JSON.stringify(val);
        await cdpChannel.evaluateOnSession(
          sid ?? activeSlot?.sessionId ?? null,
          `(() => { const p = window.__spanaBindPending?.[${JSON.stringify(parsed.id)}]; if (p) { delete window.__spanaBindPending[${JSON.stringify(parsed.id)}]; p.resolve(${serialized}); } })()`,
        );
      } catch (err) {
        const errMsg = Predicate.isError(err) ? err.message : String(err);
        await cdpChannel
          .evaluateOnSession(
            sid ?? activeSlot?.sessionId ?? null,
            `(() => { const p = window.__spanaBindPending?.[${JSON.stringify(parsed.id)}]; if (p) { delete window.__spanaBindPending[${JSON.stringify(parsed.id)}]; p.reject(new Error(${JSON.stringify(errMsg)})); } })()`,
          )
          .catch(() => {});
      }
    })();
  });

  // Broadcast outgoing requests to app.onRequest / app.waitForRequest listeners (3.8, 3.25)
  // and track visited origins (including iframe/fetch origins) for hot-cache storage reset (1.24).
  const isSessionInActiveSlot = (sid: string | undefined): boolean => {
    if (!activeSlot || !sid) return true;
    return sid === activeSlot.sessionId || activeSlot.tabs.some((t) => t.sessionId === sid);
  };

  cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
    if (!isSessionInActiveSlot(sid)) return;
    const req = params.request;
    if (!req?.url) return;
    const origin = parseHttpOrigin(req.url);
    if (origin) observedOrigins.add(origin);
    if (requestListeners.size === 0) return;
    const info = buildRequestInfo({ ...req, url: req.url }, params.type);
    for (const listener of requestListeners) {
      try {
        listener(info);
      } catch {
        // ignore listener errors
      }
    }
  });

  // HAR (artifacts.har / app.getHAR) from Network events; requests of this driver's tabs and frames only.
  let har: CdpHarRecorder | undefined;
  if (options.recordHar) {
    const { CdpHarRecorder } = yield* Effect.promise(() => import("../channels/cdp-har.js"));
    const harRecorder = new CdpHarRecorder(
      typeof options.recordHar === "object" ? options.recordHar : undefined,
    );
    har = harRecorder;
    const harPage = (sid: string | undefined): string | undefined => {
      if (!activeSlot || !sid) return activeSlot?.tabs[0]?.tabId ?? "page_1";
      if (sid === activeSlot.sessionId) return activeSlot.tabs[0]?.tabId ?? "page_1";
      const tab = activeSlot.tabs.find((t) => t.sessionId === sid);
      if (tab) return tab.tabId;
      return cdpChannel.getChildSessions().some((c) => c.sessionId === sid)
        ? (activeSlot.tabs[0]?.tabId ?? "page_1")
        : undefined;
    };
    const on = (
      event: string,
      fn: (k: string, p: CdpJsonObject, sid: string | undefined) => void,
    ) =>
      cdpChannel.onEvent(event, (p, sid) => {
        const reqId = p["requestId"];
        if (typeof reqId === "string" && reqId.length > 0) {
          fn(makeHarRequestKey(sid, reqId), p, sid);
        }
      });
    on("Network.requestWillBeSent", (k, p, sid) => {
      const page = harPage(sid);
      if (page) harRecorder.onRequestWillBeSent(k, page, p);
    });
    on("Network.requestWillBeSentExtraInfo", (k, p) => harRecorder.onRequestExtraInfo(k, p));
    on("Network.responseReceived", (k, p) => harRecorder.onResponseReceived(k, p));
    on("Network.responseReceivedExtraInfo", (k, p) => harRecorder.onResponseExtraInfo(k, p));
    on("Network.loadingFinished", (k, p, sid) =>
      harRecorder.onLoadingFinished(k, p, () =>
        cdpChannel.sendCommand("Network.getResponseBody", { requestId: p["requestId"] }, sid),
      ),
    );
    on("Network.loadingFailed", (k, p) => harRecorder.onLoadingFailed(k, p));
  }

  cdpChannel.onEvent("Fetch.authRequired", (params, sid) => {
    if (!activeHttpCredentials) return;
    const sessionKey = sid ?? null;
    if (!fetchEnabledSessions.has(sessionKey)) return;
    const reqId = params.requestId;
    if (!reqId) return;
    if (authAttemptedRequestIds.has(reqId)) {
      authAttemptedRequestIds.delete(reqId);
      void cdpChannel
        .sendCommand(
          "Fetch.continueWithAuth",
          {
            requestId: reqId,
            authChallengeResponse: { response: "CancelAuth" },
          },
          sessionKey,
        )
        .catch(ignoreBestEffortFailure);
      return;
    }
    authAttemptedRequestIds.add(reqId);
    if (authAttemptedRequestIds.size > 200) {
      const oldest = authAttemptedRequestIds.values().next().value;
      if (oldest !== undefined) authAttemptedRequestIds.delete(oldest);
    }
    void cdpChannel
      .sendCommand(
        "Fetch.continueWithAuth",
        {
          requestId: reqId,
          authChallengeResponse: {
            response: "ProvideCredentials",
            username: activeHttpCredentials.username,
            password: activeHttpCredentials.password,
          },
        },
        sessionKey,
      )
      .catch(ignoreBestEffortFailure);
  });

  interface PausedRequestOverrides {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string;
  }

  interface PausedRequestState {
    readonly reqId: string;
    readonly sessionKey: string | null;
    readonly resourceType: string | undefined;
    curUrl: string;
    curMethod: string;
    curHeaders: Record<string, string>;
    curPostData: string | null;
    hasOverrides: boolean;
    atResponseStage: boolean;
  }

  const handlePausedResponseStage = (
    reqId: string,
    params: FetchPausedResponseParams,
    sessionKey: string | null,
  ) => {
    const waiter = responseWaiters.get(reqId);
    if (waiter) {
      responseWaiters.delete(reqId);
      waiter(params);
      return;
    }
    void cdpChannel
      .sendCommand("Fetch.continueResponse", { requestId: reqId }, sessionKey)
      .catch(ignoreBestEffortFailure);
  };

  const findMatchingRouteRules = (url: string): CdpRouteRule[] => {
    // Match routes newest-first (LIFO, matching Playwright semantics) so `route.fallback()` can chain cleanly.
    const matchingRules: CdpRouteRule[] = [];
    for (let ri = routeRules.length - 1; ri >= 0; ri--) {
      const candidate = routeRules[ri];
      if (candidate && matchUrl(candidate.matcher, url)) {
        matchingRules.push(candidate);
      }
    }
    return matchingRules;
  };

  const fulfillPausedRequest = async (
    reqId: string,
    sessionKey: string | null,
    resp: BrowserMockResponse,
  ) => {
    const bodyStr = resp.json !== undefined ? JSON.stringify(resp.json) : (resp.body ?? "");
    const bodyB64 = resp.bodyBase64 ?? Buffer.from(bodyStr, "utf8").toString("base64");
    await cdpChannel.sendCommand(
      "Fetch.fulfillRequest",
      {
        requestId: reqId,
        responseCode: resp.status ?? 200,
        responseHeaders: buildFulfillRequestHeaders(resp),
        body: bodyB64,
      },
      sessionKey,
    );
  };

  const shouldAutoRespondCorsPreflight = (
    method: string,
    headers: Record<string, string>,
    firstRule: CdpRouteRule | undefined,
  ): boolean =>
    method.toUpperCase() === "OPTIONS" &&
    Boolean(headers["access-control-request-method"]) &&
    firstRule?.kind !== "block";

  const resolveEffectiveContinueFields = (
    state: PausedRequestState,
    overrides?: PausedRequestOverrides,
  ) => {
    const fallbackUrl = state.hasOverrides ? state.curUrl : undefined;
    const fallbackMethod = state.hasOverrides ? state.curMethod : undefined;
    const fallbackHeaders = state.hasOverrides ? state.curHeaders : undefined;
    const fallbackPostData =
      state.hasOverrides && state.curPostData !== null ? state.curPostData : undefined;
    return {
      url: overrides?.url ?? fallbackUrl,
      method: overrides?.method ?? fallbackMethod,
      headers: overrides?.headers ?? fallbackHeaders,
      postData: overrides?.postData !== undefined ? overrides.postData : fallbackPostData,
    };
  };

  const continuePausedRequest = async (
    state: PausedRequestState,
    overrides?: PausedRequestOverrides,
    interceptResponse = false,
  ) => {
    if (state.atResponseStage) {
      await cdpChannel.sendCommand(
        "Fetch.continueResponse",
        { requestId: state.reqId },
        state.sessionKey,
      );
      return;
    }
    const effective = resolveEffectiveContinueFields(state, overrides);
    await cdpChannel.sendCommand(
      "Fetch.continueRequest",
      {
        requestId: state.reqId,
        ...ifTruthy(effective.url, (val) => ({ url: val })),
        ...ifTruthy(effective.method, (val) => ({ method: val })),
        ...ifTruthy(effective.headers, (val) => ({
          headers: Object.entries(val).map(([name, value]) => ({ name, value })),
        })),
        ...ifDefined(effective.postData, (val) => ({
          postData: Buffer.from(val, "utf8").toString("base64"),
        })),
        ...whenObj(interceptResponse, { interceptResponse: true }),
      },
      state.sessionKey,
    );
  };

  const executeRouteFetch = async (
    state: PausedRequestState,
    overrides?: PausedRequestOverrides,
  ): Promise<BrowserResponseInfo> => {
    if (state.atResponseStage) {
      throw new Error("route.fetch() was already called for this request");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = new Promise<FetchPausedResponseParams>((resolve, reject) => {
      responseWaiters.set(state.reqId, resolve);
      timer = setTimeout(() => {
        responseWaiters.delete(state.reqId);
        reject(new Error(`route.fetch() got no response within 60 s for ${state.curUrl}`));
      }, 60_000);
    });
    await continuePausedRequest(state, overrides, true);
    const paused = await response.finally(() => clearTimeout(timer));
    state.atResponseStage = true;
    if (paused.responseErrorReason !== undefined) {
      throw new Error(`route.fetch() failed: ${paused.responseErrorReason}`);
    }
    const got = await cdpChannel.sendCommand<{ body: string; base64Encoded: boolean }>(
      "Fetch.getResponseBody",
      { requestId: state.reqId },
      state.sessionKey,
    );
    const bytes = Buffer.from(got.body, got.base64Encoded ? "base64" : "utf8");
    const text = bytes.toString("utf8");
    return {
      url: overrides?.url ?? state.curUrl,
      status: paused.responseStatusCode ?? 0,
      statusText: paused.responseStatusText ?? "",
      headers: parseFetchResponseHeaders(paused.responseHeaders),
      method: overrides?.method ?? state.curMethod,
      body: async () => text,
      json: async () => uncheckedCast(Schema.decodeSync(CdpJsonFromString)(text)),
      bodyBytes: async () => new Uint8Array(bytes),
    };
  };

  const applyFallbackOverrides = (
    state: PausedRequestState,
    overrides: PausedRequestOverrides | undefined,
  ) => {
    if (!overrides) return;
    state.hasOverrides = true;
    if (overrides.url) state.curUrl = overrides.url;
    if (overrides.method) state.curMethod = overrides.method;
    if (overrides.headers) state.curHeaders = { ...state.curHeaders, ...overrides.headers };
    if (overrides.postData !== undefined) state.curPostData = overrides.postData;
  };

  const runRouteHandlerRule = async (
    state: PausedRequestState,
    handler: BrowserRouteHandler,
    onFallback: () => Promise<void>,
  ) => {
    const postDataSnapshot = state.curPostData;
    const reqInfo: BrowserRequestInfo = {
      url: state.curUrl,
      method: state.curMethod,
      headers: { ...state.curHeaders },
      ...ifDefined(state.resourceType, (value) => ({ resourceType: value })),
      postData: () => postDataSnapshot,
      postDataJSON: () => uncheckedCast(parseJsonOrNull(postDataSnapshot)),
    };
    const flags = { handled: false, fellBack: false };
    const routeObj: BrowserRoute = {
      request: () => reqInfo,
      continue: async (overrides) => {
        if (flags.handled) return;
        flags.handled = true;
        await continuePausedRequest(state, overrides);
      },
      fallback: async (overrides) => {
        if (flags.handled) return;
        flags.handled = true;
        flags.fellBack = true;
        applyFallbackOverrides(state, overrides);
        await onFallback();
      },
      abort: async (errorCode) => {
        if (flags.handled) return;
        flags.handled = true;
        await cdpChannel.sendCommand(
          "Fetch.failRequest",
          { requestId: state.reqId, errorReason: cdpErrorReason(errorCode) },
          state.sessionKey,
        );
      },
      fulfill: async (response) => {
        if (flags.handled) return;
        flags.handled = true;
        await fulfillPausedRequest(state.reqId, state.sessionKey, response);
      },
      // Through the browser, as Playwright does: the request keeps the page's cookies, TLS
      // trust and proxy, and the response is read at the response stage. A later
      // route.continue() then hands that very response to the page, untouched.
      fetch: (overrides) => executeRouteFetch(state, overrides),
    };
    try {
      await handler(routeObj);
    } catch {
      // Fall through to continue if handler threw before resolving
    } finally {
      if (!flags.handled && !flags.fellBack) {
        flags.handled = true;
        await continuePausedRequest(state).catch(() => {});
      }
    }
  };

  const dispatchPausedRouteRules = async (
    state: PausedRequestState,
    matchingRules: readonly CdpRouteRule[],
    idx: number,
  ): Promise<void> => {
    if (idx >= matchingRules.length) {
      await continuePausedRequest(state).catch(() => {});
      return;
    }
    const rule = matchingRules[idx];
    if (!rule) return;
    if (rule.kind === "block") {
      await cdpChannel
        .sendCommand(
          "Fetch.failRequest",
          { requestId: state.reqId, errorReason: "BlockedByClient" },
          state.sessionKey,
        )
        .catch(() => {});
      return;
    }
    if (rule.kind === "mock") {
      await fulfillPausedRequest(state.reqId, state.sessionKey, rule.response ?? {}).catch(
        () => {},
      );
      return;
    }
    if (rule.handler) {
      await runRouteHandlerRule(state, rule.handler, () =>
        dispatchPausedRouteRules(state, matchingRules, idx + 1),
      );
    }
  };

  const handlePausedRequestStage = (
    reqId: string,
    sessionKey: string | null,
    params: {
      readonly request?: {
        readonly url?: string;
        readonly method?: string;
        readonly headers?: CdpJsonValue;
        readonly postData?: CdpJsonValue;
      };
      readonly resourceType?: string;
    },
  ) => {
    const reqObj = params.request ?? {};
    const url = reqObj.url ?? "";
    const matchingRules = findMatchingRouteRules(url);
    if (matchingRules.length === 0) {
      void cdpChannel
        .sendCommand("Fetch.continueRequest", { requestId: reqId }, sessionKey)
        .catch(ignoreBestEffortFailure);
      return;
    }
    const curMethod = reqObj.method ?? "GET";
    const curHeaders = normalizeCdpHeaders(reqObj.headers);
    if (shouldAutoRespondCorsPreflight(curMethod, curHeaders, matchingRules[0])) {
      void cdpChannel
        .sendCommand(
          "Fetch.fulfillRequest",
          {
            requestId: reqId,
            responseCode: 204,
            responsePhrase: "No Content",
            responseHeaders: buildCorsPreflightHeaders(curHeaders),
            body: "",
          },
          sessionKey,
        )
        .catch(ignoreBestEffortFailure);
      return;
    }
    const state: PausedRequestState = {
      reqId,
      sessionKey,
      resourceType:
        typeof params.resourceType === "string" ? params.resourceType.toLowerCase() : undefined,
      curUrl: url,
      curMethod,
      curHeaders,
      curPostData: typeof reqObj.postData === "string" ? reqObj.postData : null,
      hasOverrides: false,
      atResponseStage: false,
    };
    void dispatchPausedRouteRules(state, matchingRules, 0);
  };

  cdpChannel.onEvent("Fetch.requestPaused", (params, sid) => {
    const sessionKey = sid ?? null;
    const reqId = params.requestId;
    if (!fetchEnabledSessions.has(sessionKey) || !reqId) return;
    if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) {
      handlePausedResponseStage(reqId, params, sessionKey);
      return;
    }
    handlePausedRequestStage(reqId, sessionKey, params);
  });

  // Sanitize default headless `HeadlessChrome/` → `Chrome/` UA so sites using real-browser
  // UA detection / redirects / bot checks behave identically to regular Chrome unless the user
  // explicitly provided `emulation.userAgent` or `--user-agent=...`.
  if (!hasExplicitUserAgent) {
    const browserVer = yield* Effect.tryPromise({
      try: () =>
        cdpChannel.sendCommand<{ userAgent?: string }>("Browser.getVersion", {}, null, 2_000),
      catch: (error) =>
        new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logDebug(`cdp Browser.getVersion fallback: ${String(error)}`),
      ),
      Effect.orElseSucceed(() => null),
    );
    const rawUa = browserVer?.userAgent;
    if (rawUa && /HeadlessChrome\//i.test(rawUa)) {
      defaultCleanUserAgent = rawUa.replaceAll(/HeadlessChrome\//gi, "Chrome/");
      cachedUserAgent = defaultCleanUserAgent;
    }
  }

  if (useContexts) {
    yield* Effect.tryPromise({
      try: () =>
        Promise.all([
          cdpChannel
            .sendCommand(
              "Target.setDiscoverTargets",
              {
                discover: true,
                filter: [{ type: "page" }, { type: "iframe" }],
              },
              null,
            )
            .catch(() => {}),
          // Auto-attach popup pages paused at birth (`waitForDebuggerOnStart: true`) on top-level
          // drivers so Network.enable, clean UA, routes, and init scripts install before byte 0.
          // Skip on ephemeral child contexts (`_markClosedOnKill`) so closing a child context's
          // WebSocket never detaches from the parent context's page (preserves WebAuthn — 2.14).
          ...whenItemsLazy(!options["_markClosedOnKill"], () => [
            cdpChannel
              .sendCommand(
                "Target.setAutoAttach",
                {
                  autoAttach: true,
                  waitForDebuggerOnStart: true,
                  flatten: true,
                  filter: [{ type: "page", exclude: false }],
                },
                null,
              )
              .catch(() => {}),
          ]),
        ]),
      catch: () => new DriverError({ message: "Failed to enable Target.setDiscoverTargets" }),
    }).pipe(
      Effect.tapError((error) => Effect.logDebug(error.message)),
      Effect.ignore,
    );
    activeSlot = yield* Effect.tryPromise({
      try: () => createContextSlot(options.storageState),
      catch: (e) =>
        new DriverError({
          message: `Failed to create direct CDP browser context: ${formatError(e)}`,
        }),
    });
    cdpChannel.setSessionId(activeSlot.sessionId);
    activeAuthenticatorId = activeSlot.authenticatorId;
  } else if (defaultCleanUserAgent) {
    yield* Effect.tryPromise({
      try: () =>
        cdpChannel.sendCommand(
          "Emulation.setUserAgentOverride",
          { userAgent: defaultCleanUserAgent },
          null,
        ),
      catch: (error) =>
        new DriverError({ message: Predicate.isError(error) ? error.message : String(error) }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logDebug(`cdp Emulation.setUserAgentOverride fallback: ${String(error)}`),
      ),
      Effect.ignore,
    );
  }

  const resolveUrlAsync = async (rawUrl: string): Promise<string> => {
    if (isDirectNavigationUrl(rawUrl)) return rawUrl;
    if (options.baseUrl && options.baseUrl !== "about:blank") {
      return resolveAgainstBaseUrl(rawUrl, options.baseUrl);
    }
    const cur = await cdpChannel
      .evaluate<string>(
        "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
      )
      .catch(() => "");
    const currentOrigin = parseHttpOrigin(cur);
    if (currentOrigin) {
      try {
        return new URL(rawUrl, currentOrigin).toString();
      } catch {
        // fall through
      }
    }
    return rawUrl;
  };

  /**
   * Clicks `openerObjectId` (with a user gesture, so `input.click()` in its handler may open a
   * picker) while file choosers are intercepted, and returns the file input of the chooser it
   * opened. Throws when none opens within `timeoutMs`.
   */
  const objectIdOfFileChooserOpenedBy = async (
    openerObjectId: string,
    selector: Selector,
    timeoutMs: number,
  ): Promise<string> => {
    await cdpChannel.sendCommand("Page.enable").catch(() => {});
    await cdpChannel.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
    let off: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const opened = new Promise<number>((resolve, reject) => {
        off = cdpChannel.onEvent("Page.fileChooserOpened", (params) => {
          const backendNodeId = params.backendNodeId ?? 0;
          if (backendNodeId > 0) resolve(backendNodeId);
        });
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `uploadFile(): ${JSON.stringify(selector)} is not a file input or the label of one, has no file input inside, and opened no file chooser when clicked within ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
      });
      opened.catch(handledByLaterAwait);
      await cdpChannel.sendCommand("Runtime.callFunctionOn", {
        objectId: openerObjectId,
        functionDeclaration: "function() { this.click(); }",
        userGesture: true,
        awaitPromise: false,
      });
      const backendNodeId = await opened;
      const resolved = await cdpChannel.sendCommand<{
        object?: { objectId?: string };
      }>("DOM.resolveNode", { backendNodeId });
      const inputObjectId = resolved.object?.objectId;
      if (!inputObjectId) throw new Error("uploadFile(): the opened file chooser's input is gone");
      return inputObjectId;
    } finally {
      if (timer) clearTimeout(timer);
      off?.();
      await cdpChannel
        .sendCommand("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => {});
    }
  };

  const ensureDownloadBehaviorForActiveContext = async (): Promise<void> => {
    if (!downloadDir) {
      const dlBaseDir = process.platform === "linux" && tmpdir().length > 40 ? "/tmp" : tmpdir();
      downloadDir = mkdtempSync(join(dlBaseDir, "spana-cdp-dl-"));
    }
    const ctxId = activeSlot?.browserContextId;
    const ctxKey = ctxId ?? "__default__";
    if (downloadConfiguredContexts.has(ctxKey)) return;
    await cdpChannel.sendCommand(
      "Browser.setDownloadBehavior",
      {
        behavior: "allowAndName",
        downloadPath: downloadDir,
        eventsEnabled: true,
        ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
      },
      null,
    );
    downloadConfiguredContexts.add(ctxKey);
  };

  const runStallRecoveredNavigation = async (target: string, targetSid: string | undefined) => {
    const navRes = await navigateWithStallRecovery(cdpChannel, target, {
      eventSessionId: targetSid,
      timeoutMs: navigationTimeoutMs,
      log: console.warn,
    });
    if (navRes?.frameId) mainFrameId = navRes.frameId;
    if (navRes?.errorText && navRes.errorText !== "net::ERR_ABORTED") {
      throw new Error(`Navigation to "${target}" failed: ${navRes.errorText}`);
    }
    return navRes;
  };

  const createNavCommitTracker = (targetSid: string | undefined) => {
    let targetFrameCommitted = false;
    let expectedLoaderId: string | undefined;
    const seenLoaderIds = new Set<string>();
    const matchesTargetSession = (sid: string | undefined) =>
      !targetSid || !sid || sid === targetSid;
    const recordFrameCommit = (loaderId: string | undefined, frameUrl: string) => {
      if (loaderId) seenLoaderIds.add(loaderId);
      if (expectedLoaderId) {
        if (loaderId === expectedLoaderId || isNonBlankUrl(frameUrl)) targetFrameCommitted = true;
        return;
      }
      if (frameUrl !== "about:blank") targetFrameCommitted = true;
    };
    const unsub = cdpChannel.onEvent("Page.frameNavigated", (params, sid) => {
      if (!matchesTargetSession(sid) || params.frame?.parentId) return;
      const loaderId =
        typeof params.frame?.loaderId === "string" ? params.frame.loaderId : undefined;
      const frameUrl = typeof params.frame?.url === "string" ? params.frame.url : "";
      recordFrameCommit(loaderId, frameUrl);
    });
    return {
      isCommitted: () => targetFrameCommitted,
      setExpectedLoaderId: (loaderId: string) => {
        expectedLoaderId = loaderId;
        if (seenLoaderIds.has(loaderId)) targetFrameCommitted = true;
      },
      unsub,
    };
  };

  const navigateWithLifecycleWait = async (
    target: string,
    targetSid: string | undefined,
    waitUntil: "domcontentloaded" | "load" | "networkidle",
  ) => {
    const eventName =
      waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
    const tracker = createNavCommitTracker(targetSid);
    const navStart = Date.now();
    const waiter = cdpChannel.waitForEventCancellable(
      eventName,
      navigationTimeoutMs,
      (_p, sid) => (!targetSid || !sid || sid === targetSid) && tracker.isCommitted(),
    );
    waiter.promise.catch(handledByLaterAwait);
    try {
      const navRes = await runStallRecoveredNavigation(target, targetSid);
      if (!navRes?.loaderId) return;
      tracker.setExpectedLoaderId(navRes.loaderId);
      try {
        await waiter.promise;
      } catch (waitErr) {
        const elapsed = Date.now() - navStart;
        throw new Error(
          `Navigation to "${target}" timed out waiting for ${waitUntil} after ${elapsed}ms (navigationTimeout: ${navigationTimeoutMs}ms): ${formatError(waitErr)}`,
          { cause: waitErr },
        );
      }
    } finally {
      tracker.unsub();
      waiter.cancel();
    }
  };

  const navigate = async (rawUrl: string) => {
    hydratedResetReadyOrigin = null;
    const target = await resolveUrlAsync(rawUrl);
    lastNavigationStatus = null;
    if (!useContexts) {
      await cdpChannel.sendCommand("Page.enable").catch(() => {});
      const navRes = await navigateWithStallRecovery(cdpChannel, target, {
        timeoutMs: navigationTimeoutMs,
        log: console.warn,
      });
      if (navRes?.frameId) mainFrameId = navRes.frameId;
      return;
    }

    const waitUntil = options.waitUntil ?? "domcontentloaded";
    const targetSid = activeSlot?.sessionId;
    if (target === "about:blank") {
      if (isAtBlank) return;
      await cdpChannel
        .sendCommand(
          "Page.navigate",
          { url: target },
          undefined,
          Math.min(4_000, navigationTimeoutMs),
        )
        .catch(() => {});
      isAtBlank = true;
      return;
    }
    isAtBlank = false;
    if (waitUntil === "commit") {
      await runStallRecoveredNavigation(target, targetSid);
      return;
    }
    await navigateWithLifecycleWait(target, targetSid, waitUntil);
    // Pre-warm the next fresh context AFTER navigation settles so renderer spawn
    // never contends with the active flow's page load!
    schedulePrefetch();
  };

  const ensureFetchIntercept = async () => {
    // Refresh every session where Spana enabled Fetch, not only the currently selected tab.
    // Otherwise removing a broad route can leave an already-enabled session over-intercepted.
    const sessionSet = new Set<string | null>(fetchEnabledSessions);
    if (activeSlot) {
      sessionSet.add(activeSlot.sessionId);
      for (const tab of activeSlot.tabs) sessionSet.add(tab.sessionId);
    } else {
      sessionSet.add(null);
    }
    const sessions = Array.from(sessionSet);
    const enableParams = buildFetchEnableParams();
    for (const sid of sessions) fetchEnabledSessions.add(sid);
    await Promise.all(
      sessions.map((sid) =>
        cdpChannel.sendCommand("Fetch.enable", enableParams, sid).catch(() => {
          fetchEnabledSessions.delete(sid);
        }),
      ),
    );
  };

  const disableAllFetchInterception = async () => {
    if (activeHttpCredentials) {
      // Keep Fetch enabled when httpCredentials is configured so authRequired keeps working across flows
      return;
    }
    if (fetchEnabledSessions.size === 0) return;
    const sessions = Array.from(fetchEnabledSessions);
    fetchEnabledSessions.clear();
    await Promise.all(
      sessions.map((sid) => cdpChannel.sendCommand("Fetch.disable", {}, sid).catch(() => {})),
    );
  };

  interface FrameTreeEntry {
    readonly frame?: { readonly id?: string; readonly url?: string };
    readonly childFrames?: readonly FrameTreeEntry[];
  }

  const clearAllDirtyFlags = () => {
    hasDeviceMetricsDirty = false;
    hasTouchEmulationDirty = false;
    hasUserAgentDirty = false;
    hasLocaleDirty = false;
    hasEmulatedMediaDirty = false;
    hasTimezoneDirty = false;
    hasNetworkConditionsDirty = false;
    permissionsMutated = false;
    grantedPermissions.clear();
    geolocationMutated = false;
    slotNeedsHealthCheck = false;
  };

  const reattachVirtualAuthenticator = async (
    slot: CdpContextSlot,
    authOpts: VirtualAuthenticatorOptions | undefined,
    disableFirst: boolean,
  ) => {
    if (disableFirst) {
      await cdpChannel.sendCommand("WebAuthn.disable", {}, slot.sessionId).catch(() => {});
    }
    slot.authenticatorId = await attachVirtualAuthenticatorForSession(
      slot.sessionId,
      authOpts,
    ).catch(() => undefined);
  };

  const ensureVirtualAuthenticatorForSlot = async (
    slot: CdpContextSlot,
    clearExisting: boolean,
  ) => {
    if (!options.virtualAuthenticator) {
      activeAuthenticatorId = slot.authenticatorId;
      return;
    }
    const authOpts =
      typeof options.virtualAuthenticator === "object" ? options.virtualAuthenticator : undefined;
    // Always ensure WebAuthn is enabled (idempotent in CDP) — 2.16
    await cdpChannel
      .sendCommand("WebAuthn.enable", { enableUI: false }, slot.sessionId)
      .catch(() => {});
    if (!slot.authenticatorId) {
      await reattachVirtualAuthenticator(slot, authOpts, false);
    } else if (clearExisting) {
      try {
        await cdpChannel.sendCommand(
          "WebAuthn.clearCredentials",
          { authenticatorId: slot.authenticatorId },
          slot.sessionId,
        );
      } catch {
        // Authenticator or WebAuthn domain was reset — disable first so no stray
        // virtual authenticator can survive alongside the newly attached one.
        await reattachVirtualAuthenticator(slot, authOpts, true);
      }
    }
    setSlotAuthenticatorId(slot, slot.authenticatorId);
  };

  const syncSlotAuthenticator = async (
    slot: CdpContextSlot | undefined,
    clearExisting: boolean,
  ) => {
    if (!slot) return;
    if (options.virtualAuthenticator) {
      await ensureVirtualAuthenticatorForSlot(slot, clearExisting);
      return;
    }
    activeAuthenticatorId = slot.authenticatorId;
  };

  const checkSessionAlive = (sid: string): Promise<boolean> =>
    cdpChannel
      .sendCommand("Runtime.evaluate", { expression: "1", returnByValue: true }, sid, 2_000)
      .then(
        () => true,
        () => false,
      );

  const trySwitchToSurvivingTab = async (slot: CdpContextSlot): Promise<boolean> => {
    for (const tab of slot.tabs.slice()) {
      if (tab.sessionId !== slot.sessionId && (await checkSessionAlive(tab.sessionId))) {
        activateSlotTab(slot, tab);
        return true;
      }
    }
    return false;
  };

  const recreatePrimaryTabInSlot = async (slot: CdpContextSlot): Promise<void> => {
    const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
      "Target.createTarget",
      {
        url: "about:blank",
        browserContextId: slot.browserContextId,
        width: initialWidth,
        height: initialHeight,
      },
      null,
    );
    const existing = slot.tabs.find((t) => t.targetId === targetRes.targetId);
    let sid = existing?.sessionId;
    if (!sid) {
      const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId: targetRes.targetId, flatten: true },
        null,
      );
      sid = attachRes.sessionId;
    }
    const authId = await configureSession(sid, options.storageState, false);
    const recreatedTab: CdpTabEntry = {
      tabId: existing?.tabId ?? `tab-${nextTabSeq++}`,
      targetId: targetRes.targetId,
      sessionId: sid,
      authenticatorId: authId,
    };
    slot.tabs = [recreatedTab];
    activateSlotTab(slot, recreatedTab);
    isAtBlank = true;
  };

  const ensureActiveSlotHealthy = async (): Promise<boolean> => {
    if (!activeSlot) return false;
    if (activeSlot.tabs.length > 0 && (await checkSessionAlive(activeSlot.sessionId))) {
      return true;
    }
    if (await trySwitchToSurvivingTab(activeSlot)) return true;
    try {
      await recreatePrimaryTabInSlot(activeSlot);
      return false;
    } catch {
      // Browser context itself is gone — recreate the full slot
      activeSlot = await createContextSlot(options.storageState);
      cdpChannel.setSessionId(activeSlot.sessionId);
      activeAuthenticatorId = activeSlot.authenticatorId;
      isAtBlank = true;
      return false;
    }
  };

  const collectFlowVisitedStateAndResetMemory = () => {
    const visitedOrigins = new Set<string>(observedOrigins);
    observedOrigins.clear();
    const visitedStorageKeys = new Set<string>(observedStorageKeys);
    observedStorageKeys.clear();
    const activeChildSessions = cdpChannel.getChildSessions();
    for (const u of navigationUrls) {
      const origin = parseHttpOrigin(u);
      if (origin) visitedOrigins.add(origin);
    }
    browserLogs.clear();
    wasmTraps.length = 0;
    har?.reset();
    navigationUrls.length = 0;
    lastNavigationStatus = null;
    authAttemptedRequestIds.clear();
    dialogHandler = null;
    routeRules.length = 0;
    currentNetworkConditions = undefined;
    heldModifiers = 0;
    pressedMouseButtons = 0;
    lastMouseX = 0;
    lastMouseY = 0;
    width = initialWidth;
    height = initialHeight;
    currentDeviceScaleFactor = initialDeviceScaleFactor;
    currentMobile = initialMobile;
    currentHasTouch = initialHasTouch;
    activeUserAgent = options.emulation?.userAgent;
    activeLocale = options.emulation?.locale;
    const hadSubframeNavigation = hasSubframeNavigation;
    hasSubframeNavigation = false;
    return { visitedOrigins, visitedStorageKeys, activeChildSessions, hadSubframeNavigation };
  };

  const collectSubframeOriginsAndStorageKeys = async (
    slot: CdpContextSlot,
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
    visitedOrigins: Set<string>,
    visitedStorageKeys: Set<string>,
  ) => {
    const frameIdsToQuery: Array<{ frameId: string; sid: string }> = [];
    const frameTreeRes = await cdpChannel
      .sendCommand<{ frameTree?: FrameTreeEntry }>("Page.getFrameTree", {}, slot.sessionId, 1_500)
      .catch(() => null);
    const activeSid = slot.sessionId;
    const collectFrameOrigins = (node: FrameTreeEntry | undefined) => {
      if (!node) return;
      if (typeof node.frame?.id === "string") {
        frameIdsToQuery.push({ frameId: node.frame.id, sid: activeSid });
      }
      const origin = parseHttpOrigin(node.frame?.url);
      if (origin) visitedOrigins.add(origin);
      if (Array.isArray(node.childFrames)) {
        for (const child of node.childFrames) collectFrameOrigins(child);
      }
    };
    collectFrameOrigins(frameTreeRes?.frameTree);
    for (const child of activeChildSessions) {
      if (child.targetId) {
        frameIdsToQuery.push({ frameId: child.targetId, sid: child.sessionId });
      }
      const origin = parseHttpOrigin(child.url);
      if (origin) visitedOrigins.add(origin);
    }
    if (frameIdsToQuery.length === 0) return;
    const skResults = await Promise.all(
      frameIdsToQuery.map(({ frameId, sid }) =>
        cdpChannel
          .sendCommand<{ storageKey?: string }>(
            "Storage.getStorageKeyForFrame",
            { frameId },
            sid,
            1_000,
          )
          .catch(() => null),
      ),
    );
    for (const res of skResults) {
      if (res?.storageKey) visitedStorageKeys.add(res.storageKey);
    }
  };

  const wipeChildSessionsInPageStorage = async (
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
  ) => {
    if (activeChildSessions.length === 0) return;
    await Promise.all(
      activeChildSessions.map((child) =>
        cdpChannel
          .sendCommand(
            "Runtime.evaluate",
            {
              expression: "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
              returnByValue: true,
            },
            child.sessionId,
            500,
          )
          .catch(() => {}),
      ),
    );
  };

  const clearInPageStorageAndNavigateToBlank = async (): Promise<boolean> => {
    await cdpChannel
      .evaluateFast(
        `(async () => {
                            ${UNINSTALL_CLOCK_SNIPPET}
                            try { localStorage.clear(); sessionStorage.clear(); } catch {}
                            ${OPFS_WIPE_SNIPPET}
                          })()`,
      )
      .catch(() => {});
    const targetSid = activeSlot?.sessionId;
    const blankWaiter = cdpChannel.waitForEventCancellable(
      "Page.domContentEventFired",
      1_500,
      (_p, sid) => !targetSid || !sid || sid === targetSid,
    );
    blankWaiter.promise.catch(handledByLaterAwait);
    try {
      const navigated = await cdpChannel
        .sendCommand("Page.navigate", { url: "about:blank" }, undefined, 4_000)
        .then(
          () => true,
          () => false,
        );
      if (!navigated) return false;
      await blankWaiter.promise.catch(() => {});
      isAtBlank = true;
      return true;
    } finally {
      blankWaiter.cancel();
    }
  };

  /** Keep tab 0 of the slot and close the rest (the closes run in the returned promises). */
  const closeExtraSlotTabs = (slot: CdpContextSlot): Array<Promise<unknown>> => {
    const primaryTab = slot.tabs[0];
    if (slot.tabs.length <= 1 || !primaryTab) return [];
    const extraTabs = slot.tabs.slice(1);
    slot.tabs = [primaryTab];
    activateSlotTab(slot, primaryTab);
    return extraTabs.map((extra) =>
      cdpChannel
        .sendCommand("Target.closeTarget", { targetId: extra.targetId }, null)
        .catch(() => {}),
    );
  };

  const prepareHotCacheSlotAtBlank = async (slot: CdpContextSlot): Promise<boolean> => {
    const preResetOps = closeExtraSlotTabs(slot);
    let blankNavFailed = false;
    if (!isAtBlank) {
      preResetOps.push(
        (async () => {
          if (!(await clearInPageStorageAndNavigateToBlank())) blankNavFailed = true;
        })(),
      );
    }
    if (preResetOps.length > 0) {
      await Promise.all(preResetOps);
    }
    return blankNavFailed;
  };

  const clearHotCacheStorageAndEmulation = async (
    visitedOrigins: Set<string>,
    visitedStorageKeys: Set<string>,
  ) => {
    const resetOps: Array<Promise<unknown>> = [
      cdpChannel.sendCommand("Network.clearBrowserCookies", {}, undefined, 2_000).catch(() => {}),
    ];
    const storageTypes =
      "cookies,local_storage,session_storage,indexeddb,cache_storage,service_workers,file_systems";
    for (const origin of visitedOrigins) {
      resetOps.push(
        cdpChannel
          .sendCommand("Storage.clearDataForOrigin", { origin, storageTypes }, undefined, 2_000)
          .catch(() => {}),
      );
    }
    for (const storageKey of visitedStorageKeys) {
      resetOps.push(
        cdpChannel
          .sendCommand(
            "Storage.clearDataForStorageKey",
            { storageKey, storageTypes },
            undefined,
            2_000,
          )
          .catch(() => {}),
      );
    }
    if (fetchEnabledSessions.size > 0 && !activeHttpCredentials) {
      resetOps.push(disableAllFetchInterception());
    }
    pushEmulationResets(resetOps);
    await Promise.all(resetOps);
    await restoreStorageStateCookies();
  };

  const restoreStorageStateCookies = async () => {
    if (!options.storageState) return;
    const state = await loadStorageStateFile(options.storageState);
    if (state?.cookies && state.cookies.length > 0) {
      await cdpChannel
        .sendCommand("Network.setCookies", { cookies: state.cookies })
        .catch(() => {});
    }
  };

  /**
   * Hydrated reset in the live page: clear its storage and run the app's reset hook
   * (`hydratedResetScript`, else `window.__spanaReset()`). The page's origin when a hook ran.
   */
  const runHydratedPageReset = async (): Promise<string | null> => {
    if (isAtBlank) return null;
    const customReset = options.hydratedResetScript;
    const hookSnippet = customReset
      ? `await (${customReset}); ranHook = true;`
      : `if (typeof window.__spanaReset === "function") { await window.__spanaReset(); ranHook = true; }`;
    const res = await cdpChannel
      .evaluateFast<{ ranHook: boolean; origin: string | null } | null>(
        `(async () => {
          ${UNINSTALL_CLOCK_SNIPPET}
          try { localStorage.clear(); sessionStorage.clear(); } catch {}
          ${OPFS_WIPE_SNIPPET}
          let ranHook = false;
          ${hookSnippet}
          const origin = location.protocol === "http:" || location.protocol === "https:" ? location.origin : null;
          return { ranHook, origin };
        })()`,
      )
      .catch(() => null);
    return res?.ranHook ? res.origin : null;
  };

  /** Like the hot-cache reset, but tab 0 keeps its live document (no about:blank). */
  const resetHealthyHydratedSlot = async (
    slot: CdpContextSlot,
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
  ) => {
    await Promise.all([
      wipeChildSessionsInPageStorage(activeChildSessions),
      ...closeExtraSlotTabs(slot),
    ]);
    cdpChannel.clearChildSessions();
    const resetOps: Array<Promise<unknown>> = [
      cdpChannel.sendCommand("Network.clearBrowserCookies", {}, undefined, 2_000).catch(() => {}),
    ];
    if (fetchEnabledSessions.size > 0 && !activeHttpCredentials) {
      resetOps.push(disableAllFetchInterception());
    }
    pushEmulationResets(resetOps);
    const [readyOrigin] = await Promise.all([runHydratedPageReset(), ...resetOps]);
    hydratedResetReadyOrigin = readyOrigin;
    await restoreStorageStateCookies();
  };

  const hydratedPageReady = (target: string, deepLink: string | undefined): boolean => {
    const readyOrigin = hydratedResetReadyOrigin;
    if (contextIsolation !== "hydrated" || !readyOrigin || deepLink || isAtBlank) return false;
    try {
      return new URL(target).origin === readyOrigin;
    } catch {
      return false; // Not a URL: navigate as usual.
    }
  };

  const resetHydratedSlotForFlow = async (
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
  ) => {
    if (!activeSlot) return;
    const needsHealth = slotNeedsHealthCheck || activeSlot.tabs.length === 0;
    const slotWasHealthy = needsHealth ? await ensureActiveSlotHealthy() : true;
    slotNeedsHealthCheck = false;
    if (slotWasHealthy) {
      await resetHealthyHydratedSlot(activeSlot, activeChildSessions);
    } else {
      cdpChannel.clearChildSessions();
      await disableAllFetchInterception();
      clearAllDirtyFlags();
    }
    await syncSlotAuthenticator(activeSlot, true);
  };

  const resetHealthyHotCacheSlot = async (
    slot: CdpContextSlot,
    hadSubframeNavigation: boolean,
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
    visitedOrigins: Set<string>,
    visitedStorageKeys: Set<string>,
  ): Promise<boolean> => {
    if (hadSubframeNavigation || activeChildSessions.length > 0) {
      await collectSubframeOriginsAndStorageKeys(
        slot,
        activeChildSessions,
        visitedOrigins,
        visitedStorageKeys,
      );
    }
    await wipeChildSessionsInPageStorage(activeChildSessions);
    const blankNavFailed = await prepareHotCacheSlotAtBlank(slot);
    if (blankNavFailed && !(await ensureActiveSlotHealthy())) {
      cdpChannel.clearChildSessions();
      await disableAllFetchInterception();
      clearAllDirtyFlags();
      return false;
    }
    cdpChannel.clearChildSessions();
    await clearHotCacheStorageAndEmulation(visitedOrigins, visitedStorageKeys);
    return true;
  };

  const resetHotCacheSlotForFlow = async (
    hadSubframeNavigation: boolean,
    activeChildSessions: ReturnType<typeof cdpChannel.getChildSessions>,
    visitedOrigins: Set<string>,
    visitedStorageKeys: Set<string>,
  ) => {
    if (!activeSlot) return;
    const needsHealth = slotNeedsHealthCheck || activeSlot.tabs.length === 0;
    const slotWasHealthy = needsHealth ? await ensureActiveSlotHealthy() : true;
    slotNeedsHealthCheck = false;
    if (slotWasHealthy) {
      await resetHealthyHotCacheSlot(
        activeSlot,
        hadSubframeNavigation,
        activeChildSessions,
        visitedOrigins,
        visitedStorageKeys,
      );
    } else {
      cdpChannel.clearChildSessions();
      await disableAllFetchInterception();
      clearAllDirtyFlags();
    }
    await syncSlotAuthenticator(activeSlot, true);
  };

  const rotateFreshContextSlotForFlow = async () => {
    cdpChannel.clearChildSessions();
    await disableAllFetchInterception();
    clearAllDirtyFlags();
    width = initialWidth;
    height = initialHeight;
    currentDeviceScaleFactor = initialDeviceScaleFactor;
    currentMobile = initialMobile;
    currentHasTouch = initialHasTouch;
    activeUserAgent = options.emulation?.userAgent;
    activeLocale = options.emulation?.locale;
    slotHasCustomStorageState = false;
    isAtBlank = true;
    const previousSlot = activeSlot;
    const pending = prefetchedSlotPromise;
    prefetchedSlotPromise = undefined;
    const waitStart = Date.now();
    activeSlot = pending ? await pending : await createContextSlot(options.storageState);
    warmStats.waitedMs += Date.now() - waitStart;
    warmList?.nextFlow();
    cdpChannel.setSessionId(activeSlot.sessionId);
    await syncSlotAuthenticator(activeSlot, false);
    if (previousSlot) {
      disposeSlotInBackground(previousSlot);
    }
  };

  const resetReusedSlotForFlow = async () => {
    if (!activeSlot) return;
    cdpChannel.clearChildSessions();
    const resetOps: Array<Promise<unknown>> = [disableAllFetchInterception()];
    pushEmulationResets(resetOps);
    await Promise.all(resetOps);
    if (slotNeedsHealthCheck || activeSlot.tabs.length === 0) {
      await ensureActiveSlotHealthy();
      slotNeedsHealthCheck = false;
    }
    await syncSlotAuthenticator(activeSlot, false);
  };

  const dispatchPipelinedMouseMoves = async (
    startX: number,
    startY: number,
    x: number,
    y: number,
    steps: number,
  ) => {
    const moves: Array<Promise<unknown>> = [];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      moves.push(
        cdpChannel.sendCommand("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: startX + (x - startX) * t,
          y: startY + (y - startY) * t,
          modifiers: heldModifiers,
          pointerType: "mouse",
        }),
      );
    }
    await Promise.all(moves);
  };

  const dispatchSequentialMouseMoves = async (
    startX: number,
    startY: number,
    x: number,
    y: number,
    steps: number,
  ) => {
    const activeButton = resolveActiveMouseButton(pressedMouseButtons);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cx = steps === 1 ? x : startX + (x - startX) * t;
      const cy = steps === 1 ? y : startY + (y - startY) * t;
      await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: cx,
        y: cy,
        ...whenObj(activeButton !== "none", { button: activeButton }),
        ...ifTruthy(pressedMouseButtons, (val) => ({ buttons: val })),
        modifiers: heldModifiers,
        pointerType: "mouse",
      });
      if (steps > 1 && pressedMouseButtons) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }
  };

  const readNetworkResponseBodyWithRetry = async (
    requestId: string,
    responseSid: string | null,
    attempt = 0,
  ): Promise<string> => {
    try {
      const bodyRes = await cdpChannel.sendCommand<{ body?: string; base64Encoded?: boolean }>(
        "Network.getResponseBody",
        { requestId },
        responseSid,
      );
      if (bodyRes.base64Encoded && bodyRes.body) {
        return Buffer.from(bodyRes.body, "base64").toString("utf8");
      }
      return bodyRes.body ?? "";
    } catch (err) {
      const msg = formatError(err);
      if (!/No resource with given identifier|No data found/i.test(msg) || attempt >= 59) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25));
      return readNetworkResponseBodyWithRetry(requestId, responseSid, attempt + 1);
    }
  };

  const waitForUploadTargetObjectId = async (
    selector: Selector,
    attachTimeout: number,
  ): Promise<string> => {
    const expr = buildDomFindUploadTargetScript(selector);
    const deadline = Date.now() + attachTimeout;
    while (Date.now() < deadline) {
      const evalRes = await cdpChannel.sendCommand<{ result?: { objectId?: string } }>(
        "Runtime.evaluate",
        { expression: expr, returnByValue: false },
      );
      if (evalRes.result?.objectId) return evalRes.result.objectId;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(
      `No matching file input found within ${attachTimeout}ms for selector ${JSON.stringify(selector)}`,
    );
  };

  const resolveFileInputObjectId = async (
    objectId: string,
    selector: Selector,
    attachTimeout: number,
  ): Promise<string> => {
    const isFileInput = await cdpChannel.sendCommand<{ result?: { value?: boolean } }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration:
          "function() { return this.tagName === 'INPUT' && String(this.type).toLowerCase() === 'file'; }",
        returnByValue: true,
      },
    );
    if (isFileInput.result?.value === true) return objectId;
    return objectIdOfFileChooserOpenedBy(
      objectId,
      selector,
      Math.min(attachTimeout, FILE_CHOOSER_TIMEOUT_MS),
    );
  };

  const uploadInMemoryFiles = async (
    objectId: string,
    rawItems: ReadonlyArray<
      string | { name: string; mimeType?: string; buffer: Buffer | Uint8Array }
    >,
  ) => {
    const serializedItems = await Promise.all(
      rawItems.map(async (item) => {
        if (typeof item === "string") {
          const buf = await readFile(item);
          const base = item.split(/[\\/]/).pop() || "upload.bin";
          return {
            name: base,
            mimeType: "application/octet-stream",
            bytes: Array.from(new Uint8Array(buf)),
          };
        }
        return {
          name: item.name || "upload.bin",
          mimeType: item.mimeType || "application/octet-stream",
          bytes: Array.from(new Uint8Array(item.buffer)),
        };
      }),
    );
    await cdpChannel.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function(items) {
                  var dt = new DataTransfer();
                  for (var i = 0; i < items.length; i++) {
                    var it = items[i];
                    var f = new File([new Uint8Array(it.bytes)], it.name, { type: it.mimeType });
                    dt.items.add(f);
                  }
                  this.files = dt.files;
                  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
                  this.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
                }`,
      arguments: [{ value: serializedItems }],
      returnByValue: true,
    });
  };

  const setFileInputPaths = async (objectId: string, files: string[]) => {
    const nodeRes = await cdpChannel
      .sendCommand<{ nodeId?: number }>("DOM.requestNode", { objectId })
      .catch(() => ({ nodeId: undefined }));
    if (nodeRes.nodeId && nodeRes.nodeId > 0) {
      await cdpChannel.sendCommand("DOM.setFileInputFiles", { nodeId: nodeRes.nodeId, files });
      return;
    }
    await cdpChannel.sendCommand("DOM.setFileInputFiles", { objectId, files });
  };

  const clearMobileTouchEmulation = async () => {
    await cdpChannel.sendCommand("Emulation.clearDeviceMetricsOverride", {}).catch(() => {});
    await cdpChannel
      .sendCommand("Emulation.setTouchEmulationEnabled", { enabled: false })
      .catch(() => {});
    await cdpChannel
      .sendCommand("Emulation.setEmitTouchEventsForMouse", {
        enabled: false,
        configuration: "desktop",
      })
      .catch(() => {});
  };

  const shouldMarkTouchEmulationDirty = (
    viewport: { hasTouch?: boolean; mobile?: boolean; isMobile?: boolean },
    wasMobileOrTouch: boolean,
    nextMobile: boolean,
    nextHasTouch: boolean,
  ): boolean => {
    const explicitTouchOrMobile =
      viewport.hasTouch !== undefined ||
      viewport.mobile !== undefined ||
      viewport.isMobile !== undefined;
    if (explicitTouchOrMobile) return true;
    const initialMobileOrTouch = initialMobile || initialHasTouch;
    return (
      nextMobile !== initialMobile ||
      nextHasTouch !== initialHasTouch ||
      wasMobileOrTouch !== initialMobileOrTouch
    );
  };

  const updateViewportTrackingState = (viewport: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    isMobile?: boolean;
    hasTouch?: boolean;
  }) => {
    width = viewport.width;
    height = viewport.height;
    const wasMobileOrTouch = currentMobile || currentHasTouch;
    const nextDpr = viewport.deviceScaleFactor ?? currentDeviceScaleFactor;
    const nextMobile = viewport.isMobile ?? viewport.mobile ?? currentMobile;
    const hasMobileProp = viewport.isMobile !== undefined || viewport.mobile !== undefined;
    const nextHasTouch = viewport.hasTouch ?? (hasMobileProp ? nextMobile : currentHasTouch);
    currentDeviceScaleFactor = nextDpr;
    currentMobile = nextMobile;
    currentHasTouch = nextHasTouch;
    hasDeviceMetricsDirty = true;
    if (shouldMarkTouchEmulationDirty(viewport, wasMobileOrTouch, nextMobile, nextHasTouch)) {
      hasTouchEmulationDirty = true;
    }
    return { wasMobileOrTouch, nextDpr, nextMobile, nextHasTouch };
  };

  const pushUserAgentAndLocaleEmulationOps = async (
    emulationOpts: BrowserEmulationOptions,
    emuOps: Array<Promise<unknown>>,
  ) => {
    if (emulationOpts.userAgent !== undefined) {
      hasUserAgentDirty = true;
      activeUserAgent = emulationOpts.userAgent;
    }
    if (emulationOpts.locale !== undefined) {
      hasLocaleDirty = true;
      hasUserAgentDirty = true;
      activeLocale = emulationOpts.locale;
      emuOps.push(
        cdpChannel
          .sendCommand("Emulation.setLocaleOverride", { locale: emulationOpts.locale })
          .catch(() => {}),
      );
    }
    if (emulationOpts.locale === undefined && emulationOpts.userAgent === undefined) return;
    const effectiveUa = await resolveEffectiveUserAgent(
      activeSlot?.sessionId ?? null,
      emulationOpts.userAgent,
    );
    const acceptLanguage = buildAcceptLanguage(activeLocale);
    emuOps.push(
      cdpChannel
        .sendCommand("Emulation.setUserAgentOverride", {
          userAgent: effectiveUa,
          ...ifTruthy(acceptLanguage, (v) => ({ acceptLanguage: v })),
        })
        .catch(() => {}),
    );
  };

  let coverageSession: string | null | undefined;
  const tapAtCoordinateAsync = async (x: number, y: number): Promise<void> => {
    finiteCdpGestureValue(x);
    finiteCdpGestureValue(y);
    hydratedResetReadyOrigin = null;
    lastMouseX = x;
    lastMouseY = y;
    // Pipeline move + down + up on the FIFO-ordered CDP WebSocket (1 RTT instead of 3).
    // Always send buttons: 1 on mousePressed & buttons: 0 on mouseReleased with
    // pointerType: "mouse" so UI libs like @base-ui/react do not misclassify it as a
    // virtual screen-reader press (isVirtualPointerEvent).
    await Promise.all([
      cdpChannel.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        modifiers: heldModifiers,
        pointerType: "mouse",
      }),
      cdpChannel.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        buttons: 1,
        clickCount: 1,
        modifiers: heldModifiers,
        pointerType: "mouse",
      }),
      cdpChannel.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        buttons: 0,
        clickCount: 1,
        modifiers: heldModifiers,
        pointerType: "mouse",
      }),
    ]);
  };

  const pressKeyAsync = async (key: string): Promise<void> => {
    hydratedResetReadyOrigin = null;
    const desc = parseCdpKeyDescriptor(key, heldModifiers);
    await Promise.all([
      cdpChannel.sendCommand("Input.dispatchKeyEvent", {
        type: desc.text ? "keyDown" : "rawKeyDown",
        key: desc.key,
        ...ifTruthy(desc.code, (v) => ({ code: v })),
        ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
          windowsVirtualKeyCode: v,
          nativeVirtualKeyCode: v,
        })),
        modifiers: desc.modifiers,
        ...ifTruthy(desc.text, (v) => ({ text: v, unmodifiedText: v })),
        ...ifTruthy(desc.commands, (v) => ({ commands: v })),
      }),
      cdpChannel.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: desc.key,
        ...ifTruthy(desc.code, (v) => ({ code: v })),
        ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
          windowsVirtualKeyCode: v,
          nativeVirtualKeyCode: v,
        })),
        modifiers: desc.modifiers,
      }),
    ]);
  };

  const evaluateAsync = async <T = unknown>(
    fn: string | ((...args: never[]) => T),
    ...args: unknown[]
  ): Promise<T> => {
    hydratedResetReadyOrigin = null;
    const expr =
      typeof fn === "string"
        ? fn
        : `(${fn.toString()})(${args.map((a) => serializeEvaluateArg(a)).join(", ")})`;
    return await cdpChannel.evaluateOnce<T>(expr);
  };

  const service: RawDriverService = {
    fastPromise: {
      openLink: async (url) => {
        try {
          await navigate(url);
        } catch (e) {
          throw new DriverError({ message: `CDP openLink failed: ${formatError(e)}` });
        }
      },
      tapAtCoordinate: async (x, y) => {
        try {
          await tapAtCoordinateAsync(x, y);
        } catch (e) {
          throw new DriverError({ message: `CDP tap failed at (${x}, ${y}): ${formatError(e)}` });
        }
      },
      pressKey: async (key) => {
        try {
          await pressKeyAsync(key);
        } catch (e) {
          throw new DriverError({ message: `CDP pressKey failed: ${formatError(e)}` });
        }
      },
      evaluate: async <T = unknown>(
        fn: string | ((...args: never[]) => T),
        ...args: unknown[]
      ): Promise<T> => {
        try {
          return await evaluateAsync<T>(fn, ...args);
        } catch (e) {
          throw new DriverError({ message: `CDP evaluate failed: ${formatError(e)}` });
        }
      },
    },
    domChannel: cdpChannel,

    startJSCoverage: () =>
      Effect.tryPromise({
        try: async () => {
          const session = activeSlot?.sessionId ?? null;
          await cdpChannel.sendCommand("Profiler.enable", {}, session);
          try {
            await cdpChannel.sendCommand(
              "Profiler.startPreciseCoverage",
              { callCount: true, detailed: true },
              session,
            );
            coverageSession = session;
          } catch (error) {
            await cdpChannel.sendCommand("Profiler.disable", {}, session).catch(() => {});
            throw error;
          }
        },
        catch: (error) =>
          new DriverError({
            message: `CDP JavaScript coverage is unavailable: ${formatError(error)}`,
          }),
      }),

    stopJSCoverage: () =>
      Effect.tryPromise({
        try: async () => {
          const session = coverageSession;
          coverageSession = undefined;
          if (session === undefined) throw new Error("JavaScript coverage was not started");
          try {
            const { result } = await cdpChannel.sendCommand<{ result: Array<{ url: string }> }>(
              "Profiler.takePreciseCoverage",
              {},
              session,
            );
            return result.filter(({ url }) => url && !url.startsWith("extensions::"));
          } finally {
            await cdpChannel
              .sendCommand("Profiler.stopPreciseCoverage", {}, session)
              .catch(() => {});
            await cdpChannel.sendCommand("Profiler.disable", {}, session).catch(() => {});
          }
        },
        catch: (error) =>
          new DriverError({
            message: `CDP JavaScript coverage collection failed: ${formatError(error)}`,
          }),
      }),

    beginFlow: (_flowName) =>
      Effect.tryPromise({
        try: async () => {
          const { visitedOrigins, visitedStorageKeys, activeChildSessions, hadSubframeNavigation } =
            collectFlowVisitedStateAndResetMemory();

          // Remove all flow-scoped init scripts, fake clock init script, and exposed bindings (1.19)
          await cleanupFlowScopedHooks();
          // Handles die with the previous flow's documents; drop them instead of trying each one.
          frameOwnerHandles.clear();
          hydratedResetReadyOrigin = null;

          const keepsSlot = activeSlot && !slotHasCustomStorageState;
          if (useContexts && effectiveFreshContextPerFlow && hasRunFirstFlow) {
            if (contextIsolation === "hydrated" && keepsSlot) {
              await resetHydratedSlotForFlow(activeChildSessions);
            } else if (contextIsolation === "hot-cache" && keepsSlot) {
              await resetHotCacheSlotForFlow(
                hadSubframeNavigation,
                activeChildSessions,
                visitedOrigins,
                visitedStorageKeys,
              );
            } else {
              await rotateFreshContextSlotForFlow();
            }
          } else if (activeSlot) {
            await resetReusedSlotForFlow();
          }
          hasRunFirstFlow = true;
        },
        catch: (e) => new DriverError({ message: `CDP beginFlow failed: ${formatError(e)}` }),
      }),

    dumpHierarchy: Effect.tryPromise({
      try: async () => {
        const raw = await cdpChannel.evaluate<string | undefined>(CDP_DUMP_HIERARCHY_SCRIPT);
        return raw ?? "{}";
      },
      catch: (e) => new DriverError({ message: `CDP dumpHierarchy failed: ${formatError(e)}` }),
    }),

    tapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: () => tapAtCoordinateAsync(x, y),
        catch: (e) =>
          new DriverError({ message: `CDP tap failed at (${x}, ${y}): ${formatError(e)}` }),
      }),

    doubleTapAtCoordinate: (x, y) =>
      Effect.tryPromise({
        try: async () => {
          finiteCdpGestureValue(x);
          finiteCdpGestureValue(y);
          hydratedResetReadyOrigin = null;
          lastMouseX = x;
          lastMouseY = y;
          // Pipeline all 5 events on the FIFO-ordered CDP WebSocket (1 RTT instead of 5).
          await Promise.all([
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x,
              y,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x,
              y,
              button: "left",
              buttons: 1,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x,
              y,
              button: "left",
              buttons: 0,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x,
              y,
              button: "left",
              buttons: 1,
              clickCount: 2,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x,
              y,
              button: "left",
              buttons: 0,
              clickCount: 2,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
          ]);
        },
        catch: (e) => new DriverError({ message: `CDP doubleTap failed: ${formatError(e)}` }),
      }),

    longPressAtCoordinate: (x, y, duration) =>
      Effect.tryPromise({
        try: async () => {
          finiteCdpGestureValue(x);
          finiteCdpGestureValue(y);
          finiteCdpGestureValue(duration);
          hydratedResetReadyOrigin = null;
          lastMouseX = x;
          lastMouseY = y;
          await Promise.all([
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x,
              y,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x,
              y,
              button: "left",
              buttons: 1,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
          ]);
          await new Promise((r) => setTimeout(r, duration));
          await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers: heldModifiers,
            pointerType: "mouse",
          });
        },
        catch: (e) => new DriverError({ message: `CDP longPress failed: ${formatError(e)}` }),
      }),

    swipe: (startX, startY, endX, endY, duration) =>
      Effect.tryPromise({
        try: async () => {
          finiteCdpGestureValue(startX);
          finiteCdpGestureValue(startY);
          finiteCdpGestureValue(endX);
          finiteCdpGestureValue(endY);
          finiteCdpGestureValue(duration);
          hydratedResetReadyOrigin = null;
          const totalSteps = Math.max(4, Math.min(20, Math.round((duration || 300) / 20)));
          const stepDelayMs = duration > 0 ? Math.max(0, Math.floor(duration / totalSteps)) : 0;
          if (stepDelayMs <= 0) {
            const events: Array<Promise<unknown>> = [
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: startX,
                y: startY,
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: startX,
                y: startY,
                button: "left",
                buttons: 1,
                clickCount: 1,
              }),
            ];
            for (let i = 1; i <= totalSteps; i++) {
              const t = i / totalSteps;
              events.push(
                cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: startX + (endX - startX) * t,
                  y: startY + (endY - startY) * t,
                  button: "left",
                  buttons: 1,
                }),
              );
            }
            events.push(
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: endX,
                y: endY,
                button: "left",
                buttons: 0,
                clickCount: 1,
              }),
            );
            await Promise.all(events);
          } else {
            await Promise.all([
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: startX,
                y: startY,
              }),
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: startX,
                y: startY,
                button: "left",
                buttons: 1,
                clickCount: 1,
              }),
            ]);
            for (let i = 1; i <= totalSteps; i++) {
              const t = i / totalSteps;
              await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: startX + (endX - startX) * t,
                y: startY + (endY - startY) * t,
                button: "left",
                buttons: 1,
              });
              await new Promise((r) => setTimeout(r, stepDelayMs));
            }
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: endX,
              y: endY,
              button: "left",
              buttons: 0,
              clickCount: 1,
            });
          }
        },
        catch: (e) => new DriverError({ message: `CDP swipe failed: ${formatError(e)}` }),
      }),

    inputText: (text) =>
      Effect.tryPromise({
        try: async () => {
          hydratedResetReadyOrigin = null;
          await cdpChannel.sendCommand("Input.insertText", { text });
        },
        catch: (e) => new DriverError({ message: `CDP inputText failed: ${formatError(e)}` }),
      }),

    typeText: (text, opts) =>
      Effect.tryPromise({
        try: async () => {
          hydratedResetReadyOrigin = null;
          const delay = opts?.delay ?? 0;
          const chars = Array.from(text);
          if (delay <= 0) {
            // Pipeline all key events in FIFO order over the CDP WebSocket (~1 RTT total).
            const pending: Array<Promise<CdpJsonObject>> = [];
            for (const ch of chars) {
              pending.push(...dispatchCdpChar(cdpChannel, ch));
            }
            await Promise.all(pending);
          } else {
            for (const ch of chars) {
              await Promise.all(dispatchCdpChar(cdpChannel, ch));
              await new Promise((r) => setTimeout(r, delay));
            }
          }
        },
        catch: (e) => new DriverError({ message: `CDP typeText failed: ${formatError(e)}` }),
      }),

    pressKey: (key) =>
      Effect.tryPromise({
        try: () => pressKeyAsync(key),
        catch: (e) => new DriverError({ message: `CDP pressKey failed: ${formatError(e)}` }),
      }),

    keyDown: (key) =>
      Effect.tryPromise({
        try: async () => {
          const modBit = modifierBitForName(key);
          if (modBit) heldModifiers |= modBit;
          const desc = parseCdpKeyDescriptor(key, heldModifiers);
          await cdpChannel.sendCommand("Input.dispatchKeyEvent", {
            type: desc.text ? "keyDown" : "rawKeyDown",
            key: desc.key,
            ...ifTruthy(desc.code, (v) => ({ code: v })),
            ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
              windowsVirtualKeyCode: v,
              nativeVirtualKeyCode: v,
            })),
            modifiers: desc.modifiers,
            ...ifTruthy(desc.text, (v) => ({ text: v, unmodifiedText: v })),
          });
        },
        catch: (e) => new DriverError({ message: `CDP keyDown failed: ${formatError(e)}` }),
      }),

    keyUp: (key) =>
      Effect.tryPromise({
        try: async () => {
          const modBit = modifierBitForName(key);
          if (modBit) heldModifiers &= ~modBit;
          const desc = parseCdpKeyDescriptor(key, heldModifiers);
          await cdpChannel.sendCommand("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: desc.key,
            ...ifTruthy(desc.code, (v) => ({ code: v })),
            ...ifTruthy(desc.windowsVirtualKeyCode, (v) => ({
              windowsVirtualKeyCode: v,
              nativeVirtualKeyCode: v,
            })),
            modifiers: desc.modifiers,
          });
        },
        catch: (e) => new DriverError({ message: `CDP keyUp failed: ${formatError(e)}` }),
      }),

    mouseDown: (x, y, opts) =>
      Effect.tryPromise({
        try: async () => {
          const parsed = resolveMouseInputArgs(x, y, opts, lastMouseX, lastMouseY);
          pressedMouseButtons |= parsed.mask;
          lastMouseX = parsed.targetX;
          lastMouseY = parsed.targetY;
          const mouseTasks: Promise<unknown>[] = [];
          if (parsed.hasExplicitCoords) {
            mouseTasks.push(
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: parsed.targetX,
                y: parsed.targetY,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            );
          }
          mouseTasks.push(
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: parsed.targetX,
              y: parsed.targetY,
              button: parsed.button,
              buttons: pressedMouseButtons,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
          );
          await Promise.all(mouseTasks);
        },
        catch: (e) => new DriverError({ message: `CDP mouseDown failed: ${formatError(e)}` }),
      }),

    mouseUp: (x, y, opts) =>
      Effect.tryPromise({
        try: async () => {
          const parsed = resolveMouseInputArgs(x, y, opts, lastMouseX, lastMouseY);
          pressedMouseButtons &= ~parsed.mask;
          lastMouseX = parsed.targetX;
          lastMouseY = parsed.targetY;
          await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: parsed.targetX,
            y: parsed.targetY,
            button: parsed.button,
            buttons: pressedMouseButtons,
            clickCount: 1,
            modifiers: heldModifiers,
            pointerType: "mouse",
          });
        },
        catch: (e) => new DriverError({ message: `CDP mouseUp failed: ${formatError(e)}` }),
      }),

    mouseWheel: (x, y, deltaX, deltaY) =>
      Effect.tryPromise({
        try: async () => {
          lastMouseX = x;
          lastMouseY = y;
          await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x,
            y,
            deltaX,
            deltaY,
            modifiers: heldModifiers,
            pointerType: "mouse",
          });
        },
        catch: (e) =>
          new DriverError({
            message: `CDP mouseWheel (${deltaX}, ${deltaY}) failed at (${x}, ${y}): ${formatError(e)}`,
          }),
      }),

    getWasmTraps: () =>
      Effect.tryPromise({
        try: async () => {
          const pageTraps = await cdpChannel
            .evaluate<WasmTrap[]>(
              `(() => (globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics().traps : []))()`,
            )
            .catch((): WasmTrap[] => []);
          const merged: WasmTrap[] = [...wasmTraps];
          const seen = new Set(merged.map((t) => `${t.source}:${t.name}:${t.message}`));
          for (const t of Array.isArray(pageTraps) ? pageTraps : []) {
            const key = `${t.source}:${t.name}:${t.message}`;
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(t);
            }
          }
          return merged;
        },
        catch: (e) => new DriverError({ message: `CDP getWasmTraps failed: ${formatError(e)}` }),
      }),

    getWasmMetrics: () =>
      Effect.tryPromise({
        try: async () => {
          const raw = await cdpChannel
            .evaluate<WasmMetrics>(
              `(() => globalThis.__spanaWasm ? globalThis.__spanaWasm.getMetrics() : {
                  moduleCount: 0,
                  pendingCount: 0,
                  wasmMemoryBytes: 0,
                  wasmMemoryPages: 0,
                  peakWasmMemoryBytes: 0,
                  crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
                  sharedArrayBufferAvailable: typeof SharedArrayBuffer !== "undefined",
                  traps: [],
                  modules: []
                })()`,
            )
            .catch(() => ({
              moduleCount: 0,
              pendingCount: 0,
              wasmMemoryBytes: 0,
              wasmMemoryPages: 0,
              peakWasmMemoryBytes: 0,
              crossOriginIsolated: false,
              sharedArrayBufferAvailable: false,
              traps: [],
              modules: [],
            }));
          const mergedTraps: WasmTrap[] = [...wasmTraps];
          const seen = new Set(mergedTraps.map((t) => `${t.source}:${t.name}:${t.message}`));
          for (const t of Array.isArray(raw.traps) ? raw.traps : []) {
            const key = `${t.source}:${t.name}:${t.message}`;
            if (!seen.has(key)) {
              seen.add(key);
              mergedTraps.push(t);
            }
          }
          return { ...raw, traps: mergedTraps };
        },
        catch: (e) => new DriverError({ message: `CDP getWasmMetrics failed: ${formatError(e)}` }),
      }),

    hoverAtCoordinate: (x, y, opts) =>
      Effect.tryPromise({
        try: async () => {
          const steps = Math.max(1, Math.round(opts?.steps ?? 1));
          const startX = lastMouseX;
          const startY = lastMouseY;
          if (steps > 1 && !pressedMouseButtons) {
            await dispatchPipelinedMouseMoves(startX, startY, x, y, steps);
          } else {
            await dispatchSequentialMouseMoves(startX, startY, x, y, steps);
          }
          lastMouseX = x;
          lastMouseY = y;
        },
        catch: (e) =>
          new DriverError({ message: `CDP hover failed at (${x}, ${y}): ${formatError(e)}` }),
      }),

    reload: (reloadOpts) =>
      Effect.tryPromise({
        try: async () => {
          const waitUntil = reloadOpts?.waitUntil ?? options.waitUntil ?? "domcontentloaded";
          const targetSid = activeSlot?.sessionId;
          if (waitUntil === "commit") {
            await cdpChannel.sendCommand("Page.reload", {}, undefined, navigationTimeoutMs);
            return;
          }
          const eventName =
            waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
          const waiter = cdpChannel.waitForEventCancellable(
            eventName,
            navigationTimeoutMs,
            (_p, sid) => !targetSid || !sid || sid === targetSid,
          );
          waiter.promise.catch(handledByLaterAwait);
          try {
            await cdpChannel.sendCommand("Page.reload", {}, undefined, navigationTimeoutMs);
            try {
              await waiter.promise;
            } catch (waitErr) {
              throw new Error(
                `Page reload timed out waiting for ${waitUntil} after ${navigationTimeoutMs}ms: ${formatError(waitErr)}`,
                { cause: waitErr },
              );
            }
          } finally {
            waiter.cancel();
          }
        },
        catch: (e) => new DriverError({ message: `CDP reload failed: ${formatError(e)}` }),
      }),

    getUrl: () =>
      Effect.tryPromise({
        try: async () => {
          const url = await cdpChannel.evaluate<string | undefined>(
            "typeof window !== 'undefined' && window.location ? String(window.location.href || '') : ''",
          );
          return url ?? "";
        },
        catch: (e) => new DriverError({ message: `CDP getUrl failed: ${formatError(e)}` }),
      }),

    getNavigationUrls: () => [...navigationUrls],
    getLastNavigationStatus: () => lastNavigationStatus,

    waitForLoadState: (state = "load", waitOpts) =>
      Effect.tryPromise({
        try: async () => {
          const timeoutMs = waitOpts?.timeout ?? navigationTimeoutMs;
          const targetSid = activeSlot?.sessionId;
          if (state === "domcontentloaded") {
            const ready = await cdpChannel.evaluate<string>("document.readyState").catch(() => "");
            if (ready === "interactive" || ready === "complete") return;
            await cdpChannel
              .waitForEvent(
                "Page.domContentEventFired",
                timeoutMs,
                (_p, sid) => !targetSid || !sid || sid === targetSid,
              )
              .catch(() => {});
            return;
          }
          if (state === "load") {
            const ready = await cdpChannel.evaluate<string>("document.readyState").catch(() => "");
            if (ready === "complete") return;
            await cdpChannel
              .waitForEvent(
                "Page.loadEventFired",
                timeoutMs,
                (_p, sid) => !targetSid || !sid || sid === targetSid,
              )
              .catch(() => {});
            return;
          }
          // networkidle: wait for 500ms with 0 inflight requests
          await cdpChannel.sendCommand("Network.enable").catch(() => {});
          await new Promise<void>((resolve) => {
            let inflight = 0;
            let settled = false;
            let idleTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(maxTimer);
              if (idleTimer) clearTimeout(idleTimer);
              offStart();
              offEnd();
              offFail();
              resolve();
            };
            const armIdle = () => {
              if (idleTimer) clearTimeout(idleTimer);
              if (inflight <= 0) {
                idleTimer = setTimeout(finish, 500);
              }
            };
            const maxTimer = setTimeout(finish, timeoutMs);
            const offStart = cdpChannel.onEvent("Network.requestWillBeSent", (_p, sid) => {
              if (targetSid && sid && sid !== targetSid) return;
              inflight += 1;
              if (idleTimer) clearTimeout(idleTimer);
            });
            const onDone = (_p: CdpJsonObject, sid?: string) => {
              if (targetSid && sid && sid !== targetSid) return;
              inflight = Math.max(0, inflight - 1);
              armIdle();
            };
            const offEnd = cdpChannel.onEvent("Network.loadingFinished", onDone);
            const offFail = cdpChannel.onEvent("Network.loadingFailed", onDone);
            armIdle();
          });
        },
        catch: (e) =>
          new DriverError({ message: `CDP waitForLoadState failed: ${formatError(e)}` }),
      }),

    waitForPopup: (triggerFn, waitOpts) =>
      Effect.tryPromise({
        try: async () => {
          const timeoutMs = waitOpts?.timeout ?? 15_000;
          let timer: ReturnType<typeof setTimeout> | undefined;
          let entry: { resolve: (tabId: string) => void; reject: (err: Error) => void } | undefined;
          const cleanup = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            if (entry) {
              const idx = popupWaiters.indexOf(entry);
              if (idx >= 0) popupWaiters.splice(idx, 1);
              entry = undefined;
            }
          };
          const popupPromise = new Promise<string>((resolve, reject) => {
            timer = setTimeout(() => {
              cleanup();
              reject(new Error(`Timed out waiting for popup after ${timeoutMs}ms`));
            }, timeoutMs);
            entry = {
              resolve: (tabId) => {
                cleanup();
                resolve(tabId);
              },
              reject: (err) => {
                cleanup();
                reject(err);
              },
            };
            popupWaiters.push(entry);
          });
          popupPromise.catch(handledByLaterAwait);
          try {
            await triggerFn();
            return await popupPromise;
          } finally {
            cleanup();
          }
        },
        catch: (e) => new DriverError({ message: `CDP waitForPopup failed: ${formatError(e)}` }),
      }),

    hideKeyboard: Effect.void,

    takeScreenshot: Effect.tryPromise({
      try: async () => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const res = await cdpChannel.sendCommand<{ data?: string }>("Page.captureScreenshot", {
              format: "png",
              optimizeForSpeed: true,
              fromSurface: true,
            });
            return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
          } catch (err) {
            lastErr = err;
            const msg = Predicate.isError(err) ? err.message : String(err);
            if (
              attempt < 2 &&
              (msg.includes("Not attached to an active page") ||
                msg.includes("Unable to capture screenshot"))
            ) {
              await new Promise((r) => setTimeout(r, 60));
              continue;
            }
            throw err;
          }
        }
        throw lastErr;
      },
      catch: (e) => new DriverError({ message: `CDP screenshot failed: ${formatError(e)}` }),
    }),

    takeFastFrame: (frameOpts) =>
      Effect.tryPromise({
        try: async () => {
          const format = frameOpts?.format ?? "jpeg";
          const res = await cdpChannel.sendCommand<{ data?: string }>("Page.captureScreenshot", {
            format,
            ...(format === "jpeg" ? { quality: frameOpts?.quality ?? 72 } : {}),
            optimizeForSpeed: true,
            fromSurface: true,
          });
          return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
        },
        catch: (e) => new DriverError({ message: `CDP fast frame failed: ${formatError(e)}` }),
      }),

    startFastScreencast: (scOpts) =>
      Effect.tryPromise({
        try: async () => {
          fastScreencastUnsub?.();
          fastScreencastLatest = null;
          fastScreencastUnsub = cdpChannel.onEvent("Page.screencastFrame", (ev) => {
            if (typeof ev.data === "string" && ev.data.length > 0) {
              fastScreencastSeq += 1;
              fastScreencastLatest = {
                bytes: new Uint8Array(Buffer.from(ev.data, "base64")),
                seq: fastScreencastSeq,
                timestampMs: Date.now(),
              };
            }
            if (typeof ev.sessionId === "number") {
              void cdpChannel
                .sendCommand("Page.screencastFrameAck", { sessionId: ev.sessionId })
                .catch(ignoreBestEffortFailure);
            }
          });
          await cdpChannel.sendCommand("Page.startScreencast", {
            format: scOpts?.format ?? "jpeg",
            quality: scOpts?.quality ?? 72,
            everyNthFrame: 1,
          });
        },
        catch: (e) =>
          new DriverError({ message: `CDP startFastScreencast failed: ${formatError(e)}` }),
      }),

    getLatestFastFrame: () => fastScreencastLatest,

    stopFastScreencast: () =>
      Effect.tryPromise({
        try: async () => {
          fastScreencastUnsub?.();
          fastScreencastUnsub = undefined;
          await cdpChannel.sendCommand("Page.stopScreencast").catch(() => {});
        },
        catch: (e) =>
          new DriverError({ message: `CDP stopFastScreencast failed: ${formatError(e)}` }),
      }),

    takeFullPageScreenshot: () =>
      Effect.tryPromise({
        try: async () => {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const res = await cdpChannel.sendCommand<{ data?: string }>(
                "Page.captureScreenshot",
                {
                  format: "png",
                  // Full-page PNG compression often costs more than sending
                  // extra bytes over local CDP. This keeps pixels lossless.
                  optimizeForSpeed: true,
                  captureBeyondViewport: true,
                  fromSurface: true,
                },
              );
              return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
            } catch (err) {
              lastErr = err;
              const msg = Predicate.isError(err) ? err.message : String(err);
              if (
                attempt < 2 &&
                (msg.includes("Not attached to an active page") ||
                  msg.includes("Unable to capture screenshot"))
              ) {
                await new Promise((r) => setTimeout(r, 60));
                continue;
              }
              throw err;
            }
          }
          throw lastErr;
        },
        catch: (e) =>
          new DriverError({ message: `CDP fullPage screenshot failed: ${formatError(e)}` }),
      }),

    takeClippedScreenshot: (clip) =>
      Effect.tryPromise({
        try: async () => {
          const scroll = await cdpChannel
            .evaluate<{ x: number; y: number }>(
              "({ x: window.scrollX || 0, y: window.scrollY || 0 })",
            )
            .catch(() => ({ x: 0, y: 0 }));
          const res = await cdpChannel.sendCommand<{ data?: string }>("Page.captureScreenshot", {
            format: "png",
            fromSurface: true,
            clip: {
              x: Math.max(0, clip.x + scroll.x),
              y: Math.max(0, clip.y + scroll.y),
              width: Math.max(1, clip.width),
              height: Math.max(1, clip.height),
              scale: clip.scale ?? currentDeviceScaleFactor,
            },
          });
          return new Uint8Array(Buffer.from(res.data ?? "", "base64"));
        },
        catch: (e) =>
          new DriverError({ message: `CDP clipped screenshot failed: ${formatError(e)}` }),
      }),

    setGeolocation: (point) =>
      Effect.tryPromise({
        try: async () => {
          geolocationMutated = true;
          await cdpChannel.sendCommand("Emulation.setGeolocationOverride", {
            latitude: point.latitude,
            longitude: point.longitude,
            accuracy: point.accuracy ?? 1,
          });
        },
        catch: (e) => new DriverError({ message: `CDP setGeolocation failed: ${formatError(e)}` }),
      }),

    setPermission: (_appId, permission, state, permOpts) =>
      Effect.tryPromise({
        try: async () => {
          permissionsMutated = true;
          const origin = permOpts?.origin;
          const ctxId = activeSlot?.browserContextId;
          if (state === "grant") {
            await grantPermissionsMerged(mapPermissionToCdpGrantNames(permission), origin);
          } else {
            const key = `${ctxId ?? ""}|${origin ?? ""}`;
            for (const n of mapPermissionToCdpGrantNames(permission)) {
              grantedPermissions.get(key)?.delete(n);
            }
            const descriptor = mapPermissionToCdpDescriptor(permission);
            await cdpChannel.sendCommand(
              "Browser.setPermission",
              {
                permission: descriptor,
                setting: "denied",
                ...ifTruthy(origin, (v) => ({ origin: v })),
                ...ifTruthy(ctxId, (val) => ({ browserContextId: val })),
              },
              null,
            );
          }
        },
        catch: (e) => new DriverError({ message: `CDP setPermission failed: ${formatError(e)}` }),
      }),

    getDeviceInfo: Effect.sync(() => ({
      platform: "web" as const,
      deviceId: `${label}:${options.cdpUrl}`,
      name: `${label} (CDP-direct)`,
      isEmulator: true,
      screenWidth: width,
      screenHeight: height,
      driverType: "cdp" as const,
    })),

    launchApp: (url, opts) =>
      Effect.tryPromise({
        try: async () => {
          const target = opts?.deepLink || url || options.baseUrl || "about:blank";
          const skipReload = !opts?.clearState && hydratedPageReady(target, opts?.deepLink);
          if (skipReload) return;
          hydratedResetReadyOrigin = null;
          if (opts?.clearState) {
            await cdpChannel.sendCommand("Network.clearBrowserCookies").catch(() => {});
            await cdpChannel.evaluate(
              "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
            );
          }
          await navigate(target);
        },
        catch: (e) => new DriverError({ message: `CDP launchApp failed: ${formatError(e)}` }),
      }),

    stopApp: () =>
      Effect.tryPromise({
        try: () => navigate("about:blank"),
        catch: (e) => new DriverError({ message: `CDP stopApp failed: ${formatError(e)}` }),
      }),

    killApp: () =>
      Effect.tryPromise({
        try: async () => {
          fastScreencastUnsub?.();
          fastScreencastUnsub = undefined;
          fastScreencastLatest = null;
          if (warmList && process.env["SPANA_DEBUG_CACHE_WARM"] === "1") {
            console.error(`[spana] fresh cache warm: ${JSON.stringify(warmStats)}`);
          }
          prefetchedSlotPromise = undefined;
          const slotToDispose = activeSlot;
          activeSlot = undefined;
          if (useContexts && slotToDispose) {
            await Promise.race([
              cdpChannel
                .sendCommand(
                  "Target.disposeBrowserContext",
                  { browserContextId: slotToDispose.browserContextId },
                  null,
                )
                .catch(() => {}),
              new Promise<void>((r) => setTimeout(r, 1500)),
            ]);
          }
          if (downloadDir) {
            try {
              rmSync(downloadDir, { recursive: true, force: true });
            } catch {
              // ignore temp dir cleanup errors
            }
            downloadDir = undefined;
          }
          downloadConfiguredContexts.clear();
          for (const dir of uploadTempDirs.splice(0)) {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {
              // ignore temp dir cleanup errors
            }
          }
          if (options["_markClosedOnKill"]) {
            cdpChannel.markClosed("Browser context closed");
          }
          await cdpChannel.disconnect();
        },
        catch: (e) => new DriverError({ message: `CDP disconnect failed: ${formatError(e)}` }),
      }),

    clearAppState: () =>
      Effect.tryPromise({
        try: async () => {
          hydratedResetReadyOrigin = null;
          await cdpChannel.sendCommand("Network.clearBrowserCookies").catch(() => {});
          await cdpChannel.evaluate(
            "try { localStorage.clear(); sessionStorage.clear(); } catch {}",
          );
        },
        catch: (e) => new DriverError({ message: `CDP clearAppState failed: ${formatError(e)}` }),
      }),

    openLink: (url) =>
      Effect.tryPromise({
        try: () => navigate(url),
        catch: (e) => new DriverError({ message: `CDP openLink failed: ${formatError(e)}` }),
      }),

    back: Effect.tryPromise({
      try: async () => {
        hydratedResetReadyOrigin = null;
        const targetSid = activeSlot?.sessionId;
        const history = await cdpChannel
          .sendCommand<{
            currentIndex?: number;
            entries?: Array<{ id: number; url: string }>;
          }>("Page.getNavigationHistory", {})
          .catch(() => null);
        if (history?.entries && typeof history.currentIndex === "number") {
          const targetEntry = history.entries[history.currentIndex - 1];
          if (!targetEntry) return;
          const eventName =
            (options.waitUntil ?? "domcontentloaded") === "load"
              ? "Page.loadEventFired"
              : "Page.domContentEventFired";
          const w1 = cdpChannel.waitForEventCancellable(
            eventName,
            navigationTimeoutMs,
            (_p, sid) => !targetSid || !sid || sid === targetSid,
          );
          const w2 = cdpChannel.waitForEventCancellable(
            "Page.navigatedWithinDocument",
            navigationTimeoutMs,
            (_p, sid) => !targetSid || !sid || sid === targetSid,
          );
          const w3 = cdpChannel.waitForEventCancellable(
            "Page.frameNavigated",
            navigationTimeoutMs,
            (p, sid) =>
              (!targetSid || !sid || sid === targetSid) &&
              !p.frame?.parentId &&
              p.type === "BackForwardCacheRestore",
          );
          w1.promise.catch(handledByLaterAwait);
          w2.promise.catch(handledByLaterAwait);
          w3.promise.catch(handledByLaterAwait);
          const waiter = Promise.race([w1.promise, w2.promise, w3.promise]);
          waiter.catch(handledByLaterAwait);
          try {
            await cdpChannel.sendCommand(
              "Page.navigateToHistoryEntry",
              { entryId: targetEntry.id },
              undefined,
              navigationTimeoutMs,
            );
            try {
              await waiter;
            } catch (waitErr) {
              throw new Error(
                `History back navigation timed out after ${navigationTimeoutMs}ms: ${formatError(waitErr)}`,
                { cause: waitErr },
              );
            }
          } finally {
            w1.cancel();
            w2.cancel();
            w3.cancel();
          }
          // Short non-fatal DOM-idle settle so back() re-rendering settles (1.16; see HISTORY_SETTLE_SCRIPT)
          await cdpChannel.evaluateFast(HISTORY_SETTLE_SCRIPT).catch(() => {});
          return;
        }
        await cdpChannel.evaluate("window.history.back()");
      },
      catch: (e) => new DriverError({ message: `CDP back failed: ${formatError(e)}` }),
    }),

    forward: () =>
      Effect.tryPromise({
        try: async () => {
          hydratedResetReadyOrigin = null;
          const targetSid = activeSlot?.sessionId;
          const history = await cdpChannel
            .sendCommand<{
              currentIndex?: number;
              entries?: Array<{ id: number; url: string }>;
            }>("Page.getNavigationHistory", {})
            .catch(() => null);
          if (history?.entries && typeof history.currentIndex === "number") {
            const targetEntry = history.entries[history.currentIndex + 1];
            if (!targetEntry) return;
            const eventName =
              (options.waitUntil ?? "domcontentloaded") === "load"
                ? "Page.loadEventFired"
                : "Page.domContentEventFired";
            const w1 = cdpChannel.waitForEventCancellable(
              eventName,
              navigationTimeoutMs,
              (_p, sid) => !targetSid || !sid || sid === targetSid,
            );
            const w2 = cdpChannel.waitForEventCancellable(
              "Page.navigatedWithinDocument",
              navigationTimeoutMs,
              (_p, sid) => !targetSid || !sid || sid === targetSid,
            );
            const w3 = cdpChannel.waitForEventCancellable(
              "Page.frameNavigated",
              navigationTimeoutMs,
              (p, sid) =>
                (!targetSid || !sid || sid === targetSid) &&
                !p.frame?.parentId &&
                p.type === "BackForwardCacheRestore",
            );
            w1.promise.catch(handledByLaterAwait);
            w2.promise.catch(handledByLaterAwait);
            w3.promise.catch(handledByLaterAwait);
            const waiter = Promise.race([w1.promise, w2.promise, w3.promise]);
            waiter.catch(handledByLaterAwait);
            try {
              await cdpChannel.sendCommand(
                "Page.navigateToHistoryEntry",
                { entryId: targetEntry.id },
                undefined,
                navigationTimeoutMs,
              );
              try {
                await waiter;
              } catch (waitErr) {
                throw new Error(
                  `History forward navigation timed out after ${navigationTimeoutMs}ms: ${formatError(waitErr)}`,
                  { cause: waitErr },
                );
              }
            } finally {
              w1.cancel();
              w2.cancel();
              w3.cancel();
            }
            // Short non-fatal DOM-idle settle so forward() re-rendering settles (1.16; see HISTORY_SETTLE_SCRIPT)
            await cdpChannel.evaluateFast(HISTORY_SETTLE_SCRIPT).catch(() => {});
            return;
          }
          await cdpChannel.evaluate("window.history.forward()");
        },
        catch: (e) => new DriverError({ message: `CDP forward failed: ${formatError(e)}` }),
      }),

    evaluate: <T = unknown>(fn: string | ((...args: never[]) => T), ...args: unknown[]) =>
      Effect.tryPromise({
        try: () => evaluateAsync<T>(fn, ...args),
        catch: (e) => new DriverError({ message: `CDP evaluate failed: ${formatError(e)}` }),
      }),

    addInitScript: (script, ...args) =>
      Effect.tryPromise({
        try: async () => {
          const source =
            typeof script === "string"
              ? script
              : `(${script.toString()})(${args.map((a) => serializeEvaluateArg(a)).join(", ")});`;
          flowInitScripts.push(source);
          const sessions: Array<string | null> = activeSlot
            ? Array.from(
                new Set([activeSlot.sessionId, ...activeSlot.tabs.map((t) => t.sessionId)]),
              )
            : [null];
          await Promise.all(
            sessions.map((sid) =>
              cdpChannel
                .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source }, sid)
                .then((res) => recordScriptId(flowInitScriptIds, sid, res))
                .catch(() => {}),
            ),
          );
        },
        catch: (e) => new DriverError({ message: `CDP addInitScript failed: ${formatError(e)}` }),
      }),

    setClockInitScript: (script: string | null) =>
      Effect.tryPromise({
        try: async () => {
          await removeTrackedScripts(clockInitScriptIds);
          clockInitScript = script;
          if (!script) return;
          const sessions: Array<string | null> = activeSlot
            ? Array.from(
                new Set([activeSlot.sessionId, ...activeSlot.tabs.map((t) => t.sessionId)]),
              )
            : [null];
          await Promise.all(
            sessions.map((sid) =>
              cdpChannel
                .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: script }, sid)
                .then((res) => recordScriptId(clockInitScriptIds, sid, res))
                .catch(() => {}),
            ),
          );
        },
        catch: (e) =>
          new DriverError({ message: `CDP setClockInitScript failed: ${formatError(e)}` }),
      }),

    exposeFunction: (name, fn) =>
      Effect.tryPromise({
        try: async () => {
          flowExposedFunctions.set(name, fn);
          const sessions: Array<string | null> = activeSlot
            ? activeSlot.tabs.map((t) => t.sessionId)
            : [null];
          await Promise.all(sessions.map((sid) => installExposeFunctionOnSession(sid, name)));
        },
        catch: (e) => new DriverError({ message: `CDP exposeFunction failed: ${formatError(e)}` }),
      }),

    getRawPage: () => ({
      kind: "cdp",
      cdpChannel,
      sessionId: activeSlot?.sessionId ?? null,
      browserContextId: activeSlot?.browserContextId ?? null,
      freshCacheWarm: warmList ? { ...warmStats } : null,
      // Resolves once the next context is created and its warm-up (if any) has finished.
      freshCacheWarmSettled: async () => {
        await prefetchedSlotPromise?.catch(() => {});
        await Promise.all(warmsInFlight);
        return { ...warmStats };
      },
    }),

    getCdpSession: (): CdpSessionHandle => ({
      send: <T = CdpJsonObject>(method: string, params?: object) =>
        cdpChannel.sendCommand<T>(method, params ?? {}),
      on: (event: string, listener: (params: object) => void) =>
        cdpChannel.onEvent(event, (params, sid) => {
          if (activeSlot && sid && sid !== activeSlot.sessionId) return;
          listener(params);
        }),
      get sessionId() {
        return activeSlot?.sessionId;
      },
      get browserContextId() {
        return activeSlot?.browserContextId;
      },
    }),

    route: (matcher, handler) =>
      Effect.tryPromise({
        try: async () => {
          routeRules.push({ kind: "handler", matcher, handler });
          await ensureFetchIntercept();
        },
        catch: (e) => new DriverError({ message: `CDP route failed: ${formatError(e)}` }),
      }),

    unroute: (matcher, handler) =>
      Effect.tryPromise({
        try: async () => {
          const previousCount = routeRules.length;
          for (let i = routeRules.length - 1; i >= 0; i--) {
            const r = routeRules[i];
            if (!r) continue;
            if (matchersEqual(r.matcher, matcher) && (!handler || r.handler === handler)) {
              routeRules.splice(i, 1);
            }
          }
          if (routeRules.length === previousCount) return;
          if (routeRules.length === 0) {
            await disableAllFetchInterception();
          } else {
            await ensureFetchIntercept();
          }
        },
        catch: (e) => new DriverError({ message: `CDP unroute failed: ${formatError(e)}` }),
      }),

    mockNetwork: (matcher, response) =>
      Effect.tryPromise({
        try: async () => {
          routeRules.push({ kind: "mock", matcher, response });
          await ensureFetchIntercept();
        },
        catch: (e) => new DriverError({ message: `CDP mockNetwork failed: ${formatError(e)}` }),
      }),

    blockNetwork: (matcher) =>
      Effect.tryPromise({
        try: async () => {
          routeRules.push({ kind: "block", matcher });
          await ensureFetchIntercept();
        },
        catch: (e) => new DriverError({ message: `CDP blockNetwork failed: ${formatError(e)}` }),
      }),

    clearNetworkMocks: () =>
      Effect.tryPromise({
        try: async () => {
          routeRules.length = 0;
          await disableAllFetchInterception();
        },
        catch: (e) =>
          new DriverError({ message: `CDP clearNetworkMocks failed: ${formatError(e)}` }),
      }),

    saveCookies: (path) =>
      Effect.tryPromise({
        try: async () => {
          const cookies = await (async () => {
            if (activeSlot?.browserContextId) {
              const storageRes = await cdpChannel
                .sendCommand<{ cookies?: unknown[] }>(
                  "Storage.getCookies",
                  { browserContextId: activeSlot.browserContextId },
                  null,
                )
                .catch(() => null);
              if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
            }
            const res = await cdpChannel.sendCommand<{
              cookies?: unknown[];
            }>("Network.getCookies");
            return res.cookies ?? [];
          })();
          await writeFile(path, JSON.stringify(cookies, null, 2), "utf8");
        },
        catch: (e) => new DriverError({ message: `CDP saveCookies failed: ${formatError(e)}` }),
      }),

    loadCookies: (path) =>
      Effect.tryPromise({
        try: async () => {
          const cookies = await Schema.decodePromise(CdpJsonFromString)(
            await readFile(path, "utf8"),
          );
          if (Array.isArray(cookies)) {
            await cdpChannel.sendCommand("Network.setCookies", { cookies });
          }
        },
        catch: (e) => new DriverError({ message: `CDP loadCookies failed: ${formatError(e)}` }),
      }),

    getCookies: (urls) =>
      Effect.tryPromise({
        try: async () => {
          if (urls && urls.length > 0) {
            const res = await cdpChannel.sendCommand<{
              cookies?: BrowserCookie[];
            }>("Network.getCookies", { urls });
            return Array.isArray(res.cookies) ? res.cookies : [];
          }
          // Return ALL cookies in the browser context regardless of current page URL (2.22)
          if (activeSlot?.browserContextId) {
            const storageRes = await cdpChannel
              .sendCommand<{ cookies?: BrowserCookie[] }>(
                "Storage.getCookies",
                { browserContextId: activeSlot.browserContextId },
                null,
              )
              .catch(() => null);
            if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
          }
          const allRes = await cdpChannel
            .sendCommand<{ cookies?: BrowserCookie[] }>("Network.getAllCookies")
            .catch(() => null);
          if (Array.isArray(allRes?.cookies)) return allRes.cookies;
          const res = await cdpChannel.sendCommand<{
            cookies?: BrowserCookie[];
          }>("Network.getCookies", {});
          return Array.isArray(res.cookies) ? res.cookies : [];
        },
        catch: (e) => new DriverError({ message: `CDP getCookies failed: ${formatError(e)}` }),
      }),

    setCookies: (cookies) =>
      Effect.tryPromise({
        try: async () => {
          if (cookies.length === 0) return;
          await cdpChannel.sendCommand("Network.setCookies", { cookies });
        },
        catch: (e) => new DriverError({ message: `CDP setCookies failed: ${formatError(e)}` }),
      }),

    clearCookies: () =>
      Effect.tryPromise({
        try: async () => {
          await cdpChannel.sendCommand("Network.clearBrowserCookies");
        },
        catch: (e) => new DriverError({ message: `CDP clearCookies failed: ${formatError(e)}` }),
      }),

    waitForResponse: (matcher, waitOpts) =>
      Effect.tryPromise({
        try: async () => {
          const timeoutMs = waitOpts?.timeout ?? 15_000;
          const matchesActiveSlot = (sid?: string): boolean => {
            const allowed = getSlotSessions(activeSlot);
            if (!allowed || !sid) return true;
            return allowed.has(sid);
          };
          activeResponseWatchers += 1;
          const initialSessions = getSlotSessions(activeSlot);
          if (initialSessions && initialSessions.size > 0) {
            await Promise.all(Array.from(initialSessions).map((sid) => ensureNetworkEnabled(sid)));
          } else {
            await ensureNetworkEnabled(null);
          }
          const requestMethods = new Map<string, string>();
          return await new Promise<BrowserResponseInfo>((resolve, reject) => {
            let cleaned = false;
            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              activeResponseWatchers = Math.max(0, activeResponseWatchers - 1);
              clearTimeout(timer);
              offReq();
              offRes();
            };
            const timer = setTimeout(() => {
              cleanup();
              reject(new Error(`Timed out waiting for response after ${timeoutMs}ms`));
            }, timeoutMs);
            const emitResponse = (
              resp: {
                readonly url?: string;
                readonly status?: number;
                readonly statusText?: string;
                readonly headers?: CdpJsonValue;
              },
              requestId: string,
              sid?: string,
              explicitMethod?: string,
            ) => {
              const responseSid = sid ?? activeSlot?.sessionId ?? null;
              const info: BrowserResponseInfo = {
                url: typeof resp.url === "string" ? resp.url : "",
                status: resp.status ?? 0,
                statusText: typeof resp.statusText === "string" ? resp.statusText : "",
                headers: normalizeCdpHeaders(resp.headers),
                ...ifDefined(
                  explicitMethod ?? requestMethods.get(`${sid ?? ""}:${requestId}`),
                  (defined) => ({ method: defined }),
                ),
                body: () => readNetworkResponseBodyWithRetry(requestId, responseSid),
                json: async () => {
                  const text = info.body ? await info.body() : "";
                  return uncheckedCast(Schema.decodeSync(CdpJsonFromString)(text));
                },
              };
              const matched =
                typeof matcher === "function" ? matcher(info) : matchUrl(matcher, info.url);
              if (matched) {
                cleanup();
                resolve(info);
              }
            };
            const offReq = cdpChannel.onEvent("Network.requestWillBeSent", (params, sid) => {
              if (!matchesActiveSlot(sid)) return;
              const reqId = params.requestId ?? "";
              const key = `${sid ?? ""}:${reqId}`;
              // CDP emits 3xx redirect responses via `redirectResponse` on the follow-up requestWillBeSent
              // rather than `Network.responseReceived`. Match them against the original request's method.
              if (params.redirectResponse) {
                const origMethod = requestMethods.get(key);
                emitResponse(params.redirectResponse, reqId, sid, origMethod);
              }
              if (params.requestId && params.request?.method) {
                requestMethods.set(key, params.request.method);
              }
            });
            const offRes = cdpChannel.onEvent("Network.responseReceived", (params, sid) => {
              if (!matchesActiveSlot(sid)) return;
              const resp = params.response;
              if (!resp) return;
              emitResponse(resp, params.requestId ?? "", sid);
            });
          });
        },
        catch: (e) => new DriverError({ message: `CDP waitForResponse failed: ${formatError(e)}` }),
      }),

    onRequest: (listener) => {
      requestListeners.add(listener);
      const sessions: Array<string | null> = activeSlot
        ? activeSlot.tabs.map((t) => t.sessionId)
        : [null];
      for (const sid of sessions) {
        void ensureNetworkEnabled(sid).catch(ignoreBestEffortFailure);
      }
      return () => {
        requestListeners.delete(listener);
      };
    },

    waitForRequest: (matcher, waitOpts) =>
      Effect.gen(function* () {
        const timeoutMs = waitOpts?.timeout ?? 15_000;
        const sessions: Array<string | null> = activeSlot
          ? activeSlot.tabs.map((t) => t.sessionId)
          : [null];
        yield* Effect.forEach(
          sessions,
          (sid) =>
            Effect.tryPromise({
              try: () => ensureNetworkEnabled(sid),
              catch: (error) => new DriverError({ message: String(error) }),
            }),
          {
            discard: true,
          },
        );
        const request = yield* firstEvent<BrowserRequestInfo>(
          (emit) => {
            requestListeners.add(emit);
            return () => {
              requestListeners.delete(emit);
            };
          },
          (req) => (typeof matcher === "function" ? matcher(req) : matchUrl(matcher, req.url)),
        ).pipe(Effect.timeoutOption(timeoutMs));
        if (Option.isNone(request)) {
          return yield* new DriverError({
            message: `Timed out waiting for request after ${timeoutMs}ms`,
          });
        }
        return request.value;
      }),

    createIsolatedContext: (ctxOpts) =>
      Effect.gen(function* () {
        const runtimeContext = yield* Effect.context();
        const childEmulation =
          ctxOpts?.locale || ctxOpts?.userAgent
            ? {
                ...options.emulation,
                ...ifTruthy(ctxOpts.locale, (v) => ({ locale: v })),
                ...ifTruthy(ctxOpts.userAgent, (v) => ({ userAgent: v })),
              }
            : options.emulation;
        const childDriver = yield* makeLightweightCdpDriver({
          ...options,
          cdpUrl: connectWsUrl ?? options.cdpUrl,
          useBrowserContexts: true,
          freshContextPerFlow: false,
          _markClosedOnKill: true,
          ...ifTruthy(ctxOpts?.viewport, (viewport) => ({ viewport })),
          ...ifDefined(ctxOpts?.deviceScaleFactor, (deviceScaleFactor) => ({
            deviceScaleFactor,
          })),
          ...ifDefined(ctxOpts?.mobile, (mobile) => ({ mobile })),
          ...ifDefined(ctxOpts?.isMobile, (isMobile) => ({ isMobile })),
          ...ifDefined(ctxOpts?.hasTouch, (hasTouch) => ({ hasTouch })),
          ...ifTruthy(ctxOpts?.httpCredentials, (httpCredentials) => ({ httpCredentials })),
          ...ifTruthy(childEmulation, (val) => ({ emulation: val })),
        });
        if (ctxOpts?.url) {
          yield* childDriver.openLink(ctxOpts.url);
        }
        return {
          driver: childDriver,
          close: async () => {
            await Effect.runPromiseWith(runtimeContext)(
              childDriver.killApp("isolated-context"),
            ).catch(() => {});
          },
        };
      }).pipe(
        Effect.mapError(
          (e) =>
            new DriverError({ message: `CDP createIsolatedContext failed: ${formatError(e)}` }),
        ),
      ),

    saveAuthState: (path) =>
      Effect.tryPromise({
        try: async () => {
          const cookies = await (async () => {
            if (activeSlot?.browserContextId) {
              const storageRes = await cdpChannel
                .sendCommand<{ cookies?: unknown[] }>(
                  "Storage.getCookies",
                  { browserContextId: activeSlot.browserContextId },
                  null,
                )
                .catch(() => null);
              if (Array.isArray(storageRes?.cookies)) return storageRes.cookies;
            }
            const res = await cdpChannel.sendCommand<{
              cookies?: unknown[];
            }>("Network.getCookies");
            return res.cookies ?? [];
          })();
          const originState = await cdpChannel
            .evaluate<{ origin: string; localStorage: Array<{ name: string; value: string }> }>(
              `(() => {
                  const entries = [];
                  try {
                    for (let i = 0; i < localStorage.length; i++) {
                      const k = localStorage.key(i);
                      if (k !== null) entries.push({ name: k, value: localStorage.getItem(k) ?? "" });
                    }
                  } catch {}
                  return { origin: window.location.origin, localStorage: entries };
                })()`,
            )
            .catch(() => null);
          const payload = {
            cookies,
            origins: originState && originState.origin !== "null" ? [originState] : [],
          };
          await writeFile(path, JSON.stringify(payload, null, 2), "utf8");
        },
        catch: (e) => new DriverError({ message: `CDP saveAuthState failed: ${formatError(e)}` }),
      }),

    loadAuthState: (path) =>
      Effect.tryPromise({
        try: async () => {
          if (useContexts) {
            const previousSlot = activeSlot;
            activeSlot = await createContextSlot(path);
            slotHasCustomStorageState = true;
            cdpChannel.setSessionId(activeSlot.sessionId);
            activeAuthenticatorId = activeSlot.authenticatorId;
            if (previousSlot) disposeSlotInBackground(previousSlot);
            return;
          }
          const state = await loadStorageStateFile(path);
          if (state?.cookies?.length) {
            await cdpChannel.sendCommand("Network.setCookies", { cookies: state.cookies });
          }
        },
        catch: (e) => new DriverError({ message: `CDP loadAuthState failed: ${formatError(e)}` }),
      }),

    enableVirtualAuthenticator: (opts) =>
      Effect.tryPromise({
        try: async () => {
          const authId = await attachVirtualAuthenticatorForSession(
            activeSlot?.sessionId ?? null,
            opts,
          );
          if (activeSlot) {
            setSlotAuthenticatorId(activeSlot, authId);
          } else {
            activeAuthenticatorId = authId;
          }
          return authId;
        },
        catch: (e) =>
          new DriverError({
            message: `CDP enableVirtualAuthenticator failed: ${formatError(e)}`,
          }),
      }),

    removeVirtualAuthenticator: (authenticatorId) =>
      Effect.tryPromise({
        try: async () => {
          const id = authenticatorId ?? activeAuthenticatorId;
          if (!id) return;
          await cdpChannel.sendCommand("WebAuthn.removeVirtualAuthenticator", {
            authenticatorId: id,
          });
          if (id === activeAuthenticatorId) activeAuthenticatorId = undefined;
          if (activeSlot) {
            if (activeSlot.authenticatorId === id) {
              activeSlot.authenticatorId = undefined;
            }
            for (const tab of activeSlot.tabs) {
              if (tab.authenticatorId === id) {
                tab.authenticatorId = undefined;
              }
            }
          }
        },
        catch: (e) =>
          new DriverError({
            message: `CDP removeVirtualAuthenticator failed: ${formatError(e)}`,
          }),
      }),

    getVirtualCredentials: (authenticatorId) =>
      Effect.tryPromise({
        try: async () => {
          const id = authenticatorId ?? activeAuthenticatorId;
          if (!id) return [];
          const res = await cdpChannel.sendCommand<{ credentials?: VirtualCredential[] }>(
            "WebAuthn.getCredentials",
            {
              authenticatorId: id,
            },
          );
          return Array.isArray(res.credentials) ? res.credentials : [];
        },
        catch: (e) =>
          new DriverError({ message: `CDP getVirtualCredentials failed: ${formatError(e)}` }),
      }),

    addVirtualCredential: (credential: VirtualCredentialInput, authenticatorId?: string) =>
      Effect.tryPromise({
        try: async () => {
          let id = authenticatorId ?? activeAuthenticatorId;
          if (!id) {
            id = await attachVirtualAuthenticatorForSession(activeSlot?.sessionId ?? null);
            if (activeSlot) {
              setSlotAuthenticatorId(activeSlot, id);
            } else {
              activeAuthenticatorId = id;
            }
          }
          await cdpChannel.sendCommand("WebAuthn.addCredential", {
            authenticatorId: id,
            credential: {
              credentialId: credential.credentialId,
              isResidentCredential: credential.isResidentCredential,
              privateKey: credential.privateKey,
              signCount: credential.signCount ?? 0,
              ...ifDefined(credential.rpId, (v) => ({ rpId: v })),
              ...ifDefined(credential.userHandle, (v) => ({ userHandle: v })),
              ...ifDefined(credential.userName, (v) => ({ userName: v })),
            },
          });
        },
        catch: (e) =>
          new DriverError({ message: `CDP addVirtualCredential failed: ${formatError(e)}` }),
      }),

    clearVirtualCredentials: (authenticatorId) =>
      Effect.tryPromise({
        try: async () => {
          const id = authenticatorId ?? activeAuthenticatorId;
          if (!id) return;
          await cdpChannel.sendCommand("WebAuthn.clearCredentials", { authenticatorId: id });
        },
        catch: (e) =>
          new DriverError({ message: `CDP clearVirtualCredentials failed: ${formatError(e)}` }),
      }),

    ...browserLogs.driver,

    getHAR: () =>
      har
        ? Effect.promise(() => har.flush()).pipe(Effect.map(() => har.toHAR()))
        : Effect.promise(async () => {
            const { createCdpHarRecorder } = await import("../channels/cdp-har.js");
            return createCdpHarRecorder().toHAR();
          }),

    // Same YAML as Playwright's locator.ariaSnapshot(); waits for the element like Playwright does.
    getAriaSnapshot: (selector, timeout) =>
      Effect.tryPromise({
        try: async () => {
          if (typeof selector === "object" && "point" in selector) {
            throw new Error("ARIA snapshots require a locator, not a point");
          }
          const expr = buildDomAriaSnapshotScript(selector);
          const deadline = Date.now() + (timeout ?? 5_000);
          for (;;) {
            const res = await cdpChannel.evaluate<{ ok: boolean; yaml?: string }>(expr);
            if (res.ok) return res.yaml ?? "";
            if (Date.now() >= deadline) throw new Error("no element matches the selector");
            await new Promise((r) => setTimeout(r, 50));
          }
        },
        catch: (e) => new DriverError({ message: `CDP getAriaSnapshot failed: ${formatError(e)}` }),
      }),

    setNetworkConditions: (conditions: NetworkConditions) =>
      Effect.tryPromise({
        try: async () => {
          hasNetworkConditionsDirty = true;
          currentNetworkConditions = { ...conditions };
          // Apply to ALL tabs in the active browser context (3.16), and to their dedicated and
          // service workers (0.30.1): a worker's fetch is not covered by its page's emulation.
          const sessions: Array<string | null> = activeSlot
            ? Array.from(
                new Set([
                  activeSlot.sessionId,
                  ...activeSlot.tabs.map((t) => t.sessionId),
                  ...workerSessions.keys(),
                ]),
              )
            : [null, ...workerSessions.keys()];
          await Promise.all(
            sessions.map((sid) => applyNetworkConditionsToSession(sid, conditions)),
          );
        },
        catch: (e) =>
          new DriverError({ message: `CDP setNetworkConditions failed: ${formatError(e)}` }),
      }),

    uploadFile: (selector: Selector, filePath: UploadFileInput) =>
      Effect.tryPromise({
        try: async () => {
          const rawItems = Array.isArray(filePath) ? filePath : [filePath];
          const hasInMemoryPayload = rawItems.some((item) => typeof item !== "string");
          await cdpChannel.sendCommand("DOM.enable");
          await cdpChannel.sendCommand("DOM.getDocument", { depth: 0 }).catch(() => {});

          const attachTimeout = resolveUploadAttachTimeout();
          const initialObjectId = await waitForUploadTargetObjectId(selector, attachTimeout);
          const objectId = await resolveFileInputObjectId(initialObjectId, selector, attachTimeout);

          if (hasInMemoryPayload) {
            await uploadInMemoryFiles(objectId, rawItems);
            return;
          }
          const files = rawItems.filter((item): item is string => typeof item === "string");
          await setFileInputPaths(objectId, files);
        },
        catch: (e) => new DriverError({ message: `CDP uploadFile failed: ${formatError(e)}` }),
      }),

    downloadFile: (destPath: string) =>
      Effect.tryPromise({
        try: async () => {
          await ensureDownloadBehaviorForActiveContext();
          const downloaded =
            completedDownloads.shift() ??
            (await new Promise<CompletedCdpDownload>((resolve, reject) => {
              const timer = setTimeout(() => {
                reject(new Error("Timed out waiting for CDP file download"));
              }, 15_000);
              downloadWaiters.push({
                resolve: (entry) => {
                  clearTimeout(timer);
                  resolve(entry);
                },
                reject: (err) => {
                  clearTimeout(timer);
                  reject(err);
                },
              });
            }));
          await copyFile(downloaded.filePath, destPath);
        },
        catch: (e) => new DriverError({ message: `CDP downloadFile failed: ${formatError(e)}` }),
      }),

    dragAndDrop: (fromX: number, fromY: number, toX: number, toY: number, steps = 10) =>
      Effect.tryPromise({
        try: async () => {
          // Move real pointer to source first so hover-revealed drag handles stay mounted,
          // then check + start HTML5 Drag and Drop (`draggable="true"`) in a single evaluate.
          await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: fromX,
            y: fromY,
            modifiers: heldModifiers,
            pointerType: "mouse",
          });
          const startedHtml5Drag = await cdpChannel
            .evaluate<boolean>(
              `((fx, fy) => {
                  const hit = document.elementFromPoint(fx, fy);
                  const src = hit && hit.closest ? hit.closest('[draggable="true"]') : null;
                  if (!src) return false;
                  const dt = new DataTransfer();
                  window.__spanaDragState = { src, dt };
                  src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: fx, clientY: fy, dataTransfer: dt }));
                  return true;
                })(${fromX}, ${fromY})`,
            )
            .catch(() => false);
          if (startedHtml5Drag) {
            await cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: toX,
              y: toY,
              modifiers: heldModifiers,
              pointerType: "mouse",
            });
            await cdpChannel.evaluate(
              `(async (tx, ty) => {
                  await new Promise((r) => ${PAGE_NATIVE}.requestAnimationFrame(r));
                  const st = window.__spanaDragState;
                  delete window.__spanaDragState;
                  if (!st) return false;
                  const dst = document.elementFromPoint(tx, ty) || document.body;
                  dst.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  st.src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: st.dt }));
                  return true;
                })(${toX}, ${toY})`,
            );
            lastMouseX = toX;
            lastMouseY = toY;
            return;
          }
          const totalSteps = Math.max(1, Math.round(steps));
          // Pipeline press + intermediate moves + release in FIFO order over CDP (~1 RTT instead of ~12 frames).
          const dragEvents: Array<Promise<unknown>> = [
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: fromX,
              y: fromY,
              button: "left",
              buttons: 1,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
          ];
          for (let i = 1; i <= totalSteps; i++) {
            const t = i / totalSteps;
            dragEvents.push(
              cdpChannel.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: fromX + (toX - fromX) * t,
                y: fromY + (toY - fromY) * t,
                button: "left",
                buttons: 1,
                modifiers: heldModifiers,
                pointerType: "mouse",
              }),
            );
          }
          dragEvents.push(
            cdpChannel.sendCommand("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: toX,
              y: toY,
              button: "left",
              buttons: 0,
              clickCount: 1,
              modifiers: heldModifiers,
              pointerType: "mouse",
            }),
          );
          await Promise.all(dragEvents);
          lastMouseX = toX;
          lastMouseY = toY;
        },
        catch: (e) => new DriverError({ message: `CDP dragAndDrop failed: ${formatError(e)}` }),
      }),

    setViewport: (viewport) =>
      Effect.tryPromise({
        try: async () => {
          const transition = updateViewportTrackingState(viewport);
          if (transition.wasMobileOrTouch && !transition.nextMobile && !transition.nextHasTouch) {
            await clearMobileTouchEmulation();
          }
          const metrics = {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: transition.nextDpr,
            mobile: transition.nextMobile,
          };
          await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", metrics);
          if (transition.nextHasTouch) {
            await cdpChannel
              .sendCommand("Emulation.setTouchEmulationEnabled", {
                enabled: true,
                maxTouchPoints: 5,
              })
              .catch(() => {});
          } else if (!transition.wasMobileOrTouch && viewport.hasTouch === false) {
            await clearMobileTouchEmulation();
            await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", metrics);
          }
        },
        catch: (e) => new DriverError({ message: `CDP setViewport failed: ${formatError(e)}` }),
      }),

    // Same rule as the Playwright driver: swap width and height when they disagree with the asked orientation.
    setOrientation: (orientation) =>
      Effect.tryPromise({
        try: async () => {
          if (
            (orientation === "portrait" && width > height) ||
            (orientation === "landscape" && height > width)
          ) {
            [width, height] = [height, width];
            hasDeviceMetricsDirty = true;
            await cdpChannel.sendCommand("Emulation.setDeviceMetricsOverride", {
              width,
              height,
              deviceScaleFactor: currentDeviceScaleFactor,
              mobile: currentMobile,
              screenOrientation:
                orientation === "portrait"
                  ? { type: "portraitPrimary", angle: 0 }
                  : { type: "landscapePrimary", angle: 90 },
            });
          }
        },
        catch: (e) => new DriverError({ message: `CDP setOrientation failed: ${formatError(e)}` }),
      }),

    setEmulation: (emulationOpts: BrowserEmulationOptions) =>
      Effect.tryPromise({
        try: async () => {
          const emuOps: Array<Promise<unknown>> = [];
          const features = buildEmulationMediaFeatures(emulationOpts);
          if (features.length > 0) {
            hasEmulatedMediaDirty = true;
            emuOps.push(cdpChannel.sendCommand("Emulation.setEmulatedMedia", { features }));
          }
          if (emulationOpts.timezoneId !== undefined) {
            hasTimezoneDirty = true;
            emuOps.push(
              cdpChannel
                .sendCommand("Emulation.setTimezoneOverride", {
                  timezoneId: emulationOpts.timezoneId,
                })
                .catch(() => {}),
            );
          }
          await pushUserAgentAndLocaleEmulationOps(emulationOpts, emuOps);
          if (emuOps.length > 0) {
            await Promise.all(emuOps);
          }
        },
        catch: (e) => new DriverError({ message: `CDP setEmulation failed: ${formatError(e)}` }),
      }),

    setDialogHandler: (handler) =>
      Effect.sync(() => {
        dialogHandler = handler;
      }),

    getClipboard: () =>
      Effect.tryPromise({
        try: async () => {
          if (activeSlot?.browserContextId) {
            await grantPermissionsMerged(["clipboardReadWrite", "clipboardSanitizedWrite"]).catch(
              () => {},
            );
          }
          const res = await cdpChannel.sendCommand<{ result?: { value?: unknown } }>(
            "Runtime.evaluate",
            {
              expression: `(async () => {
                if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
                  try { return await navigator.clipboard.readText(); } catch {}
                }
                return typeof window.__spanaClipboardText === "string" ? window.__spanaClipboardText : "";
              })()`,
              awaitPromise: true,
              returnByValue: true,
              userGesture: true,
            },
          );
          return typeof res.result?.value === "string" ? res.result.value : "";
        },
        catch: (e) => new DriverError({ message: `CDP getClipboard failed: ${formatError(e)}` }),
      }),

    setClipboard: (text: string) =>
      Effect.tryPromise({
        try: async () => {
          if (activeSlot?.browserContextId) {
            await grantPermissionsMerged(["clipboardReadWrite", "clipboardSanitizedWrite"]).catch(
              () => {},
            );
          }
          const encoded = JSON.stringify(text);
          await cdpChannel.sendCommand("Runtime.evaluate", {
            expression: `(async (txt) => {
                window.__spanaClipboardText = txt;
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                  try { await navigator.clipboard.writeText(txt); return; } catch {}
                }
              })(${encoded})`,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
          });
        },
        catch: (e) => new DriverError({ message: `CDP setClipboard failed: ${formatError(e)}` }),
      }),

    waitForDownload: (triggerFn, dlOpts) =>
      Effect.tryPromise({
        try: async (): Promise<BrowserDownloadInfo> => {
          const timeoutMs = dlOpts?.timeout ?? 15_000;
          await ensureDownloadBehaviorForActiveContext();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let waiterEntry:
            | {
                resolve: (dl: CompletedCdpDownload) => void;
                reject: (err: Error) => void;
              }
            | undefined;
          const cleanup = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            if (waiterEntry) {
              const idx = downloadWaiters.indexOf(waiterEntry);
              if (idx >= 0) downloadWaiters.splice(idx, 1);
              waiterEntry = undefined;
            }
          };
          const downloadPromise = new Promise<CompletedCdpDownload>((resolve, reject) => {
            timer = setTimeout(() => {
              cleanup();
              reject(new Error(`Timed out waiting for download after ${timeoutMs}ms`));
            }, timeoutMs);
            waiterEntry = {
              resolve: (entry) => {
                cleanup();
                resolve(entry);
              },
              reject: (err) => {
                cleanup();
                reject(err);
              },
            };
            downloadWaiters.push(waiterEntry);
          });
          downloadPromise.catch(handledByLaterAwait);
          let entry: CompletedCdpDownload;
          try {
            await triggerFn();
            entry = await downloadPromise;
          } finally {
            cleanup();
          }
          return {
            suggestedFilename: entry.suggestedFilename,
            path: entry.filePath,
            url: entry.url,
            text: () => readFile(entry.filePath, "utf8"),
            bytes: async () => new Uint8Array(await readFile(entry.filePath)),
            saveAs: async (destPath: string) => {
              await copyFile(entry.filePath, destPath);
            },
          };
        },
        catch: (e) => new DriverError({ message: `CDP waitForDownload failed: ${formatError(e)}` }),
      }),

    newTab: (url?: string) =>
      Effect.tryPromise({
        try: async () => {
          if (!activeSlot) {
            throw new Error("newTab() requires browser-context mode (engine: 'cdp')");
          }
          const targetUrl = url ? await resolveUrlAsync(url) : "about:blank";
          const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
            "Target.createTarget",
            {
              url: targetUrl,
              browserContextId: activeSlot.browserContextId,
            },
            null,
          );
          // Target.setAutoAttach may have already attached & pushed this targetId — reuse it instead of duplicating! (1.26)
          const autoTracked = activeSlot.tabs.find((t) => t.targetId === targetRes.targetId);
          let sessionId = autoTracked?.sessionId;
          if (!sessionId) {
            const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
              "Target.attachToTarget",
              { targetId: targetRes.targetId, flatten: true },
              null,
            );
            sessionId = attachRes.sessionId;
          }
          const authenticatorId = await configureSession(sessionId, options.storageState, true);
          const existingAfter = activeSlot.tabs.find((t) => t.targetId === targetRes.targetId);
          const tabId = existingAfter?.tabId ?? `tab-${nextTabSeq++}`;
          const tabEntry: CdpTabEntry = {
            tabId,
            targetId: targetRes.targetId,
            sessionId,
            authenticatorId,
          };
          // Deduplicate by targetId so closeTab() never picks a duplicate entry for the closing target
          activeSlot.tabs = [
            ...activeSlot.tabs.filter((t) => t.targetId !== targetRes.targetId),
            tabEntry,
          ];
          activateSlotTab(activeSlot, tabEntry);
          return tabId;
        },
        catch: (e) => new DriverError({ message: `CDP newTab failed: ${formatError(e)}` }),
      }),

    switchToTab: (index: number) =>
      Effect.tryPromise({
        try: async () => {
          if (!activeSlot || !activeSlot.tabs[index]) {
            throw new Error(`Tab index ${index} is out of range.`);
          }
          const target = activeSlot.tabs[index];
          activateSlotTab(activeSlot, target);
          await cdpChannel
            .sendCommand("Target.activateTarget", { targetId: target.targetId }, null)
            .catch(() => {});
        },
        catch: (e) => new DriverError({ message: `CDP switchToTab failed: ${formatError(e)}` }),
      }),

    closeTab: () =>
      Effect.tryPromise({
        try: async () => {
          if (!activeSlot) return;
          if (activeSlot.tabs.length <= 1) {
            await navigate("about:blank");
            return;
          }
          const currentSid = activeSlot.sessionId;
          const idx = activeSlot.tabs.findIndex((t) => t.sessionId === currentSid);
          const closing = activeSlot.tabs[idx >= 0 ? idx : activeSlot.tabs.length - 1];
          if (!closing) return;
          activeSlot.tabs = activeSlot.tabs.filter(
            (t) => t.targetId !== closing.targetId && t.sessionId !== closing.sessionId,
          );
          if (activeSlot.tabs.length === 0) {
            // Ensure tab-0 always exists if all entries pointed at the same targetId
            const targetRes = await cdpChannel.sendCommand<{ targetId: string }>(
              "Target.createTarget",
              {
                url: "about:blank",
                browserContextId: activeSlot.browserContextId,
                width: initialWidth,
                height: initialHeight,
              },
              null,
            );
            const attachRes = await cdpChannel.sendCommand<{ sessionId: string }>(
              "Target.attachToTarget",
              { targetId: targetRes.targetId, flatten: true },
              null,
            );
            const authenticatorId = await configureSession(
              attachRes.sessionId,
              options.storageState,
              true,
            );
            activeSlot.tabs = [
              {
                tabId: `tab-${nextTabSeq++}`,
                targetId: targetRes.targetId,
                sessionId: attachRes.sessionId,
                authenticatorId,
              },
            ];
          }
          const fallback =
            activeSlot.tabs[Math.max(0, Math.min(idx - 1, activeSlot.tabs.length - 1))];
          if (!fallback) return;
          activateSlotTab(activeSlot, fallback);
          await cdpChannel
            .sendCommand("Target.closeTarget", { targetId: closing.targetId }, null)
            .catch(() => {});
        },
        catch: (e) => new DriverError({ message: `CDP closeTab failed: ${formatError(e)}` }),
      }),

    getTabIds: () =>
      Effect.sync(() => (activeSlot ? activeSlot.tabs.map((t) => t.tabId) : ["tab-1"])),
  };

  return service;
});

export function createLightweightCdpDriver(
  options: LightweightCdpDriverOptions,
): Effect.Effect<RawDriverService, DriverError> {
  return makeLightweightCdpDriver(options);
}
