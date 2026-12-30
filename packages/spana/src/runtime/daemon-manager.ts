import { Option, Schema } from "effect";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { ifDefined, ifTruthy } from "../core/compact.js";
import { asOptString, isRecord } from "../core/type-guards.js";

export type WarmDaemonKind =
  | "wda"
  | "uiautomator2"
  | "android-agent"
  | "iproxy"
  | "chromium"
  | "o-negative"
  | "electron"
  | "apksim"
  | "firefox";

export const DEFAULT_WARM_DAEMON_IDLE_TTL_MS = 30 * 60 * 1000;

export interface WarmDaemonRecord {
  kind: WarmDaemonKind;
  deviceId: string;
  host: string;
  port: number;
  pid?: number;
  tunnelPid?: number;
  xctestrunPath?: string;
  /** Optional temporary profile directory created for this daemon (cleaned up on stop). */
  userDataDir?: string;
  /** Optional reusable WDA/UiAutomator2 session ID persisted across runs */
  sessionId?: string;
  bundleId?: string;
  /** Optional auth token for token-authenticated loopback daemons (e.g. O-negative). */
  authToken?: string;
  /** Optional X11 DISPLAY owned/shared by this daemon (e.g. Xvfb `:99`). */
  display?: string;
  /** Optional WebSocket path for BiDi/CDP daemons (e.g. `/session`). */
  wsPath?: string;
  startedAt: string;
  /** Last timestamp this daemon was verified healthy / reused (used for idle TTL reaping). */
  lastUsedAt?: string;
}

interface DaemonRegistryFile {
  version: 1;
  daemons: Record<string, WarmDaemonRecord>;
}

const WarmDaemonKindSchema = Schema.Literals([
  "wda",
  "uiautomator2",
  "android-agent",
  "iproxy",
  "chromium",
  "o-negative",
  "electron",
  "apksim",
  "firefox",
]);

const WarmDaemonRecordSchema = Schema.Struct({
  kind: WarmDaemonKindSchema,
  deviceId: Schema.String,
  host: Schema.String,
  port: Schema.Finite,
  pid: Schema.optionalKey(Schema.Finite),
  tunnelPid: Schema.optionalKey(Schema.Finite),
  xctestrunPath: Schema.optionalKey(Schema.String),
  userDataDir: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  bundleId: Schema.optionalKey(Schema.String),
  authToken: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.String),
  wsPath: Schema.optionalKey(Schema.String),
  startedAt: Schema.String,
  lastUsedAt: Schema.optionalKey(Schema.String),
});

const WarmDaemonRecordJsonSchema = Schema.fromJsonString(WarmDaemonRecordSchema);

const DaemonRegistryJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    daemons: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

// Daemon records tell spana which port to connect to, which pid to kill and which profile to
// delete, so they live in a per-user directory (mode 0700) that other users cannot write; the
// shared tmp dir on Linux is not safe for that.
const userTag = typeof process.getuid === "function" ? String(process.getuid()) : "user";

function defaultDaemonStatePath(): string {
  return join(defaultDaemonStateDir(), "registry.json");
}

/** Per-scope atomic state directory so concurrent OS processes never overwrite each other's daemon records. */
export function defaultDaemonStateDir(): string {
  return join(tmpdir(), `spana-daemons-${userTag}`);
}

/** Create the per-user state dir (0700) and refuse one that another user owns or can write. */
function ensurePrivateStateDir(): boolean {
  const dir = defaultDaemonStateDir();
  let ok = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    const sameOwner = typeof process.getuid !== "function" || st.uid === process.getuid();
    const safeMode = process.platform === "win32" || (st.mode & 0o022) === 0;
    ok = st.isDirectory() && !st.isSymbolicLink() && sameOwner && safeMode;
  } catch {
    ok = false;
  }
  return ok;
}

/** Only a profile dir spana created (mkdtemp "spana-…") is ever deleted from a daemon record. */
function isSpanaProfileDir(dir: string | undefined): dir is string {
  return typeof dir === "string" && dir.length > 0 && basename(dir).startsWith("spana-");
}

/** A Chromium daemon record may only point at this machine. */
function isLoopbackHost(host: string): boolean {
  return new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(host);
}

function daemonKey(kind: WarmDaemonKind, deviceId: string): string {
  return `${kind}:${deviceId}`;
}

