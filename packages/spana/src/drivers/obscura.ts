/**
 * `engine: "obscura"`: Spana starts the obscura light engine (github.com/h4ckf0r0day/obscura, a
 * headless browser that speaks CDP) itself and drives it over the Direct CDP path, like a Chromium
 * it launched. `spana install obscura` downloads a pinned release whose checksum is fixed here.
 */
import { ifDefined } from "../core/compact.js";
import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { Option, Schema } from "effect";
import { isRecord } from "../core/type-guards.js";
import type { DirectCdpBrowserHandle } from "./cdp-browser.js";
import { spanaBrowsersDir } from "./installed-browsers.js";

const OBSCURA_VERSION = "0.2.8";

interface ObscuraArchiveSpec {
  readonly file: string;
  readonly sha256: string;
}

// SHA-256 of the release archives (from the release's SHA256SUMS, checked by hand on 2026-12-01).
// A download that does not match is refused, so a replaced release file never runs.
const OBSCURA_ARCHIVES = {
  "linux-x64": {
    file: "obscura-x86_64-linux.tar.gz",
    sha256: "f651a7f478affbc386d2b1a64b8583893b7d81760fb00de7b1ce75a7f8c244ec",
  },
  "linux-arm64": {
    file: "obscura-aarch64-linux.tar.gz",
    sha256: "8992da970524571f6d41973b66f0f868098db78078e9268118e2d903608a905f",
  },
  "darwin-x64": {
    file: "obscura-x86_64-macos.tar.gz",
    sha256: "f17d82c2f1389126e327f9eaf4b7952499fd28cf0e3000814eee025462323dbe",
  },
  "darwin-arm64": {
    file: "obscura-aarch64-macos.tar.gz",
    sha256: "399c1359e164a15818af3fc7b4d6831b2ad1ee9b43151e60f30881db96b03736",
  },
  "win32-x64": {
    file: "obscura-x86_64-windows.zip",
    sha256: "467bce9ce8b3c8dbc5759b0da3aa22737b6d2ceba50c819bb602093768a54417",
  },
} as const satisfies Record<string, ObscuraArchiveSpec>;

const OBSCURA_ARCHIVE_MAP = new Map<string, ObscuraArchiveSpec>(Object.entries(OBSCURA_ARCHIVES));

const ObscuraReadyRecordSchema = Schema.Struct({
  pid: Schema.Finite,
  host: Schema.String,
  port: Schema.Finite,
  websocket_path: Schema.String,
});
type ObscuraReadyRecord = typeof ObscuraReadyRecordSchema.Type;
const ObscuraReadyRecordJsonSchema = Schema.fromJsonString(ObscuraReadyRecordSchema);

const exeName = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

/** Where `spana install obscura` puts the pinned release. */
export function obscuraInstallDir(): string {
  return join(spanaBrowsersDir(), `obscura-${OBSCURA_VERSION}`);
}

