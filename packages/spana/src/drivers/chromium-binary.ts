import { ifDefined } from "../core/compact.js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import type { WebGpuMode } from "./wasm-utils.js";
import { isRecord } from "../core/type-guards.js";
import { findSpanaInstalledBrowser } from "./installed-browsers.js";

/**
 * Which Chromium binary spana launches for local Chromium runs:
 * - `"auto"` (default): `chrome-headless-shell` for headless runs, full Chrome when the run needs it
 *   (headed, extensions, `gpu: "hardware"`) or when the shell is not installed.
 * - `"headless-shell"`: always the shell; a headed run or a missing shell is an error.
 * - `"chrome"`: always full Chrome/Chromium (`--headless=new` when headless).
 *
 * An explicit `executablePath` or `channel` always wins over this setting.
 */
export type ChromiumBinaryChoice = "auto" | "headless-shell" | "chrome";

export interface ChromiumBinaryRequest {
  chromiumBinary?: ChromiumBinaryChoice | undefined;
  executablePath?: string | undefined;
  channel?: string | undefined;
  headless?: boolean | undefined;
  extensions?: readonly string[] | undefined;
  gpu?: WebGpuMode | undefined;
}

export type ChromiumBinaryResolution =
  | { kind: "explicit"; executablePath: string }
  | { kind: "headless-shell"; executablePath: string }
  | { kind: "chrome"; executablePath?: string; reason: string };

const INSTALL_HINT = "npx spana install headless-shell";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function playwrightCorePackageJsons(
  from: string[] = [join(process.cwd(), "package.json"), import.meta.url],
): string[] {
  const files: string[] = [];
  for (const base of from) {
    try {
      const file = createRequire(base).resolve("playwright-core/package.json");
      if (!files.includes(file)) files.push(file);
    } catch {
      // not resolvable from here
    }
  }
  return files;
}

/** Playwright's browser-cache roots for one platform, including its environment overrides. */
export function playwrightCacheRootsForPlatform(
  platform: string,
  env: Record<string, string | undefined>,
  home: string,
  cwd: string,
  playwrightBases: string[] = [import.meta.url],
): string[] {
  const roots: string[] = [];
  // Playwright uses only PLAYWRIGHT_BROWSERS_PATH when it is set, so spana does too.
  const envRoot = env["PLAYWRIGHT_BROWSERS_PATH"];
  if (envRoot === "0") {
    return playwrightCorePackageJsons(playwrightBases)
      .slice(0, 1)
      .map((file) => join(dirname(file), ".local-browsers"));
  }
  if (envRoot) {
    const platformPath = platform === "win32" ? win32 : posix;
    return [
      platformPath.isAbsolute(envRoot)
        ? envRoot
        : platformPath.resolve(env["INIT_CWD"] || cwd, envRoot),
    ];
  }
  const platformJoin = platform === "win32" ? win32.join : posix.join;
  if (platform === "darwin") {
    roots.push(platformJoin(home, "Library", "Caches", "ms-playwright"));
  } else if (platform === "linux") {
    roots.push(
      platformJoin(env["XDG_CACHE_HOME"] || platformJoin(home, ".cache"), "ms-playwright"),
    );
  } else if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"] || platformJoin(home, "AppData", "Local");
    roots.push(platformJoin(localAppData, "ms-playwright"));
  }
  return roots;
}

function playwrightCacheRoots(): string[] {
  return playwrightCacheRootsForPlatform(process.platform, process.env, homedir(), process.cwd());
}

/**
 * The revision the installed playwright-core downloads for `name` (its browsers.json), looked up
 * from the project first, then from spana. Undefined when playwright-core is not installed.
 */