function scopeRecordPath(kind: WarmDaemonKind, deviceId: string): string {
  const safe = `${kind}-${deviceId}`.replaceAll(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  const hash = createHash("sha256").update(daemonKey(kind, deviceId)).digest("hex").slice(0, 10);
  return join(defaultDaemonStateDir(), `${safe}-${hash}.json`);
}

function isUsingDefaultStateFile(stateFile?: string): boolean {
  return !stateFile || stateFile === defaultDaemonStatePath();
}

function readUtf8IfPresent(filePath: string): string | null {
  let content: string | null = null;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    // missing or unreadable
  }
  return content;
}

function atomicWriteJson(filePath: string, data: WarmDaemonRecord | DaemonRegistryFile): void {
  if (dirname(filePath) === defaultDaemonStateDir() && !ensurePrivateStateDir()) {
    throw new Error(`Unsafe warm daemon state dir: ${defaultDaemonStateDir()}`);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmpPath, filePath);
}

function loadScopeRecords(): Map<string, WarmDaemonRecord> {
  const dir = defaultDaemonStateDir();
  const out = new Map<string, WarmDaemonRecord>();
  if (!ensurePrivateStateDir()) return out;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return out;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const raw = readUtf8IfPresent(join(dir, file));
    if (raw === null) continue;
    const decoded = Schema.decodeOption(WarmDaemonRecordJsonSchema)(raw);
    if (Option.isSome(decoded)) {
      out.set(daemonKey(decoded.value.kind, decoded.value.deviceId), { ...decoded.value });
    }
  }
  return out;
}

function readScopeRecord(kind: WarmDaemonKind, deviceId: string): WarmDaemonRecord | undefined {
  if (!ensurePrivateStateDir()) return undefined;
  const raw = readUtf8IfPresent(scopeRecordPath(kind, deviceId));
  if (raw === null) return undefined;
  const decoded = Schema.decodeOption(WarmDaemonRecordJsonSchema)(raw);
  return Option.isSome(decoded) ? { ...decoded.value } : undefined;
}

function deleteScopeRecord(kind: WarmDaemonKind, deviceId: string): void {
  try {
    rmSync(scopeRecordPath(kind, deviceId), { force: true });
  } catch {
    // already removed
  }
}

function removeProfileDirQuietly(dir: string | undefined): void {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore temp profile cleanup error
  }
}

