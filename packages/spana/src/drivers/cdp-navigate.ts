/**
 * `Page.navigate` with recovery for a navigation that never starts.
 *
 * Seen on chrome-headless-shell (collie): right after the app navigated itself (a pairing page that
 * leaves itself), a flow's next `Page.navigate` got no reply for 30 s. The CDP log showed why: our
 * navigation started (`frameStartedNavigating`), then the page's own in-flight navigation committed
 * 11 ms later (`frameNavigated`, another loaderId) and superseded it; the reply (`ERR_ABORTED`)
 * came only after 30 s. So a main-frame commit of another navigation before ours is re-issued at
 * once. Also handled: a `Page.navigate` that gets no reply at all. The page still answers `Runtime.evaluate`, the
 * server never sees the request, no history entry is created, and the call only ends at the
 * navigation timeout (30 s). `Page.stopLoading` and a second `Page.navigate` to the same URL then
 * commit at once. So: when neither the reply nor any sign that the navigation started arrives
 * within `stallMs`, stop loading and navigate again (bounded, logged). A slow server is not a
 * stall: the browser reports the navigation's start long before the response.
 */

import { ifDefined } from "../core/compact.js";
import { isCdpJsonObject, type CdpJsonObject, type CdpJsonValue } from "../channels/cdp-client.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { asOptString, isRecord } from "../core/type-guards.js";

function asCdpObject(value: CdpJsonValue): CdpJsonObject | undefined {
  return isCdpJsonObject(value) ? value : undefined;
}

function parseNavigateResult(value: CdpJsonValue): NavigateResult | null {
  if (!isRecord(value)) return null;
  return {
    ...ifDefined(asOptString(value["frameId"]), (defined) => ({ frameId: defined })),
    ...ifDefined(asOptString(value["loaderId"]), (defined) => ({ loaderId: defined })),
    ...ifDefined(asOptString(value["errorText"]), (defined) => ({ errorText: defined })),
  };
}

interface NavigateCommandParams {
  readonly url?: string;
}

export interface NavigateChannel {
  sendCommand(
    method: string,
    params?: NavigateCommandParams,
    sessionId?: string | null,
    timeoutMs?: number,
  ): Promise<CdpJsonValue>;
  onEvent(
    method: string,
    listener: (params: CdpJsonObject, sessionId?: string) => void,
  ): () => void;
}

export interface NavigateResult {
  frameId?: string;
  loaderId?: string;
  errorText?: string;
}

export interface NavigateOptions {
  /** Session that navigates (`undefined`: the channel's active session). */
  sessionId?: string;
  /** Session whose events count as progress (default `sessionId`; none: any session). */
  eventSessionId?: string | undefined;
  /** Total budget for the reply, as the plain `Page.navigate` timeout. */
  timeoutMs: number;
  /** Main frame id when known, so child-frame loads do not count as progress. */
  mainFrameId?: string;
  /** No reply and no navigation start within this long counts as a stall. Default 3000 ms. */
  stallMs?: number;
  /** Re-issued navigations after a stall. Default 2. */
  maxRetries?: number;
  log?: (message: string) => void;
}

/** Events that show the browser started (or finished) a main-frame navigation. */
const PROGRESS_EVENTS = [
  "Page.frameStartedNavigating",
  "Page.frameRequestedNavigation",
  "Page.frameStartedLoading",
  "Page.frameNavigated",
  "Page.navigatedWithinDocument",
  "Network.requestWillBeSent",
] as const;

type ProgressEventMethod = (typeof PROGRESS_EVENTS)[number];

const DEFAULT_NAVIGATE_STALL_MS = 3_000;

