import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spanaBrowsersDir } from "../drivers/installed-browsers.js";

export const FTLC_VERSION = "0.5.6";

interface FtlcBinarySpec {
  readonly file: string;
  readonly sha256: string;
}

// SHA-256 values from rysana-os/ftlc release 0.5.6 checksums.txt.
const FTLC_ARCHIVES = new Map<string, FtlcBinarySpec>([
  [
    "linux-x64",
    {
      file: "ftlc-x64-linux",
      sha256: "91c97fe194d2c23e0bd867b0983c1918a4f867c1cc067c904f2a988d5a6b2004",
    },
  ],
  [
    "linux-arm64",
    {
      file: "ftlc-a64-linux",
      sha256: "9345ec767622d87376f493a3b3bdda6f092770faba1b37741231d622479720ea",
    },
  ],
  [
    "darwin-arm64",
    {
      file: "ftlc-a64-macos",
      sha256: "5bf019b20896358ac36f19d1e0580f0b9d63429aeb6557055ae8f5d8597cb968",
    },
  ],
]);

/** Directory where `spana install ftlc` stores the pinned compiler and compiled `spana-ftlc` binary. */
export function ftlcInstallDir(): string {
  return join(spanaBrowsersDir(), `ftlc-${FTLC_VERSION}`);
}

