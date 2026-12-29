/**
 * `engine: "blood-browser"`: Spana starts Blood Browser (github.com/context-dot-dev/blood-browser,
 * a ~26 MB MIT-licensed browser written from scratch in Blood with real layout, screenshots,
 * accessibility trees, and screencasts) and drives it over the Direct CDP path.
 * `spana install blood-browser` downloads a pinned release verified against its SHA-256 checksum.
 */
import { ifDefined } from "../core/compact.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { trackLiveProcess, untrackLiveProcess } from "../core/live-processes.js";
import { isRecord } from "../core/type-guards.js";
import { spanaBrowsersDir } from "./installed-browsers.js";
import type { DirectCdpBrowserHandle } from "./cdp-browser.js";

const BLOOD_BROWSER_VERSION = "0.1.1";

interface BloodBrowserArchiveSpec {
  readonly file: string;
  readonly sha256: string;
}

// SHA-256 values from context-dot-dev/blood-browser release v0.1.1 SHA256SUMS.
const BLOOD_BROWSER_ARCHIVES = {
  "linux-x64": {
    file: "blood-browser-linux-x64.gz",
    sha256: "0456b8a9be60a4f03fc6be2628e568885d238a7a9d7c631fa8f5a024e8e0bf03",
  },
  "linux-arm64": {
    file: "blood-browser-linux-arm64.gz",
    sha256: "68735ad734c40b1f287fbab69e0e225f20948fc62ed1cedff243294e7f8d53a8",
  },
  "darwin-arm64": {
    file: "blood-browser-macos-arm64.gz",
    sha256: "2d508b1d5e221196461ce174948debb32d02461e9aff038a359c37355ff5b34b",
  },
} as const satisfies Record<string, BloodBrowserArchiveSpec>;

const BLOOD_BROWSER_ARCHIVE_MAP = new Map<string, BloodBrowserArchiveSpec>(
  Object.entries(BLOOD_BROWSER_ARCHIVES),
);

/** Where `spana install blood-browser` stores the pinned release. */
export function bloodBrowserInstallDir(): string {
  return join(spanaBrowsersDir(), `blood-browser-${BLOOD_BROWSER_VERSION}`);
}

/** Locate the `blood-browser` binary: env override, Spana cache, then `PATH`. */
export function findBloodBrowserBinary(): string | undefined {
  const envOverride = process.env["SPANA_BLOOD_BROWSER_PATH"];
  if (envOverride && existsSync(envOverride)) return envOverride;
  const installed = join(bloodBrowserInstallDir(), "blood-browser");
  if (existsSync(installed)) return installed;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = dir && join(dir, "blood-browser");
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

export interface BloodBrowserInstallResult {
  version: string;
  executablePath: string;
  alreadyInstalled: boolean;
}

/**
 * Download the pinned Blood Browser release for this platform, verify its SHA-256 checksum,
 * decompress it with Node/Bun's built-in zlib, and install it atomically into Spana's cache.
 */
export async function installBloodBrowser(
  opts: { fetchFn?: typeof fetch; log?: (m: string) => void } = {},
): Promise<BloodBrowserInstallResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});
  const archive = BLOOD_BROWSER_ARCHIVE_MAP.get(`${process.platform}-${process.arch}`);
  if (!archive) {
    throw new Error(
      `blood-browser ${BLOOD_BROWSER_VERSION} has no release build for ${process.platform}-${process.arch}`,
    );
  }
  const target = bloodBrowserInstallDir();
  const exe = join(target, "blood-browser");
  if (existsSync(exe)) {
    return { version: BLOOD_BROWSER_VERSION, executablePath: exe, alreadyInstalled: true };
  }

  const url = `https://github.com/context-dot-dev/blood-browser/releases/download/v${BLOOD_BROWSER_VERSION}/${archive.file}`;
  log(`Downloading blood-browser ${BLOOD_BROWSER_VERSION} (${archive.file})…`);
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`blood-browser download: HTTP ${res.status}`);
  const compressed = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(compressed).digest("hex");
  if (sha256 !== archive.sha256) {
    throw new Error(
      `blood-browser download has SHA-256 ${sha256}, expected ${archive.sha256}: refusing to install it`,
    );
  }
  const { gunzipSync } = await import("node:zlib");
  const binary = gunzipSync(compressed);
  const root = spanaBrowsersDir();
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".install-"));
  try {
    const unpacked = join(work, "unpacked");
    mkdirSync(unpacked);
    const stagedExe = join(unpacked, "blood-browser");
    writeFileSync(stagedExe, binary);
    chmodSync(stagedExe, 0o755);
    rmSync(target, { recursive: true, force: true });
    renameSync(unpacked, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  log(`Installed blood-browser ${BLOOD_BROWSER_VERSION} → ${target}`);
  return { version: BLOOD_BROWSER_VERSION, executablePath: exe, alreadyInstalled: false };
}

function parseDevToolsActivePort(
  raw: string,
): { httpEndpoint: string; browserWsUrl: string } | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const portRaw = lines[0];
  const wsPath = lines[1];
  if (!portRaw || !wsPath) return null;
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port <= 0 || !wsPath.startsWith("/")) return null;
  return {
    httpEndpoint: `http://127.0.0.1:${port}`,
    browserWsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  };
}

