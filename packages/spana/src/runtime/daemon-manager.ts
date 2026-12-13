import { ifDefined, ifTruthy } from "../core/compact.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { asOptNumber, asOptString, isRecord } from "../core/type-guards.js";

export type WarmDaemonKind = "wda" | "uiautomator2" | "android-agent" | "iproxy" | "chromium";

function isWarmDaemonKind(value: unknown): value is WarmDaemonKind {
  return (
    value === "wda" ||
    value === "uiautomator2" ||
    value === "android-agent" ||
    value === "iproxy" ||
    value === "chromium"
  );
}

function parseWarmDaemonRecord(value: unknown): WarmDaemonRecord | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value["kind"];
  const deviceId = asOptString(value["deviceId"]);
  const host = asOptString(value["host"]);
  const port = asOptNumber(value["port"]);
  const startedAt = asOptString(value["startedAt"]);
  if (
    !isWarmDaemonKind(kind) ||
    deviceId === undefined ||
    host === undefined ||
    port === undefined ||
    startedAt === undefined
  ) {
    return undefined;
  }
  const pid = asOptNumber(value["pid"]);
  const tunnelPid = asOptNumber(value["tunnelPid"]);
  const xctestrunPath = asOptString(value["xctestrunPath"]);
  const userDataDir = asOptString(value["userDataDir"]);
  const sessionId = asOptString(value["sessionId"]);
  const bundleId = asOptString(value["bundleId"]);
  const lastUsedAt = asOptString(value["lastUsedAt"]);
  return {
    kind,
    deviceId,
    host,
    port,
    ...ifDefined(pid, (v) => ({ pid: v })),
    ...ifDefined(tunnelPid, (v) => ({ tunnelPid: v })),
    ...ifDefined(xctestrunPath, (v) => ({ xctestrunPath: v })),
    ...ifDefined(userDataDir, (v) => ({ userDataDir: v })),
    ...ifDefined(sessionId, (v) => ({ sessionId: v })),
    ...ifDefined(bundleId, (v) => ({ bundleId: v })),
    startedAt,
    ...ifDefined(lastUsedAt, (v) => ({ lastUsedAt: v })),
  };
}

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
  startedAt: string;
  /** Last timestamp this daemon was verified healthy / reused (used for idle TTL reaping). */
  lastUsedAt?: string;
}

interface DaemonRegistryFile {
  version: 1;
  daemons: Record<string, WarmDaemonRecord>;
}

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
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return process.platform === "win32" || (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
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

function atomicWriteJson(filePath: string, data: unknown): void {
  if (dirname(filePath) === defaultDaemonStateDir() && !ensurePrivateStateDir()) {
    throw new Error(`Unsafe warm daemon state dir: ${defaultDaemonStateDir()}`);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmpPath, filePath);
}

function loadScopeRecords(): Record<string, WarmDaemonRecord> {
  const dir = defaultDaemonStateDir();
  const out: Record<string, WarmDaemonRecord> = {};
  if (!existsSync(dir) || !ensurePrivateStateDir()) return out;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const parsed = parseWarmDaemonRecord(JSON.parse(readFileSync(join(dir, file), "utf-8")));
        if (parsed) {
          out[daemonKey(parsed.kind, parsed.deviceId)] = parsed;
        }
      } catch {
        // skip corrupted scope file
      }
    }
  } catch {
    // ignore unreadable dir
  }
  return out;
}

function readScopeRecord(kind: WarmDaemonKind, deviceId: string): WarmDaemonRecord | undefined {
  const filePath = scopeRecordPath(kind, deviceId);
  if (!existsSync(filePath) || !ensurePrivateStateDir()) return undefined;
  try {
    return parseWarmDaemonRecord(JSON.parse(readFileSync(filePath, "utf-8")));
  } catch {
    return undefined;
  }
}