export function playwrightCoreRevision(
  name: "chromium" | "chromium-headless-shell",
  from: string[] = [join(process.cwd(), "package.json"), import.meta.url],
): string | undefined {
  for (const pkg of playwrightCorePackageJsons(from)) {
    try {
      const file = join(dirname(pkg), "browsers.json");
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      const browsers =
        isRecord(parsed) && Array.isArray(parsed["browsers"]) ? parsed["browsers"] : [];
      for (const b of browsers) {
        if (
          isRecord(b) &&
          b["name"] === name &&
          typeof b["revision"] === "string" &&
          b["revision"]
        ) {
          return b["revision"];
        }
      }
    } catch {
      // unreadable or malformed here
    }
  }
  return undefined;
}

function findInPlaywrightCache(
  prefix: string,
  relCandidates: string[],
  preferredRev?: string,
): string | undefined {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  for (const root of playwrightCacheRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    // The installed playwright-core's own revision first (a cache keeps old and newer ones after
    // upgrades, 3.39), then the newest.
    const dirs = entries
      .map((e) => ({ e, rev: Number(pattern.exec(e)?.[1] ?? Number.NaN) }))
      .filter((d) => Number.isFinite(d.rev))
      .toSorted(
        (a, b) =>
          Number(String(b.rev) === preferredRev) - Number(String(a.rev) === preferredRev) ||
          b.rev - a.rev,
      );
    for (const { e } of dirs) {
      for (const rel of relCandidates) {
        const full = join(root, e, rel);
        if (isFile(full)) return full;
      }
    }
  }
  return undefined;
}

/** Relative executable layouts Playwright uses for full Chromium on one platform. */
export function playwrightChromiumExecutableCandidates(
  platform: string,
  arch: string = process.arch,
): string[] {
  if (platform === "darwin") {
    return [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ];
  }
  if (platform === "linux") {
    return arch === "arm64"
      ? ["chrome-linux-arm64/chrome", "chrome-linux/chrome"]
      : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  }
  return ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"];
}

/** Relative executable layouts Playwright uses for chrome-headless-shell on one platform. */
export function playwrightHeadlessShellExecutableCandidates(
  platform: string,
  arch: string = process.arch,
): string[] {
  if (platform === "darwin") {
    return [
      "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chrome-headless-shell-mac-x64/chrome-headless-shell",
      "chrome-mac/headless_shell",
    ];
  }
  if (platform === "linux") {
    return arch === "arm64"
      ? ["chrome-headless-shell-linux-arm64/chrome-headless-shell", "chrome-linux/headless_shell"]
      : ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"];
  }
  return ["chrome-headless-shell-win64/chrome-headless-shell.exe", "chrome-win/headless_shell.exe"];
}

/** Newest full Chromium (Chrome for Testing) in Playwright's browser cache (`chromium-<rev>`). */
export function findPlaywrightCachedChromium(): string | undefined {
  return findInPlaywrightCache(
    "chromium",
    playwrightChromiumExecutableCandidates(process.platform),
    playwrightCoreRevision("chromium"),
  );
}

/**
 * Newest `chrome-headless-shell` in Playwright's browser cache (`chromium_headless_shell-<rev>`).
 * Unlike full Chromium it does not prefer the installed playwright-core's revision: spana picks
 * the shell itself, and collie's renderer crashed mid-run on shell 1248 (Chrome 156.0.8078.4,
 * playwright-core 1.64) in 3 of 3 runs (a CHECK on the compositor thread, exit code 133) and in
 * 0 of 3 on the newer 1255 (Chrome 159) from the same cache.
 */
export function findPlaywrightCachedHeadlessShell(): string | undefined {
  return findInPlaywrightCache(
    "chromium_headless_shell",
    playwrightHeadlessShellExecutableCandidates(process.platform),
  );
}

/** `SPANA_HEADLESS_SHELL_PATH`, then spana's browser cache (`spana install`), then Playwright's. */
export function findHeadlessShellExecutable(): string | undefined {
  const fromEnv = process.env["SPANA_HEADLESS_SHELL_PATH"];
  if (fromEnv && isFile(fromEnv)) return fromEnv;
  return findSpanaInstalledBrowser("headless-shell") ?? findPlaywrightCachedHeadlessShell();
}