function nonnegativeFiniteOption(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number, got ${String(value)}`);
  }
  return value;
}

function nonnegativeIntegerOption(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function navigateStallMsFromEnv(): number | undefined {
  const raw = process.env["SPANA_NAVIGATE_STALL_MS"];
  if (raw === undefined || raw.trim() === "") return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function matchesEventSession(eventSid: string | undefined, fromSid: string | undefined): boolean {
  return !eventSid || !fromSid || fromSid === eventSid;
}

function isMainFrameMatch(
  mainFrameId: string | undefined,
  frameId: CdpJsonValue,
  parentId?: CdpJsonValue,
): boolean {
  if (parentId) return false;
  if (!mainFrameId || typeof frameId !== "string") return true;
  return frameId === mainFrameId;
}

function sameUrl(a: CdpJsonValue, b: string): boolean {
  if (typeof a !== "string") return false;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function isProgressEvent(
  method: ProgressEventMethod,
  params: CdpJsonObject,
  mainFrameId: string | undefined,
): boolean {
  if (method === "Page.frameNavigated") {
    const frame = asCdpObject(params["frame"]);
    return isMainFrameMatch(mainFrameId, frame?.["id"], frame?.["parentId"]);
  }
  if (method === "Network.requestWillBeSent") {
    return params["type"] === "Document" && isMainFrameMatch(mainFrameId, params["frameId"]);
  }
  return isMainFrameMatch(mainFrameId, params["frameId"]);
}

interface NavigateTracker {
  resetAttempt(): void;
  hasProgressed(): boolean;
  hasStarted(): boolean;
  setOnSuperseded(cb: (() => void) | undefined): void;
  dispose(): void;
}

function createNavigateTracker(
  channel: NavigateChannel,
  url: string,
  eventSid: string | undefined,
  mainFrameId: string | undefined,
): NavigateTracker {
  let progressed = false;
  let ourLoaderId: string | undefined;
  let committed = false;
  let onSuperseded: (() => void) | undefined;

  const offs = PROGRESS_EVENTS.map((method) =>
    channel.onEvent(method, (params, fromSid) => {
      if (!matchesEventSession(eventSid, fromSid)) return;
      if (isProgressEvent(method, params, mainFrameId)) progressed = true;
    }),
  );

  offs.push(
    channel.onEvent("Page.frameStartedNavigating", (params, fromSid) => {
      if (
        !matchesEventSession(eventSid, fromSid) ||
        ourLoaderId ||
        !isMainFrameMatch(mainFrameId, params["frameId"])
      ) {
        return;
      }
      const loaderId = asOptString(params["loaderId"]);
      if (loaderId !== undefined && sameUrl(params["url"], url)) {
        ourLoaderId = loaderId;
      }
    }),
    channel.onEvent("Page.frameNavigated", (params, fromSid) => {
      if (!matchesEventSession(eventSid, fromSid) || !ourLoaderId || committed) return;
      const frame = asCdpObject(params["frame"]);
      if (!frame || frame["parentId"]) return;
      if (frame["loaderId"] === ourLoaderId) committed = true;
      // Chromium can commit the preceding navigation's error document after the
      // next request starts. That commit does not cancel the new loader. Retrying
      // here can load the destination twice, including any page-load side effects.
      else if (!frame["unreachableUrl"]) onSuperseded?.();
    }),
  );

  return {
    resetAttempt() {
      progressed = false;
      ourLoaderId = undefined;
      committed = false;
    },
    hasProgressed: () => progressed,
    hasStarted: () => ourLoaderId !== undefined,
    setOnSuperseded(cb) {
      onSuperseded = cb;
    },
    dispose() {
      for (const off of offs) off();
    },
  };
}

/** Wait for the current document's DOMContentLoaded (at most 2 s). */
function waitForDomContentLoaded(
  channel: NavigateChannel,
  eventSid: string | undefined,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, 2_000);
    const off = channel.onEvent("Page.domContentEventFired", (_p, fromSid) => {
      if (!matchesEventSession(eventSid, fromSid)) return;
      done();
    });
    function done() {
      clearTimeout(timer);
      off();
      resolve();
    }
  });
}

function stopLoadingBestEffort(channel: NavigateChannel, sid: string | undefined): Promise<void> {
  return channel.sendCommand("Page.stopLoading", {}, sid, 2_000).then(
    () => undefined,
    (error) => {
      ignoreBestEffortFailure(error);
    },
  );
}

type NavigateRaceOutcome =
  | { readonly kind: "reply"; readonly result: NavigateResult | null }
  | { readonly kind: "stall" }
  | { readonly kind: "superseded" };

function raceNavigateAttempt(
  reply: Promise<NavigateResult | null>,
  stallMs: number,
  tracker: NavigateTracker,
): Promise<NavigateRaceOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<NavigateRaceOutcome>((resolve) => {
    timer = setTimeout(() => {
      if (!tracker.hasProgressed()) resolve({ kind: "stall" });
    }, stallMs);
  });
  const superseded = new Promise<NavigateRaceOutcome>((resolve) => {
    tracker.setOnSuperseded(() => resolve({ kind: "superseded" }));
  });
  const replyOutcome = reply.then((result): NavigateRaceOutcome => ({ kind: "reply", result }));
  return Promise.race([replyOutcome, stalled, superseded]).finally(() => {
    clearTimeout(timer);
    tracker.setOnSuperseded(undefined);
  });
}

interface NavigateAttemptContext {
  readonly channel: NavigateChannel;
  readonly url: string;
  readonly options: NavigateOptions;
  readonly sid: string | undefined;
  readonly eventSid: string | undefined;
  readonly stallMs: number;
  readonly maxRetries: number;
  readonly deadline: number;
  readonly tracker: NavigateTracker;
}

async function runNavigateAttempt(
  ctx: NavigateAttemptContext,
  attempt: number,
): Promise<NavigateResult | null> {
  ctx.tracker.resetAttempt();
  const remaining = Math.max(1, ctx.deadline - Date.now());
  const reply = ctx.channel
    .sendCommand("Page.navigate", { url: ctx.url }, ctx.sid, remaining)
    .then(parseNavigateResult);
  if (attempt >= ctx.maxRetries || remaining <= ctx.stallMs) return await reply;

  const outcome = await raceNavigateAttempt(reply, ctx.stallMs, ctx.tracker);
  if (outcome.kind === "reply") {
    // Aborted before it ever started: another navigation's commit cancelled it. Try again
    // once that document is in (a 204 or a download starts first, so it is not retried).
    if (outcome.result?.errorText === "net::ERR_ABORTED" && !ctx.tracker.hasStarted()) {
      ctx.options.log?.(
        `[spana] Page.navigate to ${ctx.url} was aborted before it started; navigating again ` +
          `(retry ${attempt + 1} of ${ctx.maxRetries})`,
      );
      await waitForDomContentLoaded(ctx.channel, ctx.eventSid);
      await stopLoadingBestEffort(ctx.channel, ctx.sid);
      return runNavigateAttempt(ctx, attempt + 1);
    }
    return outcome.result;
  }

  // The abandoned command may still reply or time out later; neither matters now.
  reply.catch(ignoreBestEffortFailure);
  if (outcome.kind === "superseded") {
    ctx.options.log?.(
      `[spana] Page.navigate to ${ctx.url} was superseded by the page's own navigation; ` +
        `navigating again (retry ${attempt + 1} of ${ctx.maxRetries})`,
    );
    // Our first request is still pending in the browser (its reply would come after 30 s),
    // and a new Page.navigate is aborted at once until the load is stopped (seen on the shell).
    await waitForDomContentLoaded(ctx.channel, ctx.eventSid);
    await stopLoadingBestEffort(ctx.channel, ctx.sid);
    return runNavigateAttempt(ctx, attempt + 1);
  }
  ctx.options.log?.(
    `[spana] Page.navigate to ${ctx.url} got no reply and did not start within ${ctx.stallMs}ms; ` +
      `stopping the load and navigating again (retry ${attempt + 1} of ${ctx.maxRetries})`,
  );
  await stopLoadingBestEffort(ctx.channel, ctx.sid);
  return runNavigateAttempt(ctx, attempt + 1);
}

export async function navigateWithStallRecovery(
  channel: NavigateChannel,
  url: string,
  options: NavigateOptions,
): Promise<NavigateResult | null> {
  const timeoutMs = nonnegativeFiniteOption("timeoutMs", options.timeoutMs);
  const configuredStallMs =
    options.stallMs ?? navigateStallMsFromEnv() ?? DEFAULT_NAVIGATE_STALL_MS;
  const stallMs = nonnegativeFiniteOption("stallMs", configuredStallMs);
  // SPANA_NAVIGATE_STALL_MS=0 turns the recovery off.
  const configuredMaxRetries = stallMs > 0 ? (options.maxRetries ?? 2) : 0;
  const maxRetries = nonnegativeIntegerOption("maxRetries", configuredMaxRetries);
  const sid = options.sessionId;
  const eventSid = options.eventSessionId ?? sid;
  const tracker = createNavigateTracker(channel, url, eventSid, options.mainFrameId);
  const ctx: NavigateAttemptContext = {
    channel,
    url,
    options,
    sid,
    eventSid,
    stallMs,
    maxRetries,
    deadline: Date.now() + timeoutMs,
    tracker,
  };
  try {
    return await runNavigateAttempt(ctx, 0);
  } finally {
    tracker.dispose();
  }
}