function deleteScopeRecord(kind: WarmDaemonKind, deviceId: string): void {
  const filePath = scopeRecordPath(kind, deviceId);
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // already removed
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

function loadDaemonRegistry(stateFile = defaultDaemonStatePath()): DaemonRegistryFile {
  const merged: Record<string, WarmDaemonRecord> = {};
  // The default registry is trusted only inside the private per-user dir.
  if (dirname(stateFile) === defaultDaemonStateDir() && !ensurePrivateStateDir()) {
    return { version: 1, daemons: merged };
  }
  if (existsSync(stateFile)) {
    try {
      const raw = readFileSync(stateFile, "utf-8");
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && parsed["version"] === 1 && isRecord(parsed["daemons"])) {
        for (const [key, entry] of Object.entries(parsed["daemons"])) {
          const rec = parseWarmDaemonRecord(entry);
          if (rec) merged[key] = rec;
        }
      }
    } catch {
      // corrupted state file — reset cleanly
    }
  }
  if (isUsingDefaultStateFile(stateFile)) {
    Object.assign(merged, loadScopeRecords());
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
  if (explicit !== undefined) return explicit;
  const envRaw = process.env["SPANA_DAEMON_IDLE_TTL_MS"];
  if (envRaw !== undefined) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_WARM_DAEMON_IDLE_TTL_MS;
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
  const lockPath = `${isUsingDefaultStateFile(stateFile) ? scopeRecordPath(kind, deviceId) : `${stateFile}.${daemonKey(kind, deviceId).replaceAll(/[^a-zA-Z0-9._-]/g, "_")}`}.lock`;
  const deadline = Date.now() + timeoutMs;
  let held = false;
  while (!held) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      held = true;
    } catch (e) {
      const errCode = isRecord(e) ? asOptString(e["code"]) : undefined;
      if (errCode !== "EEXIST") return fn();
      let stale = false;
      try {
        const holder = Number(readFileSync(lockPath, "utf8"));
        // Empty: the holder created the file and has not written its pid yet; stale only by age.
        stale =
          (holder > 0 && !isPidAlive(holder)) ||
          Date.now() - statSync(lockPath).mtimeMs > timeoutMs;
      } catch {
        // released meanwhile: try again
      }
      if (stale) rmSync(lockPath, { force: true });
      else if (Date.now() >= deadline) return fn();
      else await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

export function registerWarmDaemon(
  record: WarmDaemonRecord,
  stateFile = defaultDaemonStatePath(),
): void {
  const key = daemonKey(record.kind, record.deviceId);
  const existing = loadDaemonRegistry(stateFile);
  // Fail loudly if another live daemon with a DIFFERENT scope already owns this exact host:port
  for (const [otherKey, other] of Object.entries(existing.daemons)) {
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

  // If this exact scope already had a previous live daemon PID, terminate & clean it up
  // before overwriting the scope record so we never orphan a running browser/daemon process.
  const prev = existing.daemons[key];
  if (prev) {
    if (prev.pid && prev.pid !== record.pid && isPidAlive(prev.pid)) {
      killPidTree(prev.pid);
    }
    if (prev.tunnelPid && prev.tunnelPid !== record.tunnelPid && isPidAlive(prev.tunnelPid)) {
      killPidTree(prev.tunnelPid);
    }
    if (isSpanaProfileDir(prev.userDataDir) && prev.userDataDir !== record.userDataDir) {
      try {
        rmSync(prev.userDataDir, { recursive: true, force: true });
      } catch {
        // ignore temp profile cleanup error
      }
    }
  }

  const stamped: WarmDaemonRecord = {
    ...record,
    lastUsedAt: record.lastUsedAt ?? record.startedAt ?? new Date().toISOString(),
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
  if (existsSync(stateFile)) {
    const raw = loadDaemonRegistry(stateFile);
    if (daemonKey(kind, deviceId) in raw.daemons) {
      delete raw.daemons[daemonKey(kind, deviceId)];
      saveDaemonRegistry(raw, stateFile);
    }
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
  } catch {
    return false;
  }
}

/**
 * Probe whether a recorded warm WDA / UiAutomator2 / Chromium daemon is still healthy.
 * Removes stale or idle-expired records automatically.
 */
export async function getHealthyWarmDaemon(
  kind: WarmDaemonKind,
  deviceId: string,
  options: {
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
  } = {},
): Promise<WarmDaemonRecord | null> {
  const stateFile = options.stateFile ?? defaultDaemonStatePath();
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1500;
  const statusPath = options.statusPath ?? (kind === "chromium" ? "/json/version" : "/status");
  const idleTtlMs = resolveIdleTtlMs(options.idleTtlMs);
  const nowMs = options.nowMs ?? Date.now();

  const record = isUsingDefaultStateFile(stateFile)
    ? (readScopeRecord(kind, deviceId) ??
      loadDaemonRegistry(stateFile).daemons[daemonKey(kind, deviceId)])
    : loadDaemonRegistry(stateFile).daemons[daemonKey(kind, deviceId)];
  if (!record) return null;
  if (kind === "chromium" && !isLoopbackHost(record.host)) return null;

  if (idleTtlMs > 0) {
    const lastTs = Date.parse(record.lastUsedAt ?? record.startedAt);
    if (Number.isFinite(lastTs) && nowMs - lastTs > idleTtlMs) {
      stopWarmDaemon(kind, deviceId, stateFile);
      return null;
    }
  }

  try {
    let ok = false;
    if (options.probeHealth) {
      ok = await options.probeHealth(record);
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(`http://${record.host}:${record.port}${statusPath}`, {
          signal: controller.signal,
        });
        ok = res.ok;
      } finally {
        clearTimeout(timer);
      }
    }
    if (ok) {
      const touched: WarmDaemonRecord = {
        ...record,
        lastUsedAt: new Date(nowMs).toISOString(),
      };
      if (isUsingDefaultStateFile(stateFile)) {
        try {
          atomicWriteJson(scopeRecordPath(kind, deviceId), touched);
        } catch {
          // ignore touch errors
        }
      } else {
        try {
          const registry = loadDaemonRegistry(stateFile);
          registry.daemons[daemonKey(kind, deviceId)] = touched;
          saveDaemonRegistry(registry, stateFile);
        } catch {
          // ignore touch errors
        }
      }
      return touched;
    }
  } catch {
    // unreachable — prune stale entry
  }

  stopWarmDaemon(kind, deviceId, stateFile);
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
  const records = listWarmDaemons(stateFile);
  let reaped = 0;
  for (const record of records) {
    const lastTs = Date.parse(record.lastUsedAt ?? record.startedAt);
    if (Number.isFinite(lastTs) && nowMs - lastTs > idleTtlMs) {
      if (stopWarmDaemon(record.kind, record.deviceId, stateFile)) {
        reaped++;
      }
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

/**
 * Sweep orphaned Chromium processes launched by Spana whose `--user-data-dir` matches
 * the explicitly supplied `profileDirs` (or `scopeMarker`).
 *
 * By default, this NEVER kills unrelated Spana browsers belonging to other worktrees,
 * runs, or CI jobs on the same host unless `sweepAllHost: true` is explicitly passed.
 */
export function sweepOrphanedSpanaBrowsers(
  options: {
    excludePids?: Set<number>;
    /** Only kill processes whose `--user-data-dir` matches one of these profile directories. */
    profileDirs?: Iterable<string>;
    /** Only kill processes whose `--user-data-dir` contains this scope marker. */
    scopeMarker?: string;
    /** Opt-in host-wide sweep of all Spana profile markers (default: false). */
    sweepAllHost?: boolean;
  } = {},
): number {
  if (process.platform === "win32") return 0;
  const allowedDirs = new Set(options.profileDirs ?? []);
  const scopeMarker = options.scopeMarker;
  const sweepAllHost = options.sweepAllHost === true;
  if (!sweepAllHost && allowedDirs.size === 0 && !scopeMarker) {
    return 0;
  }

  let psOut = "";
  try {
    psOut = execFileSync("ps", ["-ax", "-o", "pid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return 0;
  }

  const exclude = options.excludePids ?? new Set<number>();
  let killed = 0;
  const profileDirsToClean = new Set<string>();

  for (const rawLine of psOut.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (!match?.[1]) continue;
    const pid = Number.parseInt(match[1], 10);
    const cmd = match[2] ?? "";
    if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid || exclude.has(pid)) continue;

    // Extract --user-data-dir=<path>
    const dirMatch = /--user-data-dir=([^\s]+)/.exec(cmd);
    const userDataDir = dirMatch?.[1];

    let matchesTarget = false;
    if (sweepAllHost) {
      matchesTarget = SPANA_BROWSER_PROFILE_MARKERS.some((marker) => cmd.includes(marker));
    } else {
      if (userDataDir && allowedDirs.has(userDataDir)) {
        matchesTarget = true;
      } else if (scopeMarker && userDataDir && userDataDir.includes(scopeMarker)) {
        matchesTarget = true;
      }
    }
    if (!matchesTarget) continue;

    if (userDataDir && SPANA_BROWSER_PROFILE_MARKERS.some((m) => userDataDir.includes(m))) {
      profileDirsToClean.add(userDataDir);
    }

    killPidTree(pid);
    killed++;
  }

  for (const dir of profileDirsToClean) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp profile cleanup errors
    }
  }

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
  const key = daemonKey(kind, deviceId);
  const record = isUsingDefaultStateFile(stateFile)
    ? (readScopeRecord(kind, deviceId) ?? loadDaemonRegistry(stateFile).daemons[key])
    : loadDaemonRegistry(stateFile).daemons[key];
  if (!record) return false;

  killPidTree(record.pid);
  killPidTree(record.tunnelPid);

  if (isSpanaProfileDir(record.userDataDir)) {
    // Also clean up any child/orphan helper processes still referencing this exact profile dir
    sweepOrphanedSpanaBrowsers({ profileDirs: [record.userDataDir] });
    try {
      rmSync(record.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp profile cleanup error
    }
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
      scopeMarker: options.scopeMarker,
      sweepAllHost: options.sweepAllHost,
    });
  }
  return stopped;
}
