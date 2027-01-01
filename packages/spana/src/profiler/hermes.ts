import { ifDefined } from "../core/compact.js";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";
import type {
  CpuHotspot,
  CpuMetrics,
  Profiler,
  ProfileReport,
  ReactNativeIdleOptions,
} from "./types.js";

const DEFAULT_METRO_URL = "http://127.0.0.1:8081";
const REQUEST_TIMEOUT_MS = 10_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The inspector WebSocket URL of the app's JS runtime, from Metro's `/json/list`. */
export async function discoverHermesTarget(metroUrl = DEFAULT_METRO_URL): Promise<string> {
  const listUrl = `${metroUrl.replace(/\/+$/, "")}/json/list`;
  const res = await fetch(listUrl);
  if (!res.ok) throw new Error(`GET ${listUrl} failed: HTTP ${res.status}`);
  const body: unknown = await res.json();
  const targets = (Array.isArray(body) ? body : [])
    .filter(isRecord)
    .filter((t) => typeof t["webSocketDebuggerUrl"] === "string");
  // Newer Metro marks the main runtime with `reactNative`; older lists it as vm "Hermes".
  const target =
    targets.findLast((t) => isRecord(t["reactNative"])) ??
    targets.findLast((t) => t["vm"] === "Hermes") ??
    targets.at(-1);
  const wsUrl = asOptString(target?.["webSocketDebuggerUrl"]);
  if (!wsUrl) throw new Error(`No Hermes inspector target at ${listUrl} (is the app running?)`);
  return wsUrl;
}