/** Full Chrome for Testing: spana's browser cache (`spana install chrome`), then Playwright's. */
function findCachedChrome(): string | undefined {
  return findSpanaInstalledBrowser("chrome") ?? findPlaywrightCachedChromium();
}

/** True for a path whose binary name ends like a `chrome-headless-shell` or legacy `headless_shell`. */
export function isHeadlessShellPath(executablePath: string): boolean {
  const basename = executablePath.split(/[\\/]/).at(-1) ?? executablePath;
  return /headless[-_]shell(\.exe)?$/i.test(basename);
}

/**
 * Flags that make the shell behave like full Chrome. The shell does not turn on strict site
 * isolation, so a cross-site iframe would stay in the page's process instead of becoming an
 * out-of-process frame (OOPIF) as in Chrome, and frame handling would differ between binaries.
 */
export function headlessShellParityArgs(extraArgs: readonly string[] = []): string[] {
  const optedOut = extraArgs.some(
    (a) =>
      a === "--site-per-process" ||
      a === "--disable-site-isolation-trials" ||
      a.startsWith("--disable-site-isolation-trials="),
  );
  return optedOut ? [] : ["--site-per-process"];
}

/** Why this run needs full Chrome even though `chromiumBinary` is `"auto"`, or undefined. */
function headlessShellIneligibleReason(request: ChromiumBinaryRequest): string | undefined {
  if (request.headless === false) return "headed mode";
  if (request.extensions && request.extensions.length > 0) return "browser extensions";
  if (request.gpu === "hardware") return 'gpu: "hardware"';
  return undefined;
}

let warnedMissingShell = false;

/** Test hook: let the missing-shell warning print again. */
export function resetChromiumBinaryWarnings(): void {
  warnedMissingShell = false;
}

/**
 * Pick the Chromium binary for a local launch. Returns the shell path, an explicit path, or
 * `kind: "chrome"` (with a path when one was found in Playwright's cache; callers fall back to
 * their own full-Chrome lookup otherwise). Throws for `chromiumBinary: "headless-shell"` when the
 * shell cannot be used.
 */
export function resolveChromiumBinary(
  request: ChromiumBinaryRequest,
  warn: (message: string) => void = (m) => console.warn(m),
): ChromiumBinaryResolution {
  if (request.executablePath) {
    return { kind: "explicit", executablePath: request.executablePath };
  }
  const choice = request.chromiumBinary ?? "auto";
  if (choice === "chrome") {
    return {
      kind: "chrome",
      ...ifDefined(findCachedChrome(), (value) => ({ executablePath: value })),
      reason: 'chromiumBinary: "chrome"',
    };
  }
  if (request.channel) {
    return { kind: "chrome", reason: `channel: "${request.channel}"` };
  }
  const ineligible = headlessShellIneligibleReason(request);
  if (ineligible) {
    if (choice === "headless-shell") {
      throw new Error(
        `execution.web.chromiumBinary is "headless-shell", but ${ineligible} needs full Chrome. Set chromiumBinary to "auto" or "chrome".`,
      );
    }
    return {
      kind: "chrome",
      ...ifDefined(findCachedChrome(), (value) => ({ executablePath: value })),
      reason: ineligible,
    };
  }
  const shell = findHeadlessShellExecutable();
  if (shell) return { kind: "headless-shell", executablePath: shell };
  if (choice === "headless-shell") {
    throw new Error(
      `chrome-headless-shell not found (looked at SPANA_HEADLESS_SHELL_PATH, spana's browser cache and Playwright's). Install it with \`${INSTALL_HINT}\`, or set execution.web.chromiumBinary to "chrome".`,
    );
  }
  if (!warnedMissingShell) {
    warnedMissingShell = true;
    warn(
      `[spana] chrome-headless-shell not found, using full Chrome (slower). Install it with \`${INSTALL_HINT}\`, or set execution.web.chromiumBinary: "chrome" to silence this.`,
    );
  }
  return {
    kind: "chrome",
    ...ifDefined(findCachedChrome(), (value) => ({ executablePath: value })),
    reason: "chrome-headless-shell not installed",
  };
}