/** The obscura binary: Spana's installed copy first, then `obscura` on PATH. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findObscuraBinary(): string | undefined {
  const installed = join(obscuraInstallDir(), exeName("obscura"));
  if (isFile(installed)) return installed;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = dir && join(dir, exeName("obscura"));
    if (candidate && isFile(candidate)) return candidate;
  }
  return undefined;
}

export interface ObscuraInstallResult {
  version: string;
  executablePath: string;
  alreadyInstalled: boolean;
}

function powerShellSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function extractObscuraArchive(archiveFile: string, archivePath: string, unpacked: string): void {
  if (archiveFile.endsWith(".zip")) {
    execFileSync("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath ${powerShellSingleQuoted(archivePath)} -DestinationPath ${powerShellSingleQuoted(unpacked)} -Force`,
    ]);
    return;
  }
  execFileSync("tar", ["-xzf", archivePath, "-C", unpacked]);
}

function makeObscuraBinariesExecutable(unpacked: string): void {
  if (process.platform === "win32") return;
  for (const name of ["obscura", "obscura-worker"]) {
    const p = join(unpacked, exeName(name));
    if (existsSync(p)) chmodSync(p, 0o755);
  }
}

function unpackObscuraArchive(archiveFile: string, bytes: Buffer, target: string): void {
  const root = spanaBrowsersDir();
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".install-"));
  try {
    const archivePath = join(work, archiveFile);
    writeFileSync(archivePath, bytes);
    const unpacked = join(work, "unpacked");
    mkdirSync(unpacked);
    extractObscuraArchive(archiveFile, archivePath, unpacked);
    if (!existsSync(join(unpacked, exeName("obscura")))) {
      throw new Error(`obscura archive did not contain ${exeName("obscura")}`);
    }
    makeObscuraBinariesExecutable(unpacked);
    rmSync(target, { recursive: true, force: true });
    renameSync(unpacked, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Download the pinned obscura release for this platform, check its SHA-256, and unpack it into
 * Spana's browser cache. Nothing is left in the cache when the download or the check fails.
 */