export function resolveFtlcSourcePath(explicit?: string): string | undefined {
  if (explicit && existsSync(explicit)) return resolve(explicit);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../spana-ftlc/src/main.cpp"),
    resolve(here, "../../../spana-ftlc/src/main.cpp"),
    resolve(here, "../../../../packages/spana-ftlc/src/main.cpp"),
    resolve(process.cwd(), "packages/spana-ftlc/src/main.cpp"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export interface FtlcInstallResult {
  readonly version: string;
  readonly compiler: "ftlc" | "clang++" | "g++";
  readonly compilerPath: string;
  readonly executablePath: string;
  readonly alreadyInstalled: boolean;
}

function verifySelfTest(binaryPath: string): boolean {
  const res = spawnSync(binaryPath, ["--self-test"], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0 || !res.stdout) return false;
  return res.stdout.includes('"parityOk":true') && res.stdout.includes('"jsonOk":true');
}

function tryCompileWithCompiler(
  compilerPath: string,
  args: string[],
  outPath: string,
): { ok: boolean; stderr: string } {
  rmSync(outPath, { force: true });
  const res = spawnSync(compilerPath, args, { encoding: "utf8", timeout: 60_000 });
  if (res.status !== 0 || !existsSync(outPath)) {
    return { ok: false, stderr: (res.stderr || res.stdout || "").trim() };
  }
  if (!verifySelfTest(outPath)) {
    rmSync(outPath, { force: true });
    return { ok: false, stderr: "compiled binary failed --self-test parity check" };
  }
  return { ok: true, stderr: "" };
}

export async function downloadFtlcCompiler(
  installDir: string,
  fetchFn: typeof fetch,
  log: (msg: string) => void,
): Promise<{ path: string; spec: FtlcBinarySpec } | null> {
  const key = `${process.platform}-${process.arch}`;
  const spec = FTLC_ARCHIVES.get(key);
  if (!spec) return null;
  const compilerPath = join(installDir, spec.file);
  if (existsSync(compilerPath)) {
    const cached = readFileSync(compilerPath);
    const cachedHash = createHash("sha256").update(cached).digest("hex");
    if (cachedHash === spec.sha256) return { path: compilerPath, spec };
    rmSync(compilerPath, { force: true });
    log(`Ignoring cached FTLC compiler with SHA-256 ${cachedHash}, expected ${spec.sha256}`);
  }
  const url = `https://github.com/rysana-os/ftlc/releases/download/${FTLC_VERSION}/${spec.file}`;
  log(`Downloading FTLC ${FTLC_VERSION} (${spec.file})…`);
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`FTLC download failed: HTTP ${res.status} (${url})`);
  }
  const payload = Buffer.from(await res.arrayBuffer());
  const actual = createHash("sha256").update(payload).digest("hex");
  if (actual !== spec.sha256) {
    throw new Error(
      `FTLC download has SHA-256 ${actual}, expected ${spec.sha256}: refusing to install it`,
    );
  }
  mkdirSync(installDir, { recursive: true });
  const tmpPath = `${compilerPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, payload);
  chmodSync(tmpPath, 0o755);
  renameSync(tmpPath, compilerPath);
  return { path: compilerPath, spec };
}

/**
 * Download and checksum-verify FTLC 0.5.6, compile `packages/spana-ftlc/src/main.cpp` into
 * Spana's cache directory, and verify `--self-test`. Falls back to `clang++` or `g++` if FTLC
 * cannot compile on an experimental host platform.
 */
export async function installFtlc(
  opts: {
    fetchFn?: typeof fetch;
    log?: (msg: string) => void;
    sourcePath?: string;
    force?: boolean;
  } = {},
): Promise<FtlcInstallResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});
  const sourcePath = resolveFtlcSourcePath(opts.sourcePath);
  if (!sourcePath) {
    throw new Error(
      "Could not locate packages/spana-ftlc/src/main.cpp to compile spana-ftlc. Pass a checkout path or build spana-ftlc manually.",
    );
  }

  const installDir = ftlcInstallDir();
  const exeName = process.platform === "win32" ? "spana-ftlc.exe" : "spana-ftlc";
  const executablePath = join(installDir, exeName);
  if (!opts.force && existsSync(executablePath) && verifySelfTest(executablePath)) {
    return {
      version: FTLC_VERSION,
      compiler: "ftlc",
      compilerPath: executablePath,
      executablePath,
      alreadyInstalled: true,
    };
  }

  mkdirSync(installDir, { recursive: true });
  const stagedExe = join(installDir, `${exeName}.tmp-${process.pid}`);
  const errors: string[] = [];

  try {
    const downloaded = await downloadFtlcCompiler(installDir, fetchFn, log);
    if (downloaded) {
      const ftlcArgs =
        process.arch === "x64" && process.platform === "linux"
          ? ["-O3", "-march=native", "-o", stagedExe, sourcePath]
          : ["-O3", "-o", stagedExe, sourcePath];
      log(`Compiling spana-ftlc with FTLC ${FTLC_VERSION}…`);
      const attempt = tryCompileWithCompiler(downloaded.path, ftlcArgs, stagedExe);
      if (attempt.ok) {
        renameSync(stagedExe, executablePath);
        chmodSync(executablePath, 0o755);
        log(`Installed spana-ftlc (FTLC ${FTLC_VERSION}) → ${executablePath}`);
        return {
          version: FTLC_VERSION,
          compiler: "ftlc",
          compilerPath: downloaded.path,
          executablePath,
          alreadyInstalled: false,
        };
      }
      errors.push(`ftlc: ${attempt.stderr}`);
      log(`FTLC compile failed, trying C++23 compiler fallback…`);
    }
  } catch (err) {
    errors.push(`ftlc: ${err instanceof Error ? err.message : String(err)}`);
  }

  const fallbacks: Array<{ name: "clang++" | "g++"; args: string[] }> = [
    { name: "clang++", args: ["-std=c++23", "-O3", "-pthread", "-o", stagedExe, sourcePath] },
    { name: "g++", args: ["-std=c++23", "-O3", "-pthread", "-o", stagedExe, sourcePath] },
  ];
  for (const fb of fallbacks) {
    log(`Trying fallback compiler ${fb.name}…`);
    const attempt = tryCompileWithCompiler(fb.name, fb.args, stagedExe);
    if (attempt.ok) {
      renameSync(stagedExe, executablePath);
      chmodSync(executablePath, 0o755);
      log(`Installed spana-ftlc (${fb.name} fallback) → ${executablePath}`);
      return {
        version: FTLC_VERSION,
        compiler: fb.name,
        compilerPath: fb.name,
        executablePath,
        alreadyInstalled: false,
      };
    }
    errors.push(`${fb.name}: ${attempt.stderr}`);
  }

  rmSync(stagedExe, { force: true });
  throw new Error(`Failed to build spana-ftlc:\n${errors.join("\n")}`);
}
