/** Where Spana keeps the browsers it installed, and which of them are there. */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type InstallableBrowser = "chrome" | "headless-shell";

export function spanaBrowsersDir(): string {
  const env = process.env["SPANA_BROWSERS_PATH"];
  if (env) return env;
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Caches", "spana", "browsers");
  if (process.platform === "win32") {
    return join(process.env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "spana", "browsers");
  }
  return join(process.env["XDG_CACHE_HOME"] || join(home, ".cache"), "spana", "browsers");
}

/** Chrome for Testing platform name, or undefined where Google publishes no build (Linux arm64). */
const CFT_PLATFORM_BY_OS: Partial<Record<NodeJS.Platform, (arch: string) => string | undefined>> = {
  darwin: (arch) => (arch === "arm64" ? "mac-arm64" : "mac-x64"),
  linux: (arch) => (arch === "x64" ? "linux64" : undefined),
  win32: (arch) => (arch === "ia32" ? "win32" : "win64"),
};

export function cftPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  return CFT_PLATFORM_BY_OS[platform]?.(arch);
}

/** The executable inside an unpacked Chrome for Testing zip. */
export function executableInArchive(kind: InstallableBrowser, plat: string): string {
  if (kind === "headless-shell") {
    return join(
      `chrome-headless-shell-${plat}`,
      plat.startsWith("win") ? "chrome-headless-shell.exe" : "chrome-headless-shell",
    );
  }
  if (plat.startsWith("mac")) {
    return join(
      `chrome-${plat}`,
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
  }
  return join(`chrome-${plat}`, plat.startsWith("win") ? "chrome.exe" : "chrome");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readCacheEntries(root: string): readonly string[] | undefined {
  try {
    return readdirSync(root);
  } catch {
    return undefined;
  }
}

function versionParts(directory: string, kind: InstallableBrowser): readonly number[] | undefined {
  const parts = directory.slice(kind.length + 1).split(".");
  return parts.every((part) => /^\d+$/.test(part)) ? parts.map(Number) : undefined;
}

/** Newest installed build of `kind` in spana's cache. */
export function findSpanaInstalledBrowser(kind: InstallableBrowser): string | undefined {
  const plat = cftPlatform();
  const root = spanaBrowsersDir();
  if (!plat) return undefined;
  const entries = readCacheEntries(root);
  if (!entries) return undefined;
  const versions = entries
    .filter((d) => d.startsWith(`${kind}-`))
    .map((d) => ({ d, v: versionParts(d, kind) }))
    .filter((x): x is { d: string; v: readonly number[] } => x.v !== undefined)
    .toSorted((a, b) => {
      for (let i = 0; i < Math.max(a.v.length, b.v.length); i++) {
        const diff = (b.v[i] ?? 0) - (a.v[i] ?? 0);
        if (diff) return diff;
      }
      if (a.d === b.d) return 0;
      return a.d < b.d ? 1 : -1;
    });
  for (const { d } of versions) {
    const exe = join(root, d, executableInArchive(kind, plat));
    if (isFile(exe)) return exe;
  }
  return undefined;
}