function killPidTree(pid: number | undefined): void {
  if (!pid || pid <= 0 || pid === process.pid) return;
  const targets = process.platform !== "win32" ? [-pid, pid] : [pid];
  for (const target of targets) {
    try {
      process.kill(target, "SIGTERM");
    } catch {
      // process or group already exited
    }
  }
  // If the detached daemon ignores SIGTERM, escalate to SIGKILL immediately when still alive
  if (isPidAlive(pid)) {
    for (const target of targets) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

function readRegistryFileEntries(stateFile: string): Map<string, WarmDaemonRecord> {
  const entries = new Map<string, WarmDaemonRecord>();
  const raw = readUtf8IfPresent(stateFile);
  if (raw === null) return entries;
  const decoded = Schema.decodeOption(DaemonRegistryJsonSchema)(raw);
  if (Option.isNone(decoded)) return entries;
  for (const [key, value] of Object.entries(decoded.value.daemons)) {
    const rec = Schema.decodeUnknownOption(WarmDaemonRecordSchema)(value);
    if (Option.isSome(rec)) {
      entries.set(key, { ...rec.value });
    }
  }
  return entries;
}

function loadDaemonRegistry(stateFile = defaultDaemonStatePath()): DaemonRegistryFile {
  const merged: Record<string, WarmDaemonRecord> = {};
  // The default registry is trusted only inside the private per-user dir.
  if (dirname(stateFile) === defaultDaemonStateDir() && !ensurePrivateStateDir()) {
    return { version: 1, daemons: merged };
  }
  for (const [key, rec] of readRegistryFileEntries(stateFile)) {
    merged[key] = rec;
  }
  if (isUsingDefaultStateFile(stateFile)) {
    for (const [key, rec] of loadScopeRecords()) {
      merged[key] = rec;
    }
  }
  return { version: 1, daemons: merged };
}

function saveDaemonRegistry(
  registry: DaemonRegistryFile,
  stateFile = defaultDaemonStatePath(),
): void {
  atomicWriteJson(stateFile, registry);
}

function resolveIdleTtlMs(explicit?: number): number {
  if (explicit !== undefined)
    return Number.isFinite(explicit) && explicit >= 0 ? explicit : DEFAULT_WARM_DAEMON_IDLE_TTL_MS;
  const envRaw = process.env["SPANA_DAEMON_IDLE_TTL_MS"];
  if (envRaw !== undefined) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_WARM_DAEMON_IDLE_TTL_MS;
}

function resolveLaunchLockPath(
  kind: WarmDaemonKind,
  deviceId: string,
  stateFile: string | undefined,
): string {
  if (isUsingDefaultStateFile(stateFile)) {
    return `${scopeRecordPath(kind, deviceId)}.lock`;
  }
  const safeKey = daemonKey(kind, deviceId).replaceAll(/[^a-zA-Z0-9._-]/g, "_");
  return `${stateFile}.${safeKey}.lock`;
}

function tryCreateLockFile(lockPath: string): "acquired" | "exists" | "error" {
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return "acquired";
  } catch (e) {
    const errCode = isRecord(e) ? asOptString(e["code"]) : undefined;
    return errCode === "EEXIST" ? "exists" : "error";
  }
}

function isLockFileStale(lockPath: string, timeoutMs: number): boolean {
  let stale = false;
  try {
    const holder = Number(readFileSync(lockPath, "utf8"));
    // Empty: the holder created the file and has not written its pid yet; stale only by age.
    stale =
      (holder > 0 && !isPidAlive(holder)) || Date.now() - statSync(lockPath).mtimeMs > timeoutMs;
  } catch {
    // released meanwhile: try again
  }
  return stale;
}

async function acquireLaunchLock(
  lockPath: string,
  timeoutMs: number,
  deadline: number,
): Promise<boolean> {
  const attempt = tryCreateLockFile(lockPath);
  if (attempt === "acquired") return true;
  if (attempt === "error") return false;
  if (isLockFileStale(lockPath, timeoutMs)) {
    rmSync(lockPath, { force: true });
    return acquireLaunchLock(lockPath, timeoutMs, deadline);
  }
  if (Date.now() >= deadline) return false;
  await new Promise((r) => setTimeout(r, 50));
  return acquireLaunchLock(lockPath, timeoutMs, deadline);
}

/**
 * Runs `fn` (look for a healthy warm daemon, else launch and register one) while holding a
 * per-scope lock file, so processes that start together share one warm browser. Without it each
 * launched its own, and registering the next one killed the browser the previous process was
 * still connecting to. A lock whose holder died, or that is older than `timeoutMs`, is taken over;
 * after `timeoutMs` of waiting `fn` runs anyway.
 */
export async function withWarmDaemonLaunchLock<T>(
  kind: WarmDaemonKind,
  deviceId: string,
  timeoutMs: number,
  fn: () => Promise<T>,
  stateFile?: string,
): Promise<T> {
  if (isUsingDefaultStateFile(stateFile) && !ensurePrivateStateDir()) return fn();
  const lockPath = resolveLaunchLockPath(kind, deviceId, stateFile);
  const acquired = await acquireLaunchLock(lockPath, timeoutMs, Date.now() + timeoutMs);
  if (!acquired) return fn();
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function assertNoPortClash(
  daemons: Record<string, WarmDaemonRecord>,
  key: string,
  record: WarmDaemonRecord,
): void {
  for (const [otherKey, other] of Object.entries(daemons)) {
    if (
      otherKey !== key &&
      other.host === record.host &&
      other.port === record.port &&
      isPidAlive(other.pid)
    ) {
      throw new Error(
        `Warm daemon port clash on ${record.host}:${record.port}: scope "${otherKey}" (pid ${other.pid}) already owns this port.`,
      );
    }
  }
}

function cleanupReplacedDaemon(prev: WarmDaemonRecord, next: WarmDaemonRecord): void {
  if (prev.pid && prev.pid !== next.pid && isPidAlive(prev.pid)) {
    killPidTree(prev.pid);
  }
  if (prev.tunnelPid && prev.tunnelPid !== next.tunnelPid && isPidAlive(prev.tunnelPid)) {
    killPidTree(prev.tunnelPid);
  }
  if (isSpanaProfileDir(prev.userDataDir) && prev.userDataDir !== next.userDataDir) {
    removeProfileDirQuietly(prev.userDataDir);
  }
}

export function registerWarmDaemon(
  record: WarmDaemonRecord,
  stateFile = defaultDaemonStatePath(),
): void {
  const key = daemonKey(record.kind, record.deviceId);
  const existing = loadDaemonRegistry(stateFile);
  assertNoPortClash(existing.daemons, key, record);

  const prev = existing.daemons[key];
  if (prev) cleanupReplacedDaemon(prev, record);

  const stamped: WarmDaemonRecord = {
    ...record,
    lastUsedAt: record.lastUsedAt ?? record.startedAt,
  };

  if (isUsingDefaultStateFile(stateFile)) {
    atomicWriteJson(scopeRecordPath(record.kind, record.deviceId), stamped);
    return;
  }

  existing.daemons[key] = stamped;
  saveDaemonRegistry(existing, stateFile);
}

/** Persist a warm WDA/UiAutomator2 session ID on an existing daemon record for cross-run reuse. */
export function updateWarmDaemonSession(
  kind: WarmDaemonKind,
  deviceId: string,
  sessionId: string,
  bundleId?: string,
  stateFile = defaultDaemonStatePath(),
): void {
  if (isUsingDefaultStateFile(stateFile)) {
    const scopeRec = readScopeRecord(kind, deviceId);
    if (scopeRec) {
      atomicWriteJson(scopeRecordPath(kind, deviceId), {
        ...scopeRec,
        sessionId,
        ...ifTruthy(bundleId, (v) => ({ bundleId: v })),
      });
      return;
    }
  }
  const registry = loadDaemonRegistry(stateFile);
  const key = daemonKey(kind, deviceId);
  const existing = registry.daemons[key];
  if (!existing) return;
  registry.daemons[key] = {
    ...existing,
    sessionId,
    ...ifTruthy(bundleId, (v) => ({ bundleId: v })),
  };
  saveDaemonRegistry(registry, stateFile);
}

export function unregisterWarmDaemon(
  kind: WarmDaemonKind,
  deviceId: string,
  stateFile = defaultDaemonStatePath(),
): void {
  if (isUsingDefaultStateFile(stateFile)) {
    deleteScopeRecord(kind, deviceId);
  }
  const raw = readUtf8IfPresent(stateFile);
  if (raw === null) return;
  const registry = loadDaemonRegistry(stateFile);
  const key = daemonKey(kind, deviceId);
  if (key in registry.daemons) {
    delete registry.daemons[key];
    saveDaemonRegistry(registry, stateFile);
  }
}

export function listWarmDaemons(stateFile = defaultDaemonStatePath()): WarmDaemonRecord[] {
  return Object.values(loadDaemonRegistry(stateFile).daemons);
}

export function isPidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = isRecord(err) ? err["code"] : undefined;
    return code === "EPERM";
  }
}

