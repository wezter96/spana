/**
 * `spana install`: download Chrome for Testing and chrome-headless-shell from Google's public
 * Chrome for Testing endpoints into spana's own browser cache, so Direct CDP runs need neither
 * `playwright-core` nor `npx playwright install`.
 *
 * Cache: `SPANA_BROWSERS_PATH`, else `~/Library/Caches/spana/browsers` (macOS),
 * `$XDG_CACHE_HOME/spana/browsers` or `~/.cache/spana/browsers` (Linux),
 * `%LOCALAPPDATA%\spana\browsers` (Windows). Each build lives in `<kind>-<version>/`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { asOptString, isRecord } from "../core/type-guards.js";

export type InstallableBrowser = "chrome" | "headless-shell";

const CFT_VERSIONS_URL =
  "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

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
export function cftPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (platform === "linux") return arch === "x64" ? "linux64" : undefined;
  if (platform === "win32") return arch === "ia32" ? "win32" : "win64";
  return undefined;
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

/** Newest installed build of `kind` in spana's cache. */
export function findSpanaInstalledBrowser(kind: InstallableBrowser): string | undefined {
  const plat = cftPlatform();
  const root = spanaBrowsersDir();
  if (!plat || !existsSync(root)) return undefined;
  const versions = readdirSync(root)
    .filter((d) => d.startsWith(`${kind}-`))
    .map((d) => ({
      d,
      v: d
        .slice(kind.length + 1)
        .split(".")
        .map(Number),
    }))
    .filter((x) => x.v.every(Number.isFinite))
    .toSorted((a, b) => {
      for (let i = 0; i < Math.max(a.v.length, b.v.length); i++) {
        const diff = (b.v[i] ?? 0) - (a.v[i] ?? 0);
        if (diff) return diff;
      }
      return 0;
    });
  for (const { d } of versions) {
    const exe = join(root, d, executableInArchive(kind, plat));
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

function unzip(zipPath: string, into: string): void {
  if (process.platform === "win32") {
    execFileSync("powershell", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${into}' -Force`,
    ]);
  } else {
    execFileSync("unzip", ["-q", "-o", zipPath, "-d", into]);
  }
}

/**
 * Debian/Ubuntu packages Chrome for Testing needs on a bare Linux image (from `ldd` on
 * node:22-bookworm and ubuntu:24.04, plus fonts). Each entry lists names newest first: Ubuntu 24.04 renamed
 * several to a `t64` suffix.
 */
const LINUX_DEPS_COMMON = [
  ["libnss3"],
  ["libnspr4"],
  ["libatk1.0-0t64", "libatk1.0-0"],
  ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"],
  ["libatspi2.0-0t64", "libatspi2.0-0"],
  ["libdbus-1-3"],
  ["libgbm1"],
  ["libxkbcommon0"],
  ["libxcomposite1"],
  ["libxdamage1"],
  ["libxfixes3"],
  ["libxrandr2"],
  ["libasound2t64", "libasound2"],
  ["libx11-6"],
  ["libxext6"],
  ["libxcb1"],
  ["libexpat1"],
  ["libglib2.0-0t64", "libglib2.0-0"],
  // Loaded at run time (not seen by ldd): without fonts a page load crashes on a bare image.
  ["fontconfig"],
  ["libfreetype6"],
  ["fonts-liberation"],
];
export const LINUX_DEPS: Record<InstallableBrowser, string[][]> = {
  "headless-shell": LINUX_DEPS_COMMON,
  chrome: [
    ...LINUX_DEPS_COMMON,
    ["libcups2t64", "libcups2"],
    ["libdrm2"],
    ["libpango-1.0-0"],
    ["libcairo2"],
    ["libgtk-3-0t64", "libgtk-3-0"],
    ["libxshmfence1"],
    ["fonts-liberation"],
  ],
};

/**
 * `spana install --with-deps`: apt-get the system libraries for `kinds` (Linux, Debian/Ubuntu).
 * Runs through sudo when not root. A no-op on macOS and Windows.
 */
export function installLinuxDeps(
  kinds: readonly InstallableBrowser[],
  opts: {
    log?: (m: string) => void;
    run?: (cmd: string, args: string[]) => { status: number | null };
    /** Every package name apt knows (default: `apt-cache pkgnames`). */
    knownPackages?: () => Iterable<string>;
  } = {},
): void {
  if (process.platform !== "linux") return;
  const log = opts.log ?? (() => {});
  const run =
    opts.run ??
    ((cmd: string, args: string[]) =>
      spawnSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] }));
  const quiet = (cmd: string, args: string[]) =>
    spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
  if (!quiet("sh", ["-c", "command -v apt-get"])) {
    throw new Error(
      "--with-deps supports Debian/Ubuntu (apt-get) only. Install the libraries Chrome needs with your package manager.",
    );
  }
  const sudo = process.getuid?.() === 0 ? [] : ["sudo"];
  const exec = (args: string[]) => {
    const [cmd, ...rest] = [...sudo, ...args];
    if (!cmd) throw new Error("Empty command");
    const r = run(cmd, rest);
    if (r.status !== 0) throw new Error(`${[cmd, ...rest].join(" ")} failed (exit ${r.status})`);
  };
  exec(["apt-get", "update"]);
  // One call for every name apt knows (30 `apt-cache show` calls took ~10 s on a slow host).
  const known = new Set(
    opts.knownPackages?.() ??
      (
        spawnSync("apt-cache", ["pkgnames"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
          .stdout ?? ""
      )
        .split("\n")
        .filter(Boolean),
  );
  const wanted = new Set<string>();
  for (const kind of kinds) {
    for (const names of LINUX_DEPS[kind]) {
      const pkg = names.find((n) => known.has(n)) ?? names.at(-1);
      if (pkg) wanted.add(pkg);
    }
  }
  log(`Installing ${wanted.size} system packages for Chrome…`);
  exec(["apt-get", "install", "-y", "--no-install-recommends", ...wanted]);
}

export interface InstallResult {
  kind: InstallableBrowser;
  version: string;
  executablePath: string;
  alreadyInstalled: boolean;
}

/**
 * Install the current Stable `kind` from Chrome for Testing. A build that is already in the
 * cache is not downloaded again. The download goes to a temp dir and is moved into place only
 * when it unpacked fully, so an interrupted install leaves nothing half-written behind.
 */
export async function installBrowser(
  kind: InstallableBrowser,
  opts: { fetchFn?: typeof fetch; log?: (m: string) => void } = {},
): Promise<InstallResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? (() => {});
  const plat = cftPlatform();
  if (!plat) {
    throw new Error(
      `Chrome for Testing has no ${kind} build for ${process.platform}-${process.arch}. Install Chromium from your OS packages and set execution.web.executablePath.`,
    );
  }
  const res = await fetchFn(CFT_VERSIONS_URL);
  if (!res.ok) throw new Error(`Chrome for Testing version list: HTTP ${res.status}`);
  const rawList: unknown = await res.json();
  const channels =
    isRecord(rawList) && isRecord(rawList["channels"]) ? rawList["channels"] : undefined;
  const rawStable = channels && isRecord(channels["Stable"]) ? channels["Stable"] : undefined;
  const stableVersion = rawStable ? asOptString(rawStable["version"]) : undefined;
  const key = kind === "chrome" ? "chrome" : "chrome-headless-shell";
  const downloads =
    rawStable && isRecord(rawStable["downloads"]) ? rawStable["downloads"][key] : undefined;
  let url: string | undefined;
  if (Array.isArray(downloads)) {
    for (const d of downloads) {
      if (isRecord(d) && d["platform"] === plat) {
        url = asOptString(d["url"]);
        break;
      }
    }
  }
  if (!stableVersion || !url) {
    throw new Error(`Chrome for Testing lists no Stable ${key} for ${plat}`);
  }
  const stable = { version: stableVersion };
  // Only Google's Chrome for Testing bucket is trusted for the archive (the list has no checksums).
  const parsed = new URL(url);
  if (
    parsed.origin !== "https://storage.googleapis.com" ||
    !parsed.pathname.startsWith("/chrome-for-testing-public/")
  ) {
    throw new Error(`Unexpected Chrome for Testing download host: ${url}`);
  }
  // The version becomes a folder name that is deleted and replaced, so it must be plain numbers.
  if (!/^\d+(\.\d+){0,3}$/.test(stable.version)) {
    throw new Error(`Unexpected Chrome for Testing version: ${stable.version}`);
  }

  const root = spanaBrowsersDir();
  const target = join(root, `${kind}-${stable.version}`);
  const exe = join(target, executableInArchive(kind, plat));
  if (existsSync(exe)) {
    return { kind, version: stable.version, executablePath: exe, alreadyInstalled: true };
  }

  log(`Downloading ${key} ${stable.version} (${plat})…`);
  const zip = await fetchFn(url);
  if (!zip.ok) throw new Error(`${key} download: HTTP ${zip.status}`);
  // Unpacked inside the cache folder, so the final rename stays on one volume.
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".install-"));
  try {
    const zipPath = join(work, "browser.zip");
    writeFileSync(zipPath, Buffer.from(await zip.arrayBuffer()));
    const unpacked = join(work, "unpacked");
    mkdirSync(unpacked);
    unzip(zipPath, unpacked);
    if (!existsSync(join(unpacked, executableInArchive(kind, plat)))) {
      throw new Error(`${key} archive did not contain ${executableInArchive(kind, plat)}`);
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(unpacked, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  log(`Installed ${key} ${stable.version} → ${target}`);
  return { kind, version: stable.version, executablePath: exe, alreadyInstalled: false };
}