function parseDevToolsStderr(
  stderr: string,
): { httpEndpoint: string; browserWsUrl: string } | null {
  const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)(\/\S*))/.exec(stderr);
  if (!match?.[1] || !match[2]) return null;
  return {
    httpEndpoint: `http://127.0.0.1:${match[2]}`,
    browserWsUrl: match[1],
  };
}

function tryReadActivePort(activePortFile: string): string | undefined {
  try {
    return readFileSync(activePortFile, "utf8");
  } catch (err) {
    if (isRecord(err) && err["code"] === "ENOENT") return undefined;
    throw err;
  }
}

async function waitForBloodBrowserEndpoint(
  activePortFile: string,
  deadline: number,
  isExited: () => boolean,
  getStderr: () => string,
): Promise<{ httpEndpoint: string; browserWsUrl: string } | undefined> {
  if (isExited() || Date.now() >= deadline) return undefined;
  const stderrMatch = parseDevToolsStderr(getStderr());
  if (stderrMatch) return stderrMatch;
  const text = tryReadActivePort(activePortFile);
  if (text !== undefined) {
    const parsed = parseDevToolsActivePort(text);
    if (parsed) return parsed;
  }
  await new Promise((r) => setTimeout(r, 5));
  return waitForBloodBrowserEndpoint(activePortFile, deadline, isExited, getStderr);
}

function createBloodBrowserCloser(
  child: ChildProcessByStdio<null, null, Readable>,
  dir: string,
  exitPromise: Promise<void>,
  isExited: () => boolean,
): () => Promise<void> {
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

/**
 * Start Blood Browser with `--remote-debugging-port=0` and a private `--user-data-dir`,
 * waiting for either `DevToolsActivePort` or its `DevTools listening on ws://...` banner.
 */
export async function launchBloodBrowser(
  options: { launchTimeout?: number; executablePath?: string; args?: string[] } = {},
): Promise<DirectCdpBrowserHandle> {
  const bin = options.executablePath ?? findBloodBrowserBinary();
  if (!bin) {
    throw new Error(
      'engine "blood-browser": the blood-browser binary was not found. Run `npx spana install blood-browser`, or put `blood-browser` on PATH.',
    );
  }
  const timeoutMs = options.launchTimeout ?? 20_000;
  const userDataDir = mkdtempSync(join(tmpdir(), "spana-blood-browser-"));
  const activePortFile = join(userDataDir, "DevToolsActivePort");
  const child = spawn(
    bin,
    [
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-startup-window",
      ...(options.args ?? []),
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  // The `exit` hook of the closer does not run when a signal ends Spana; this does.
  trackLiveProcess(child);
  child.once("exit", () => untrackLiveProcess(child));
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4000);
  });
  const state = { exited: false, spawnError: "" };
  const isExited = () => state.exited;
  const exitPromise = new Promise<void>((resolve) =>
    child.once("exit", () => {
      state.exited = true;
      resolve();
    }),
  );
  child.once("error", (err) => {
    state.spawnError = String(err);
  });
  const close = createBloodBrowserCloser(child, userDataDir, exitPromise, isExited);

  const endpoint = await waitForBloodBrowserEndpoint(
    activePortFile,
    Date.now() + timeoutMs,
    isExited,
    () => stderr,
  );
  if (endpoint && !isExited()) {
    return {
      httpEndpoint: endpoint.httpEndpoint,
      browserWsUrl: endpoint.browserWsUrl,
      reused: false,
      ...ifDefined(child.pid, (defined) => ({ pid: defined })),
      close,
    };
  }
  const reason =
    stderr.trim() ||
    state.spawnError ||
    (state.exited ? "blood-browser exited" : `no DevTools endpoint after ${timeoutMs} ms`);
  await close();
  throw new Error(`engine "blood-browser": blood-browser did not start (${bin}): ${reason}`);
}