function findDaemonRecord(
  kind: WarmDaemonKind,
  deviceId: string,
  stateFile: string,
): WarmDaemonRecord | undefined {
  const key = daemonKey(kind, deviceId);
  if (isUsingDefaultStateFile(stateFile)) {
    return readScopeRecord(kind, deviceId) ?? loadDaemonRegistry(stateFile).daemons[key];
  }
  return loadDaemonRegistry(stateFile).daemons[key];
}

const FUTURE_TIMESTAMP_TOLERANCE_MS = 5_000;

function isDaemonIdleExpired(record: WarmDaemonRecord, idleTtlMs: number, nowMs: number): boolean {
  if (idleTtlMs <= 0) return false;
  const lastTs = Date.parse(record.lastUsedAt ?? record.startedAt);
  if (!Number.isFinite(lastTs) || lastTs - nowMs > FUTURE_TIMESTAMP_TOLERANCE_MS) return true;
  return nowMs - lastTs > idleTtlMs;
}

async function probeDaemonEndpoint(
  record: WarmDaemonRecord,
  statusPath: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  customProbe: ((record: WarmDaemonRecord) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (customProbe) {
    return customProbe(record).catch(() => false);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetchFn(`http://${record.host}:${record.port}${statusPath}`, {
    signal: controller.signal,
  })
    .then(
      (res) => res.ok,
      () => false,
    )
    .finally(() => clearTimeout(timer));
}

function persistTouchedDaemon(
  kind: WarmDaemonKind,
  deviceId: string,
  touched: WarmDaemonRecord,
  stateFile: string,
): void {
  try {
    if (isUsingDefaultStateFile(stateFile)) {
      atomicWriteJson(scopeRecordPath(kind, deviceId), touched);
      return;
    }
    const registry = loadDaemonRegistry(stateFile);
    registry.daemons[daemonKey(kind, deviceId)] = touched;
    saveDaemonRegistry(registry, stateFile);
  } catch {
    // ignore touch errors
  }
}

/**
 * Probe whether a recorded warm WDA / UiAutomator2 / Chromium daemon is still healthy.
 * Removes stale or idle-expired records automatically.
 */
interface HealthyDaemonProbeOptions {
  stateFile?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** HTTP health endpoint path (default: "/status", use "/json/version" for chromium). */
  statusPath?: string;
  /** Optional custom health probe (e.g. TCP NDJSON ping for `android-agent`). */
  probeHealth?: (record: WarmDaemonRecord) => Promise<boolean>;
  /** Idle TTL in ms (default: 30 minutes or `SPANA_DAEMON_IDLE_TTL_MS`). Pass 0 to disable. */
  idleTtlMs?: number;
  /** Current wall-clock time in ms (for deterministic testing). */
  nowMs?: number;
}

function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function resolveHealthyProbeConfig(kind: WarmDaemonKind, options: HealthyDaemonProbeOptions) {
  const requestedTimeout = options.timeoutMs ?? 1500;
  const timeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : 1500;
  const requestedNow = options.nowMs ?? Date.now();
  const nowMs = Number.isFinite(requestedNow) ? requestedNow : Date.now();
  const usesTcpProbe = kind === "o-negative" || kind === "apksim" || kind === "firefox";
  return {
    stateFile: options.stateFile ?? defaultDaemonStatePath(),
    statusPath:
      options.statusPath ??
      (kind === "chromium" || kind === "electron" ? "/json/version" : "/status"),
    fetchFn: options.fetchFn ?? fetch,
    timeoutMs,
    idleTtlMs: resolveIdleTtlMs(options.idleTtlMs),
    nowMs,
    probeHealth:
      options.probeHealth ??
      (usesTcpProbe ? (record) => probeTcpPort(record.host, record.port, timeoutMs) : undefined),
  };
}

export async function getHealthyWarmDaemon(
  kind: WarmDaemonKind,
  deviceId: string,
  options: HealthyDaemonProbeOptions = {},
): Promise<WarmDaemonRecord | null> {
  const cfg = resolveHealthyProbeConfig(kind, options);
  const record = findDaemonRecord(kind, deviceId, cfg.stateFile);
  if (!record || (kind === "chromium" && !isLoopbackHost(record.host))) return null;

  if (isDaemonIdleExpired(record, cfg.idleTtlMs, cfg.nowMs)) {
    stopWarmDaemon(kind, deviceId, cfg.stateFile);
    return null;
  }

  const healthy = await probeDaemonEndpoint(
    record,
    cfg.statusPath,
    cfg.fetchFn,
    cfg.timeoutMs,
    cfg.probeHealth,
  );
  if (healthy) {
    const touched: WarmDaemonRecord = { ...record, lastUsedAt: new Date(cfg.nowMs).toISOString() };
    persistTouchedDaemon(kind, deviceId, touched, cfg.stateFile);
    return touched;
  }

  stopWarmDaemon(kind, deviceId, cfg.stateFile);
  return null;
}

/** Record a use of a warm daemon, so its idle TTL counts from now (default state dir only). */
export function touchWarmDaemon(kind: WarmDaemonKind, deviceId: string): void {
  const record = readScopeRecord(kind, deviceId);
  if (!record) return;
  try {
    atomicWriteJson(scopeRecordPath(kind, deviceId), {
      ...record,
      lastUsedAt: new Date().toISOString(),
    });
  } catch {
    // ignore touch errors
  }
}

// Runs detached in its own process (node or bun, plain CommonJS): stops the daemon once its
// record shows no use for the idle TTL, and exits when the daemon is gone or was replaced.
const REAPER_SCRIPT = `
const fs = require("fs");
const file = process.env.SPANA_REAP_FILE, pid = Number(process.env.SPANA_REAP_PID);
const ttl = Number(process.env.SPANA_REAP_TTL), dir = process.env.SPANA_REAP_DIR;
const kill = (sig) => { for (const t of [-pid, pid]) { try { process.kill(t, sig); } catch {} } };
const tick = () => {
  let r;
  try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(0); }
  if (r.pid !== pid) process.exit(0);
  try { process.kill(pid, 0); } catch { process.exit(0); }
  const idle = Date.now() - Date.parse(r.lastUsedAt || r.startedAt);
  if (idle < ttl) return setTimeout(tick, Math.min(60000, Math.max(1000, ttl - idle)));
  kill("SIGTERM");
  setTimeout(() => {
    kill("SIGKILL");
    try { fs.unlinkSync(file); } catch {}
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
    process.exit(0);
  }, 2000);
};
tick();
`;

/**
 * Start a detached process that stops this warm daemon after the idle TTL, also when spana
 * never runs again (the TTL is otherwise only checked by the next run). Default state dir only.
 */
export function spawnWarmDaemonReaper(
  kind: WarmDaemonKind,
  deviceId: string,
  idleTtlMs?: number,
): void {
  const record = readScopeRecord(kind, deviceId);
  const ttl = resolveIdleTtlMs(idleTtlMs);
  if (!record?.pid || ttl <= 0) return;
  try {
    spawn(process.execPath, ["-e", REAPER_SCRIPT], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        SPANA_REAP_FILE: scopeRecordPath(kind, deviceId),
        SPANA_REAP_PID: String(record.pid),
        SPANA_REAP_TTL: String(ttl),
        SPANA_REAP_DIR: isSpanaProfileDir(record.userDataDir) ? record.userDataDir : "",
      },
    }).unref();
  } catch {
    // no reaper: the next run still applies the TTL
  }
}

