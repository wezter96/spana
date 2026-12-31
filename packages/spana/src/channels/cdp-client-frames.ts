import type { Selector } from "../schemas/selector.js";
import { ifDefined } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import {
  buildEvaluateExpression,
  serializeEvaluateArg,
  type DomElementMatch,
} from "./dom-channel.js";
import type {
  CdpChildSessionInfo,
  CdpFrameTransform,
  CdpFrameTreeNode,
  CdpTargetDescriptor,
  EvalCallback,
} from "./cdp-client-types.js";

export interface CdpEvalResponse<T> {
  result: { type?: string; value: T; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
  wasThrown?: boolean;
}

export interface FlatCdpFrame {
  id: string;
  parentId?: string;
  url: string;
  name: string;
}

export interface InspectedIframeMeta {
  frameId?: string;
  src: string;
  name: string;
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  sameOriginAccessible: boolean;
  isSrcdoc?: boolean;
}

export interface ResolvedInProcessFrame {
  frameId: string;
  url: string;
  offset: CdpFrameTransform;
}

const CONTEXT_DESTROYED_RE =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

export function isContextDestroyedMessage(msg: string): boolean {
  return CONTEXT_DESTROYED_RE.test(msg);
}

export function matchesCdpSession(sid: string | undefined, targetSid: string | null): boolean {
  return (sid ?? null) === (targetSid ?? null) || (!targetSid && !sid);
}

export function extractEvalResponseValue<T>(response: CdpEvalResponse<T>): T {
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ??
      response.exceptionDetails.text ??
      "Evaluation threw an exception";
    throw new Error(`CDP evaluate failed: ${detail}`);
  }
  if (response.wasThrown) {
    throw new Error(
      `CDP evaluate failed: ${response.result.description ?? "Evaluation threw an exception"}`,
    );
  }
  return response.result.value;
}

export function flattenCdpFrameTree(
  nodes: readonly CdpFrameTreeNode[] | undefined,
  parentId?: string,
  out: FlatCdpFrame[] = [],
): FlatCdpFrame[] {
  if (!nodes || !Array.isArray(nodes)) return out;
  const seenNodes = new Set<CdpFrameTreeNode>();
  const stack: Array<{
    nodes: readonly CdpFrameTreeNode[];
    parentId: string | undefined;
    index: number;
  }> = [{ nodes, parentId, index: 0 }];

  while (stack.length > 0) {
    const current = stack[stack.length - 1];
    if (!current) break;
    if (current.index >= current.nodes.length) {
      stack.pop();
      continue;
    }

    const n = current.nodes[current.index];
    current.index += 1;
    if (!n || seenNodes.has(n)) continue;
    seenNodes.add(n);
    const frame = n.frame;
    const frameId = frame?.id;
    if (frame && frameId) {
      out.push({
        id: frameId,
        ...ifDefined(frame.parentId ?? current.parentId, (value) => ({ parentId: value })),
        url: frame.url ?? "",
        name: frame.name ?? "",
      });
    }
    if (Array.isArray(n.childFrames)) {
      stack.push({ nodes: n.childFrames, parentId: frameId, index: 0 });
    }
  }
  return out;
}

function urlsShareOriginAndPath(src: string, targetUrl: string): boolean {
  try {
    const a = new URL(src);
    const b = new URL(targetUrl);
    return a.origin === b.origin && b.pathname === a.pathname;
  } catch {
    return targetUrl === src || targetUrl.startsWith(src);
  }
}

function urlsShareOrigin(src: string, targetUrl: string): boolean {
  const a = URL.parse(src);
  const b = URL.parse(targetUrl);
  return a !== null && b !== null && a.origin === b.origin;
}

function childUrlMatchesSrc(childUrl: string, src: string): boolean {
  try {
    const a = new URL(src);
    const b = new URL(childUrl);
    return a.origin === b.origin && b.pathname === a.pathname;
  } catch {
    return childUrl.includes(src) || src.includes(childUrl);
  }
}

export function matchInfoToFrame(
  info: { frameId?: string; src: string; name: string; isSrcdoc?: boolean },
  pool: readonly FlatCdpFrame[],
): FlatCdpFrame | undefined {
  if (info.frameId) {
    const exact = pool.find((f) => f.id === info.frameId);
    if (exact) return exact;
  }
  if (info.isSrcdoc) {
    const srcdocFrame = pool.find(
      (f) => f.url === "about:srcdoc" && (!info.name || f.name === info.name),
    );
    if (srcdocFrame) return srcdocFrame;
  }
  const byNameOrUrl = pool.find(
    (f) =>
      Boolean(info.name && f.name && f.name === info.name) ||
      Boolean(info.src && f.url && urlsShareOriginAndPath(info.src, f.url)),
  );
  if (byNameOrUrl) return byNameOrUrl;
  const byOrigin = pool.filter((f) =>
    Boolean(info.src && f.url && urlsShareOrigin(info.src, f.url)),
  );
  return byOrigin.length === 1 ? byOrigin[0] : undefined;
}