interface CdpConnection {
  send(method: string, params?: object): Promise<unknown>;
  close(): void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

async function connectCdp(wsUrl: string): Promise<CdpConnection> {
  const ws = new WebSocket(wsUrl);
  const pending = new Map<number, PendingCall>();
  let nextId = 1;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* best effort */
      }
      fail(new Error(`Could not connect to ${wsUrl}: timed out after ${REQUEST_TIMEOUT_MS} ms`));
    }, REQUEST_TIMEOUT_MS);
    ws.addEventListener(
      "open",
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener("error", () => fail(new Error(`Could not connect to ${wsUrl}`)), {
      once: true,
    });
    ws.addEventListener("close", () => fail(new Error(`Could not connect to ${wsUrl}`)), {
      once: true,
    });
  });
  ws.addEventListener("message", (event) => {
    let msg: unknown;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    const id = asOptNumber(msg["id"]);
    const call = id === undefined ? undefined : pending.get(id);
    if (!call || id === undefined) return;
    pending.delete(id);
    const error = msg["error"];
    if (isRecord(error)) call.reject(new Error(asOptString(error["message"]) ?? "CDP error"));
    else call.resolve(msg["result"] ?? {});
  });
  ws.addEventListener("close", () => {
    for (const call of pending.values()) call.reject(new Error("Hermes inspector disconnected"));
    pending.clear();
  });
  return {
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS} ms`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      }),
    close: () => ws.close(),
  };
}

async function evaluateHermes(conn: CdpConnection, expression: string): Promise<unknown> {
  const res = await conn.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  if (!isRecord(res)) return undefined;
  if (isRecord(res["exceptionDetails"])) {
    throw new Error(`Hermes evaluate failed: ${JSON.stringify(res["exceptionDetails"])}`);
  }
  return isRecord(res["result"]) ? res["result"]["value"] : undefined;
}

const NON_JS_NODES = new Set(["(root)", "(idle)", "(program)"]);

/** Self time per function from a CDP `Profiler.Profile` (`nodes`, `samples`, `timeDeltas` in µs). */
function summarizeCpuProfile(profile: unknown, top = 10): CpuMetrics {
  if (!isRecord(profile)) return {};
  const nodes = new Map<number, { functionName: string; url?: string }>();
  for (const node of Array.isArray(profile["nodes"]) ? profile["nodes"] : []) {
    if (!isRecord(node) || !isRecord(node["callFrame"])) continue;
    const id = asOptNumber(node["id"]);
    if (id === undefined) continue;
    nodes.set(id, {
      functionName: asOptString(node["callFrame"]["functionName"]) || "(anonymous)",
      ...ifDefined(asOptString(node["callFrame"]["url"]) || undefined, (value) => ({ url: value })),
    });
  }
  const samples: unknown[] = Array.isArray(profile["samples"]) ? profile["samples"] : [];
  const deltas: unknown[] = Array.isArray(profile["timeDeltas"]) ? profile["timeDeltas"] : [];
  const hot = new Map<string, CpuHotspot>();
  let totalUs = 0;
  for (const [i, sample] of samples.entries()) {
    const node = nodes.get(Number(sample));
    // Sample i lasts until the next sample; clamp clock-skew negative deltas to 0.
    const us = Math.max(0, asOptNumber(deltas[i + 1]) ?? 0);
    if (!node || NON_JS_NODES.has(node.functionName)) continue;
    totalUs += us;
    const key = `${node.functionName}\u0000${node.url ?? ""}`;
    const spot = hot.get(key) ?? { ...node, selfTimeMs: 0, hitCount: 0 };
    spot.selfTimeMs += us / 1000;
    spot.hitCount++;
    hot.set(key, spot);
  }
  const topFunctions = [...hot.values()]
    .toSorted((a, b) => b.selfTimeMs - a.selfTimeMs)
    .slice(0, top);
  for (const spot of topFunctions) spot.selfTimeMs = round2(spot.selfTimeMs);
  return { totalCpuMs: round2(totalUs / 1000), topFunctions };
}

export interface HermesProfilerOptions {
  metroUrl?: string;
  /** Skip discovery and connect to this inspector URL. */
  webSocketUrl?: string;
  /** How many hot functions to keep. Default 10. */
  topFunctions?: number;
}

/** CPU (and heap, when Hermes reports it) profiler over the Hermes inspector. */
export function createHermesProfiler(options: HermesProfilerOptions = {}): Profiler {
  if (
    options.topFunctions !== undefined &&
    (!Number.isSafeInteger(options.topFunctions) || options.topFunctions < 0)
  ) {
    throw new RangeError(
      `topFunctions must be a non-negative safe integer, got ${String(options.topFunctions)}`,
    );
  }
  let conn: CdpConnection | undefined;
  let startedAtMs = 0;
  return {
    async start() {
      const c = await connectCdp(
        options.webSocketUrl ?? (await discoverHermesTarget(options.metroUrl)),
      );
      try {
        // Not every Hermes version implements Profiler.enable; start() is what matters.
        await c.send("Profiler.enable").then(ignoreBestEffortFailure, ignoreBestEffortFailure);
        await c.send("Profiler.start");
      } catch (error) {
        c.close();
        throw error;
      }
      conn = c;
      startedAtMs = Date.now();
    },
    async stop(): Promise<ProfileReport> {
      const c = conn;
      if (!c) throw new Error("Hermes profiler was not started");
      conn = undefined;
      try {
        const stopped = await c.send("Profiler.stop");
        const durationMs = Date.now() - startedAtMs;
        const cpu = summarizeCpuProfile(
          isRecord(stopped) ? stopped["profile"] : undefined,
          options.topFunctions,
        );
        const warnings: string[] = [];
        let jsHeapMb: number | undefined;
        try {
          const heap = await c.send("Runtime.getHeapUsage");
          const used = isRecord(heap) ? asOptNumber(heap["usedSize"]) : undefined;
          if (used !== undefined && used >= 0) jsHeapMb = round2(used / 1024 / 1024);
        } catch (error) {
          warnings.push(`Runtime.getHeapUsage failed: ${String(error)}`);
        }
        return {
          source: "hermes",
          platform: "react-native",
          startedAtMs,
          durationMs,
          cpu,
          ...ifDefined(jsHeapMb, (heap) => ({ memory: { jsHeapMb: heap } })),
          ...ifDefined(warnings.length > 0 ? warnings : undefined, (defined) => ({
            warnings: defined,
          })),
        };
      } finally {
        c.close();
      }
    },
  };
}

/**
 * In-app monitor (plain ES5, so it runs on Hermes and in browsers). Installed once; every call
 * returns a JSON snapshot. It owns no timers, so it never counts itself as busy, and it stamps
 * `lastBusyAt` on every change, so a burst between two polls still resets the quiet window.
 * shortcut: work queued before the first call (timers, requests, interaction handles) is not seen;
 * call waitForIdle once early in the flow if that matters.
 */
function idleMonitorScript(timerThresholdMs: number): string {
  return `(function (threshold) {
  var g = globalThis;
  var m = g.__spanaIdleMonitor;
  if (!m) {
    m = { timers: new Map(), frames: new Set(), handles: new Set(), fetches: 0, xhrs: 0,
      lastBusyAt: Date.now(), threshold: threshold, im: null, rawRaf: g.requestAnimationFrame };
    var busy = function () { m.lastBusyAt = Date.now(); };
    var st = g.setTimeout, ct = g.clearTimeout;
    if (typeof st === "function") {
      g.setTimeout = function (fn, ms) {
        var args = Array.prototype.slice.call(arguments, 2);
        var delay = Number(ms) || 0;
        var id = st.call(g, function () {
          m.timers.delete(id); busy();
          if (typeof fn === "function") return fn.apply(this, args);
        }, ms);
        if (delay < m.threshold) { m.timers.set(id, delay); busy(); }
        return id;
      };
      if (typeof ct === "function") g.clearTimeout = function (id) { m.timers.delete(id); return ct.call(g, id); };
    }
    var raf = g.requestAnimationFrame, caf = g.cancelAnimationFrame;
    if (typeof raf === "function") {
      g.requestAnimationFrame = function (cb) {
        var id = raf.call(g, function (t) { m.frames.delete(id); busy(); return cb(t); });
        m.frames.add(id); busy();
        return id;
      };
      if (typeof caf === "function") g.cancelAnimationFrame = function (id) { m.frames.delete(id); return caf.call(g, id); };
    }
    var f = g.fetch;
    if (typeof f === "function") {
      g.fetch = function () {
        m.fetches++; busy();
        var done = function () { m.fetches--; busy(); };
        var p;
        try { p = f.apply(g, arguments); } catch (e) { done(); throw e; }
        Promise.resolve(p).then(done, done);
        return p;
      };
    }
    var X = g.XMLHttpRequest;
    if (X && X.prototype && typeof X.prototype.send === "function") {
      var send = X.prototype.send;
      X.prototype.send = function () {
        var xhr = this, settled = false;
        var done = function () { if (!settled) { settled = true; m.xhrs--; busy(); } };
        m.xhrs++; busy();
        xhr.addEventListener("loadend", done);
        xhr.addEventListener("readystatechange", function () { if (xhr.readyState === 4) done(); });
        try { return send.apply(xhr, arguments); } catch (e) { done(); throw e; }
      };
    }
    var findIM = function () {
      if (g.__spanaInteractionManager) return g.__spanaInteractionManager;
      var mods = g.__r && typeof g.__r.getModules === "function" ? g.__r.getModules() : null;
      var found = null;
      var check = function (mod) {
        var e = !found && mod && mod.isInitialized && mod.publicModule && mod.publicModule.exports;
        if (!e) return;
        var c = e.default && typeof e.default.createInteractionHandle === "function" ? e.default : e;
        if (typeof c.createInteractionHandle === "function" && typeof c.clearInteractionHandle === "function") found = c;
      };
      if (mods && typeof mods.forEach === "function") mods.forEach(check);
      else if (mods) for (var k in mods) check(mods[k]);
      return found;
    };
    m.patchIM = function () {
      if (m.im) return true;
      var im = findIM();
      if (!im) return false;
      var create = im.createInteractionHandle, clear = im.clearInteractionHandle;
      im.createInteractionHandle = function () { var h = create.apply(im, arguments); m.handles.add(h); busy(); return h; };
      im.clearInteractionHandle = function (h) { m.handles.delete(h); busy(); return clear.apply(im, arguments); };
      m.im = im;
      return true;
    };
    g.__spanaIdleMonitor = m;
  }
  m.threshold = threshold;
  var im = m.patchIM();
  return JSON.stringify({ timers: m.timers.size, frames: m.frames.size, fetches: m.fetches,
    xhrs: m.xhrs, interactions: m.handles.size, interactionManager: im, idleForMs: Date.now() - m.lastBusyAt });
})(${timerThresholdMs})`;
}

interface IdleSnapshot {
  timers: number;
  frames: number;
  fetches: number;
  xhrs: number;
  interactions: number;
  interactionManager: boolean;
  idleForMs: number;
}

function parseSnapshot(value: unknown): IdleSnapshot {
  const raw: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(raw)) throw new Error(`Unexpected idle monitor result: ${String(value)}`);
  const n = (key: string) => {
    const count = Object.hasOwn(raw, key) ? asOptNumber(raw[key]) : undefined;
    if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Unexpected idle monitor ${key}: ${String(raw[key])}`);
    }
    return count;
  };
  const idleForMs = Object.hasOwn(raw, "idleForMs") ? asOptNumber(raw["idleForMs"]) : undefined;
  if (idleForMs === undefined || !Number.isFinite(idleForMs)) {
    throw new Error(`Unexpected idle monitor idleForMs: ${String(raw["idleForMs"])}`);
  }
  return {
    timers: n("timers"),
    frames: n("frames"),
    fetches: n("fetches"),
    xhrs: n("xhrs"),
    interactions: n("interactions"),
    interactionManager: raw["interactionManager"] === true,
    idleForMs,
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function describeBusy(s: IdleSnapshot, timerThresholdMs: number): string {
  const parts = [
    s.fetches > 0 ? plural(s.fetches, "in-flight fetch request") : "",
    s.xhrs > 0 ? plural(s.xhrs, "in-flight XMLHttpRequest") : "",
    s.interactions > 0 ? plural(s.interactions, "InteractionManager handle") : "",
    s.timers > 0 ? `${plural(s.timers, "pending timer")} (< ${timerThresholdMs} ms)` : "",
    s.frames > 0 ? plural(s.frames, "requestAnimationFrame callback") : "",
  ].filter(Boolean);
  if (parts.length === 0)
    parts.push(`the JS thread kept waking up (last activity ${s.idleForMs} ms ago)`);
  if (!s.interactionManager)
    parts.push("InteractionManager not reachable, its handles were not counted");
  return parts.join(", ");
}

/**
 * Gray-box sync: wait until the React Native JS thread has no pending InteractionManager handles,
 * short timers, animation frames or network requests, and has stayed so for `stableMs`.
 */
function requireNonNegativeFinite(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
}

export async function waitForReactNativeIdle(options: ReactNativeIdleOptions = {}): Promise<void> {
  requireNonNegativeFinite(options.timeoutMs, "timeoutMs");
  requireNonNegativeFinite(options.stableMs, "stableMs");
  requireNonNegativeFinite(options.timerThresholdMs, "timerThresholdMs");
  const timeoutMs = options.timeoutMs ?? 10_000;
  const stableMs = options.stableMs ?? 50;
  const threshold = options.timerThresholdMs ?? 1500;
  const script = idleMonitorScript(threshold);
  let conn: CdpConnection | undefined;
  const evaluate =
    options.evaluate ??
    (async (expression: string) => {
      conn ??= await connectCdp(await discoverHermesTarget(options.metroUrl));
      return evaluateHermes(conn, expression);
    });
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snap = parseSnapshot(await evaluate(script));
      const idle =
        snap.timers + snap.frames + snap.fetches + snap.xhrs + snap.interactions === 0 &&
        snap.idleForMs >= stableMs;
      if (idle) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `JS thread was not idle after ${timeoutMs} ms: ${describeBusy(snap, threshold)}`,
        );
      }
      await sleep(Math.max(5, Math.min(20, stableMs)));
    }
  } finally {
    conn?.close();
  }
}