/**
 * Stop any warm daemons whose `lastUsedAt` (or `startedAt`) exceeds `idleTtlMs`.
 */
export function reapIdleWarmDaemons(
  options: { stateFile?: string; idleTtlMs?: number; nowMs?: number } = {},
): number {
  const stateFile = options.stateFile ?? defaultDaemonStatePath();
  const idleTtlMs = resolveIdleTtlMs(options.idleTtlMs);
  if (idleTtlMs <= 0) return 0;
  const nowMs = options.nowMs ?? Date.now();
  let reaped = 0;
  for (const record of listWarmDaemons(stateFile)) {
    if (
      isDaemonIdleExpired(record, idleTtlMs, nowMs) &&
      stopWarmDaemon(record.kind, record.deviceId, stateFile)
    ) {
      reaped++;
    }
  }
  return reaped;
}

const SPANA_BROWSER_PROFILE_MARKERS = [
  "spana-cdp-profile-",
  "spana-cdp-",
  "spana-pw-profile-",
  "spana-browser-profile-",
];

interface ParsedPsProcess {
  pid: number;
  cmd: string;
  userDataDir: string | undefined;
}

function parsePsProcessLine(rawLine: string, exclude: ReadonlySet<number>): ParsedPsProcess | null {
  const line = rawLine.trim();
  if (!line) return null;
  const match = /^(\d+)\s+(.*)$/.exec(line);
  if (!match?.[1]) return null;
  const pid = Number.parseInt(match[1], 10);
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid || exclude.has(pid)) return null;
  const cmd = match[2] ?? "";
  const userDataDir = /--user-data-dir=([^\s]+)/.exec(cmd)?.[1];
  return { pid, cmd, userDataDir };
}

