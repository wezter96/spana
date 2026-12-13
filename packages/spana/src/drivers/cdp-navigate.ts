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

import { ignoreBestEffortFailure } from "../core/rejections.js";
import { asOptString, isRecord } from "../core/type-guards.js";

function parseNavigateResult(value: unknown): NavigateResult | null {
  if (!isRecord(value)) return null;
  return {
    frameId: asOptString(value["frameId"]),
    loaderId: asOptString(value["loaderId"]),
    errorText: asOptString(value["errorText"]),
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
  ): Promise<unknown>;
  onEvent(method: string, listener: (params: unknown, sessionId?: string) => void): () => void;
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
  eventSessionId?: string;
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

const DEFAULT_NAVIGATE_STALL_MS = 3_000;

function navigateStallMsFromEnv(): number | undefined {
  const raw = process.env["SPANA_NAVIGATE_STALL_MS"];
  if (raw === undefined || raw.trim() === "") return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export async function navigateWithStallRecovery(
  channel: NavigateChannel,
  url: string,
  options: NavigateOptions,
): Promise<NavigateResult | null> {
  const stallMs = options.stallMs ?? navigateStallMsFromEnv() ?? DEFAULT_NAVIGATE_STALL_MS;
  // SPANA_NAVIGATE_STALL_MS=0 turns the recovery off.
  const maxRetries = stallMs > 0 ? (options.maxRetries ?? 2) : 0;
  const sid = options.sessionId;
  const eventSid = options.eventSessionId ?? sid;
  const deadline = Date.now() + options.timeoutMs;
  let progressed = false;

  const isMainFrame = (frameId: unknown, parentId?: unknown): boolean => {
    if (parentId) return false;
    if (!options.mainFrameId || typeof frameId !== "string") return true;
    return frameId === options.mainFrameId;
  };
  const offs = PROGRESS_EVENTS.map((method) =>
    channel.onEvent(method, (params, fromSid) => {
      if (eventSid && fromSid && fromSid !== eventSid) return;
      if (!isRecord(params)) return;
      if (method === "Page.frameNavigated") {
        const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
        if (isMainFrame(frame?.["id"], frame?.["parentId"])) progressed = true;
      } else if (method === "Network.requestWillBeSent") {
        if (params["type"] === "Document" && isMainFrame(params["frameId"])) progressed = true;
      } else if (isMainFrame(params["frameId"])) {
        progressed = true;
      }
    }),
  );

  // Our navigation's loaderId (from its start), whether it committed, and whether another
  // main-frame navigation committed first.
  let ourLoaderId: string | undefined;
  let committed = false;
  let onSuperseded: (() => void) | undefined;
  const sameUrl = (a: unknown, b: string): boolean => {
    if (typeof a !== "string") return false;
    try {
      return new URL(a).href === new URL(b).href;
    } catch {
      return a === b;
    }
  };
  offs.push(
    channel.onEvent("Page.frameStartedNavigating", (params, fromSid) => {
      if (eventSid && fromSid && fromSid !== eventSid) return;
      if (!isRecord(params)) return;
      const loaderId = asOptString(params["loaderId"]);
      if (!ourLoaderId && loaderId !== undefined && sameUrl(params["url"], url)) {
        ourLoaderId = loaderId;
      }
    }),
    channel.onEvent("Page.frameNavigated", (params, fromSid) => {
      if (eventSid && fromSid && fromSid !== eventSid) return;
      if (!isRecord(params)) return;
      const frame = isRecord(params["frame"]) ? params["frame"] : undefined;
      if (!frame || frame["parentId"] || !ourLoaderId || committed) return;
      if (frame["loaderId"] === ourLoaderId) committed = true;
      else onSuperseded?.();
    }),
  );

  /** Wait for the current document's DOMContentLoaded (at most 2 s). */
  const settle = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, 2_000);
      const off = channel.onEvent("Page.domContentEventFired", (_p, fromSid) => {
        if (eventSid && fromSid && fromSid !== eventSid) return;
        done();
      });
      function done() {
        clearTimeout(timer);
        off();
        resolve();
      }
    });

  try {
    for (let attempt = 0; ; attempt++) {
      progressed = false;
      ourLoaderId = undefined;
      committed = false;
      const remaining = Math.max(1, deadline - Date.now());
      const reply: Promise<NavigateResult | null> = channel
        .sendCommand("Page.navigate", { url }, sid, remaining)
        .then(parseNavigateResult);
      if (attempt >= maxRetries || remaining <= stallMs) return await reply;
      const startedBefore = () => ourLoaderId !== undefined;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<"stall">((resolve) => {
        const check = () => {
          if (progressed) return; // started: wait for the reply as before
          resolve("stall");
        };
        timer = setTimeout(check, stallMs);
      });
      const superseded = new Promise<"superseded">((resolve) => {
        onSuperseded = () => resolve("superseded");
      });
      const first = await Promise.race([reply.then((r) => ({ r })), stalled, superseded]).finally(
        () => {
          clearTimeout(timer);
          onSuperseded = undefined;
        },
      );
      if (first !== "stall" && first !== "superseded") {
        // Aborted before it ever started: another navigation's commit cancelled it. Try again
        // once that document is in (a 204 or a download starts first, so it is not retried).
        if (first.r?.errorText === "net::ERR_ABORTED" && !startedBefore()) {
          options.log?.(
            `[spana] Page.navigate to ${url} was aborted before it started; navigating again ` +
              `(retry ${attempt + 1} of ${maxRetries})`,
          );
          await settle();
          await channel
            .sendCommand("Page.stopLoading", {}, sid, 2_000)
            .catch(ignoreBestEffortFailure);
          continue;
        }
        return first.r;
      }

      // The abandoned command may still reply or time out later; neither matters now.
      reply.catch(ignoreBestEffortFailure);
      if (first === "superseded") {
        options.log?.(
          `[spana] Page.navigate to ${url} was superseded by the page's own navigation; ` +
            `navigating again (retry ${attempt + 1} of ${maxRetries})`,
        );
        // Our first request is still pending in the browser (its reply would come after 30 s),
        // and a new Page.navigate is aborted at once until the load is stopped (seen on the shell).
        await settle();
        await channel
          .sendCommand("Page.stopLoading", {}, sid, 2_000)
          .catch(ignoreBestEffortFailure);
        continue;
      }
      options.log?.(
        `[spana] Page.navigate to ${url} got no reply and did not start within ${stallMs}ms; ` +
          `stopping the load and navigating again (retry ${attempt + 1} of ${maxRetries})`,
      );
      await channel.sendCommand("Page.stopLoading", {}, sid, 2_000).catch(ignoreBestEffortFailure);
    }
  } finally {
    for (const off of offs) off();
  }
}