export async function installObscura(
  opts: { fetchFn?: typeof fetch; log?: (m: string) => void } = {},
): Promise<ObscuraInstallResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});
  const archive = OBSCURA_ARCHIVE_MAP.get(`${process.platform}-${process.arch}`);
  if (!archive) {
    throw new Error(
      `obscura ${OBSCURA_VERSION} has no release build for ${process.platform}-${process.arch}`,
    );
  }
  const target = obscuraInstallDir();
  const exe = join(target, exeName("obscura"));
  if (isFile(exe)) {
    return { version: OBSCURA_VERSION, executablePath: exe, alreadyInstalled: true };
  }

  const url = `https://github.com/h4ckf0r0day/obscura/releases/download/v${OBSCURA_VERSION}/${archive.file}`;
  log(`Downloading obscura ${OBSCURA_VERSION} (${archive.file})…`);
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`obscura download: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== archive.sha256) {
    throw new Error(
      `obscura download has SHA-256 ${sha256}, expected ${archive.sha256}: refusing to install it`,
    );
  }
  unpackObscuraArchive(archive.file, bytes, target);
  log(`Installed obscura ${OBSCURA_VERSION} → ${target}`);
  return { version: OBSCURA_VERSION, executablePath: exe, alreadyInstalled: false };
}

/** Build the child-process env for obscura, forwarding `caCertPath` as `SSL_CERT_FILE` when set. */
export function buildObscuraSpawnEnv(
  caCertPath?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return caCertPath ? { ...baseEnv, SSL_CERT_FILE: caCertPath } : baseEnv;
}

function tryReadReadyFile(readyFile: string): string | undefined {
  try {
    return readFileSync(readyFile, "utf8");
  } catch (err) {
    if (isRecord(err) && err["code"] === "ENOENT") return undefined;
    throw err;
  }
}

async function waitForObscuraReadyText(
  readyFile: string,
  deadline: number,
  isExited: () => boolean,
): Promise<string | undefined> {
  if (isExited() || Date.now() >= deadline) return undefined;
  const text = tryReadReadyFile(readyFile);
  if (text !== undefined) return text;
  await new Promise((r) => setTimeout(r, 2));
  return waitForObscuraReadyText(readyFile, deadline, isExited);
}

function isValidObscuraRecord(
  record: ObscuraReadyRecord,
  expectedPid: number | undefined,
): boolean {
  return (
    record.pid === expectedPid &&
    record.host === "127.0.0.1" &&
    Number.isInteger(record.port) &&
    record.port > 0 &&
    record.port <= 65_535 &&
    /^\/\S+$/.test(record.websocket_path)
  );
}

function createObscuraCloser(
  child: ChildProcessByStdio<null, null, Readable>,
  dir: string,
  exitPromise: Promise<void>,
  isExited: () => boolean,
): () => Promise<void> {
  // A run that dies (uncaught error, process.exit) must not leave obscura behind.
  const killOnExit = () => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  };
  process.once("exit", killOnExit);
  return async () => {
    process.removeListener("exit", killOnExit);
    if (!isExited()) {
      child.kill("SIGTERM");
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))]);
      if (!isExited()) {
        child.kill("SIGKILL");
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 150))]);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };
}

function describeObscuraFailure(
  stderr: string,
  spawnError: string,
  rawText: string | undefined,
  exited: boolean,
  timeoutMs: number,
): string {
  if (stderr.trim()) return stderr.trim();
  if (spawnError) return spawnError;
  if (rawText !== undefined) return `unexpected ready record ${rawText}`;
  return exited ? "obscura exited" : `no ready file after ${timeoutMs} ms`;
}

/**
 * Start obscura on a port it picks itself (`--port 0`) and read the address from its
 * `--ready-file`, which obscura writes atomically after binding and starting V8. The record carries
 * obscura's pid, so a reply can only come from the process Spana started. Returns a handle shaped
 * like a Direct CDP Chromium launch, so the rest of the CDP engine needs no change. Never warm:
 * `close()` stops it.
 */
export async function launchObscura(
  options: { launchTimeout?: number; executablePath?: string; caCertPath?: string } = {},
): Promise<DirectCdpBrowserHandle> {
  if (
    options.launchTimeout !== undefined &&
    (!Number.isFinite(options.launchTimeout) || options.launchTimeout <= 0)
  ) {
    throw new TypeError(
      `launchTimeout must be a finite positive number, got ${options.launchTimeout}`,
    );
  }
  const bin = options.executablePath ?? findObscuraBinary();
  if (!bin) {
    throw new Error(
      'engine "obscura": the obscura binary was not found. Run `npx spana install obscura`, or put `obscura` on PATH.',
    );
  }
  const timeoutMs = options.launchTimeout ?? 30_000;
  const dir = mkdtempSync(join(tmpdir(), "spana-obscura-"));
  const readyFile = join(dir, "ready.json");
  // Test targets are usually on localhost; obscura blocks private addresses unless told not to.
  const child = spawn(
    bin,
    [
      "serve",
      "--port",
      "0",
      "--host",
      "127.0.0.1",
      "--allow-private-network",
      "--ready-file",
      readyFile,
    ],
    // stdout carries obscura's banner: never let it reach `spana mcp`'s JSON-RPC stdout.
    { stdio: ["ignore", "ignore", "pipe"], env: buildObscuraSpawnEnv(options.caCertPath) },
  );
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  const state = { exited: false, spawnError: "" };
  const isExited = () => state.exited;
  const exitPromise = new Promise<void>((resolve) =>
    child.once("exit", () => {
      state.exited = true;
      resolve();
    }),
  );
  child.once("error", (e) => {
    state.spawnError = String(e);
  });
  const close = createObscuraCloser(child, dir, exitPromise, isExited);

  const rawText = await waitForObscuraReadyText(readyFile, Date.now() + timeoutMs, isExited);
  const decoded =
    rawText !== undefined
      ? Schema.decodeOption(ObscuraReadyRecordJsonSchema)(rawText)
      : Option.none();
  const record = Option.isSome(decoded) ? decoded.value : undefined;
  if (record && isValidObscuraRecord(record, child.pid) && !isExited()) {
    return {
      httpEndpoint: `http://127.0.0.1:${record.port}`,
      browserWsUrl: `ws://127.0.0.1:${record.port}${record.websocket_path}`,
      reused: false,
      ...ifDefined(child.pid, (defined) => ({ pid: defined })),
      close,
    };
  }
  const reason = describeObscuraFailure(stderr, state.spawnError, rawText, isExited(), timeoutMs);
  await close();
  throw new Error(`engine "obscura": obscura did not start (${bin}): ${reason}`);
}