function matchesSweepCriteria(
  proc: ParsedPsProcess,
  allowedDirs: ReadonlySet<string>,
  scopeMarker: string | undefined,
  sweepAllHost: boolean,
): boolean {
  if (sweepAllHost) {
    return SPANA_BROWSER_PROFILE_MARKERS.some((marker) => proc.cmd.includes(marker));
  }
  if (!proc.userDataDir) return false;
  return (
    allowedDirs.has(proc.userDataDir) ||
    (scopeMarker !== undefined && proc.userDataDir.includes(scopeMarker))
  );
}

/**
 * Sweep orphaned Chromium processes launched by Spana whose `--user-data-dir` matches
 * the explicitly supplied `profileDirs` (or `scopeMarker`).
 *
 * By default, this NEVER kills unrelated Spana browsers belonging to other worktrees,
 * runs, or CI jobs on the same host unless `sweepAllHost: true` is explicitly passed.
 */
function listPosixProcessLines(): string[] {
  const ps = spawnSync("ps", ["-ax", "-o", "pid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (ps.error || ps.status !== 0 || !ps.stdout) return [];
  return ps.stdout.split("\n");
}

function hasSpanaProfileMarker(userDataDir: string | undefined): userDataDir is string {
  return (
    userDataDir !== undefined &&
    SPANA_BROWSER_PROFILE_MARKERS.some((marker) => userDataDir.includes(marker))
  );
}

interface SweepOptions {
  excludePids?: Set<number>;
  /** Only kill processes whose `--user-data-dir` matches one of these profile directories. */
  profileDirs?: Iterable<string>;
  /** Only kill processes whose `--user-data-dir` contains this scope marker. */
  scopeMarker?: string;
  /** Opt-in host-wide sweep of all Spana profile markers (default: false). */
  sweepAllHost?: boolean;
}

function resolveSweepConfig(options: SweepOptions) {
  if (process.platform === "win32") return null;
  const allowedDirs = new Set(options.profileDirs ?? []);
  const sweepAllHost = options.sweepAllHost === true;
  if (!sweepAllHost && allowedDirs.size === 0 && !options.scopeMarker) return null;
  return {
    allowedDirs,
    scopeMarker: options.scopeMarker,
    sweepAllHost,
    exclude: options.excludePids ?? new Set<number>(),
  };
}

export function sweepOrphanedSpanaBrowsers(options: SweepOptions = {}): number {
  const cfg = resolveSweepConfig(options);
  if (!cfg) return 0;

  const profileDirsToClean = new Set<string>();
  let killed = 0;

  for (const rawLine of listPosixProcessLines()) {
    const proc = parsePsProcessLine(rawLine, cfg.exclude);
    if (!proc || !matchesSweepCriteria(proc, cfg.allowedDirs, cfg.scopeMarker, cfg.sweepAllHost)) {
      continue;
    }
    if (hasSpanaProfileMarker(proc.userDataDir)) profileDirsToClean.add(proc.userDataDir);
    killPidTree(proc.pid);
    killed++;
  }

  for (const dir of profileDirsToClean) removeProfileDirQuietly(dir);
  return killed;
}

/**
 * Stop the specific process PIDs (and process groups) started by Spana for this daemon record.
 */
export function stopWarmDaemon(
  kind: WarmDaemonKind,
  deviceId: string,
  stateFile = defaultDaemonStatePath(),
): boolean {
  const record = findDaemonRecord(kind, deviceId, stateFile);
  if (!record) return false;

  killPidTree(record.pid);
  killPidTree(record.tunnelPid);

  if (isSpanaProfileDir(record.userDataDir)) {
    // Also clean up any child/orphan helper processes still referencing this exact profile dir
    sweepOrphanedSpanaBrowsers({ profileDirs: [record.userDataDir] });
    removeProfileDirQuietly(record.userDataDir);
  }

  unregisterWarmDaemon(kind, deviceId, stateFile);
  return true;
}

export function stopAllWarmDaemons(
  stateFile = defaultDaemonStatePath(),
  options: { scopeMarker?: string; sweepAllHost?: boolean } = {},
): number {
  const records = listWarmDaemons(stateFile);
  const profileDirs = new Set<string>();
  let stopped = 0;
  for (const record of records) {
    if (record.userDataDir) profileDirs.add(record.userDataDir);
    if (stopWarmDaemon(record.kind, record.deviceId, stateFile)) {
      stopped++;
    }
  }
  if (profileDirs.size > 0 || options.scopeMarker || options.sweepAllHost) {
    stopped += sweepOrphanedSpanaBrowsers({
      profileDirs,
      ...ifDefined(options.scopeMarker, (defined) => ({ scopeMarker: defined })),
      ...ifDefined(options.sweepAllHost, (defined) => ({ sweepAllHost: defined })),
    });
  }
  return stopped;
}