export function composeFrameTransform(
  parentOffset: CdpFrameTransform,
  child?: { x: number; y: number; scaleX: number; scaleY: number },
): CdpFrameTransform {
  const pSx = parentOffset.scaleX ?? 1;
  const pSy = parentOffset.scaleY ?? 1;
  return {
    x: parentOffset.x + (child?.x ?? 0) * pSx,
    y: parentOffset.y + (child?.y ?? 0) * pSy,
    scaleX: pSx * (child?.scaleX ?? 1),
    scaleY: pSy * (child?.scaleY ?? 1),
  };
}

export function pushUniqueResolvedFrame(
  out: ResolvedInProcessFrame[],
  match: FlatCdpFrame | undefined,
  offset: CdpFrameTransform,
): void {
  if (match && !out.some((x) => x.frameId === match.id)) {
    out.push({ frameId: match.id, url: match.url, offset });
  }
}

function pushIfNonEmptyString(out: string[], value: string | RegExp | undefined): void {
  if (typeof value === "string" && value.length > 0) out.push(value);
}

export function extractFrameSelectorHints(frameSel: Selector | null | undefined): string[] {
  if (typeof frameSel === "string") return [frameSel];
  if (typeof frameSel !== "object" || frameSel === null) return [];
  const hints: string[] = [];
  if ("css" in frameSel) pushIfNonEmptyString(hints, frameSel.css);
  if ("testID" in frameSel) pushIfNonEmptyString(hints, frameSel.testID);
  if ("accessibilityLabel" in frameSel) pushIfNonEmptyString(hints, frameSel.accessibilityLabel);
  if ("text" in frameSel) pushIfNonEmptyString(hints, frameSel.text);
  return hints;
}

export function filterChildSessionsBySpecs(
  all: CdpChildSessionInfo[],
  exactFrameIds: Set<string>,
  iframeSrcs: string[],
  hints: string[],
): CdpChildSessionInfo[] | null {
  if (exactFrameIds.size > 0) {
    const byExactId = all.filter((c) => Boolean(c.targetId && exactFrameIds.has(c.targetId)));
    if (byExactId.length > 0) return byExactId;
  }
  if (iframeSrcs.length > 0) {
    const bySrc = all.filter((c) => {
      const url = c.url;
      return Boolean(url && iframeSrcs.some((src) => childUrlMatchesSrc(url, src)));
    });
    if (bySrc.length > 0) return bySrc;
  }
  if (hints.length > 0) {
    const byHint = all.filter((c) => {
      const url = c.url;
      return Boolean(url && hints.some((h) => url.includes(h)));
    });
    if (byHint.length > 0) return byHint;
  }
  return null;
}

export function buildFrameScriptExpression(
  script: string | EvalCallback<unknown>,
  args: unknown[],
): string {
  if (typeof script !== "function") return buildEvaluateExpression(script, args);
  const serializedArgs = args.map((a) => serializeEvaluateArg(a)).join(", ");
  return `(${script.toString()})(document, window${serializedArgs ? `, ${serializedArgs}` : ""})`;
}

export function raceFirstNonEmptyMatches(
  racers: Array<Promise<DomElementMatch[]>>,
  raceState: { done: boolean },
): Promise<DomElementMatch[]> {
  return new Promise<DomElementMatch[]>((resolve) => {
    let remaining = racers.length;
    let resolved = false;
    if (remaining === 0) {
      raceState.done = true;
      resolve([]);
      return;
    }
    const consumeRacer = async (p: Promise<DomElementMatch[]>): Promise<void> => {
      const matches = await p.catch(() => []);
      if (resolved) return;
      if (Array.isArray(matches) && matches.length > 0) {
        resolved = true;
        raceState.done = true;
        resolve(matches);
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        resolved = true;
        raceState.done = true;
        resolve([]);
      }
    };
    for (const p of racers) {
      void consumeRacer(p);
    }
  });
}

export function selectCdpTarget(
  targets: CdpTargetDescriptor[],
  filter?: string | RegExp,
): CdpTargetDescriptor | undefined {
  const attachable = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
  if (attachable.length === 0) return undefined;

  if (filter) {
    const regexFilter =
      typeof filter === "string" ? undefined : new RegExp(filter.source, filter.flags);
    const matched = attachable.find((t) => {
      const hay = `${t.title ?? ""} ${t.url ?? ""}`;
      return typeof filter === "string" ? hay.includes(filter) : regexFilter?.test(hay) === true;
    });
    if (matched) return matched;
  }

  // Prefer visible page / webview targets over service workers or devtools
  const pages = attachable.filter(
    (t) =>
      (t.type === "page" || t.type === "webview" || !t.type) &&
      !(t.url ?? "").startsWith("devtools://"),
  );
  // An Android app can keep hidden WebViews alive; drive the one on screen.
  return pages.find(reportsVisible) ?? pages[0] ?? attachable[0];
}

function reportsVisible(target: CdpTargetDescriptor): boolean {
  if (!target.description?.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(target.description);
    return isRecord(parsed) && parsed["visible"] === true;
  } catch {
    return false;
  }
}
