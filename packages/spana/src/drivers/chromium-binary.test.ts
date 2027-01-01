import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findPlaywrightCachedChromium,
  findPlaywrightCachedHeadlessShell,
  playwrightCacheRootsForPlatform,
  playwrightChromiumExecutableCandidates,
  playwrightCoreRevision,
  playwrightHeadlessShellExecutableCandidates,
  isHeadlessShellPath,
  resetChromiumBinaryWarnings,
  resolveChromiumBinary,
} from "./chromium-binary.js";
import { buildDirectChromiumLaunchArgs } from "./cdp-browser.js";
import { resolvePlaywrightChromiumLaunch } from "./playwright.js";

const ENV_KEYS = [
  "PLAYWRIGHT_BROWSERS_PATH",
  "XDG_CACHE_HOME",
  "HOME",
  "LOCALAPPDATA",
  "SPANA_HEADLESS_SHELL_PATH",
  "SPANA_BROWSERS_PATH",
  "INIT_CWD",
] as const;

const shellRelByPlatform: Record<string, string> = {
  darwin: "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  linux: "chrome-headless-shell-linux64/chrome-headless-shell",
};
const shellRel =
  shellRelByPlatform[process.platform] ?? "chrome-headless-shell-win64/chrome-headless-shell.exe";
const chromeRelByPlatform: Record<string, string> = {
  darwin: "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  linux: "chrome-linux64/chrome",
};
const chromeRel = chromeRelByPlatform[process.platform] ?? "chrome-win64/chrome.exe";

let cache: string;
let saved: Record<string, string | undefined>;

function touch(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  return path;
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  cache = mkdtempSync(join(tmpdir(), "spana-chromium-binary-"));
  // Point every cache root at empty dirs so the host's real Playwright cache is never seen.
  const empty = join(cache, "empty");
  mkdirSync(empty);
  process.env["PLAYWRIGHT_BROWSERS_PATH"] = join(cache, "pw");
  process.env["XDG_CACHE_HOME"] = empty;
  process.env["HOME"] = empty;
  process.env["LOCALAPPDATA"] = empty;
  delete process.env["SPANA_HEADLESS_SHELL_PATH"];
  // An empty spana cache, so a real `spana install` on this machine does not leak in.
  process.env["SPANA_BROWSERS_PATH"] = join(cache, "spana");
  resetChromiumBinaryWarnings();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(cache, { recursive: true, force: true });
});

const pinnedRev = playwrightCoreRevision("chromium-headless-shell");

const pinnedChromeRev = playwrightCoreRevision("chromium");

describe("cross-platform Playwright cache contracts", () => {
  test("uses the platform-default cache root and each platform's documented env override", () => {
    expect(playwrightCacheRootsForPlatform("linux", {}, "/home/u", "/work")).toEqual([
      "/home/u/.cache/ms-playwright",
    ]);
    expect(
      playwrightCacheRootsForPlatform("linux", { XDG_CACHE_HOME: "/xdg" }, "/home/u", "/work"),
    ).toEqual(["/xdg/ms-playwright"]);
    expect(playwrightCacheRootsForPlatform("darwin", {}, "/Users/u", "/work")).toEqual([
      "/Users/u/Library/Caches/ms-playwright",
    ]);
    expect(playwrightCacheRootsForPlatform("win32", {}, "C:\\Users\\u", "C:\\work")).toEqual([
      "C:\\Users\\u\\AppData\\Local\\ms-playwright",
    ]);
    expect(
      playwrightCacheRootsForPlatform(
        "win32",
        { LOCALAPPDATA: "D:\\AppData" },
        "C:\\Users\\u",
        "C:\\work",
      ),
    ).toEqual(["D:\\AppData\\ms-playwright"]);
    expect(playwrightCacheRootsForPlatform("freebsd", {}, "/home/u", "/work")).toEqual([]);
  });

  test("keeps every supported Chromium executable layout", () => {
    expect(playwrightChromiumExecutableCandidates("darwin")).toEqual([
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ]);
    expect(playwrightChromiumExecutableCandidates("linux", "x64")).toEqual([
      "chrome-linux64/chrome",
      "chrome-linux/chrome",
    ]);
    expect(playwrightChromiumExecutableCandidates("linux", "arm64")).toEqual([
      "chrome-linux-arm64/chrome",
      "chrome-linux/chrome",
    ]);
    expect(playwrightChromiumExecutableCandidates("win32")).toEqual([
      "chrome-win64/chrome.exe",
      "chrome-win/chrome.exe",
    ]);
    expect(playwrightHeadlessShellExecutableCandidates("darwin")).toEqual([
      "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chrome-headless-shell-mac-x64/chrome-headless-shell",
      "chrome-mac/headless_shell",
    ]);
    expect(playwrightHeadlessShellExecutableCandidates("linux", "x64")).toEqual([
      "chrome-headless-shell-linux64/chrome-headless-shell",
      "chrome-linux/headless_shell",
    ]);
    expect(playwrightHeadlessShellExecutableCandidates("linux", "arm64")).toEqual([
      "chrome-headless-shell-linux-arm64/chrome-headless-shell",
      "chrome-linux/headless_shell",
    ]);
    expect(playwrightHeadlessShellExecutableCandidates("win32")).toEqual([
      "chrome-headless-shell-win64/chrome-headless-shell.exe",
      "chrome-win/headless_shell.exe",
    ]);
  });
});

describe("3.39 Playwright cache revision", () => {
  // 0.28: collie's renderer crashed mid-run on shell 1248 (Chrome 156, playwright-core 1.64's
  // revision) and never on the newer 1255 in the same cache, so a shell spana picks itself is the
  // newest one again, as before 0.27.
  test.skipIf(!pinnedRev)(
    "a newer cached shell beats the installed playwright-core's revision",
    () => {
      touch(join(cache, "pw", `chromium_headless_shell-${pinnedRev}`, shellRel));
      const newer = touch(
        join(cache, "pw", `chromium_headless_shell-${Number(pinnedRev) + 100}`, shellRel),
      );
      expect(findPlaywrightCachedHeadlessShell()).toBe(newer);
    },
  );

  test.skipIf(!pinnedChromeRev)(
    "full Chromium keeps the installed playwright-core's revision",
    () => {
      const own = touch(join(cache, "pw", `chromium-${pinnedChromeRev}`, chromeRel));
      touch(join(cache, "pw", `chromium-${Number(pinnedChromeRev) + 100}`, chromeRel));
      expect(findPlaywrightCachedChromium()).toBe(own);
    },
  );

  test("relative PLAYWRIGHT_BROWSERS_PATH resolves against INIT_CWD like Playwright", () => {
    const project = join(cache, "relative-proj");
    const exe = touch(join(project, "pwcache", "chromium_headless_shell-1301", shellRel));
    process.env["PLAYWRIGHT_BROWSERS_PATH"] = "pwcache";
    process.env["INIT_CWD"] = project;
    expect(findPlaywrightCachedHeadlessShell()).toBe(exe);
  });

  test("corrupt executable directories do not shadow valid cached binaries", () => {
    const valid = touch(join(cache, "pw", "chromium_headless_shell-1200", shellRel));
    mkdirSync(join(cache, "pw", "chromium_headless_shell-1255", shellRel), { recursive: true });
    expect(findPlaywrightCachedHeadlessShell()).toBe(valid);
  });

  test("a corrupt SPANA_HEADLESS_SHELL_PATH directory falls through to valid caches", () => {
    const valid = touch(join(cache, "pw", "chromium_headless_shell-1200", shellRel));
    const corrupt = join(cache, "corrupt-shell");
    mkdirSync(corrupt);
    process.env["SPANA_HEADLESS_SHELL_PATH"] = corrupt;
    expect(resolveChromiumBinary({})).toEqual({ kind: "headless-shell", executablePath: valid });
  });

  test("PLAYWRIGHT_BROWSERS_PATH=0 uses only the first resolved Playwright installation", () => {
    const first = join(cache, "first-proj");
    const second = join(cache, "second-proj");
    for (const project of [first, second]) {
      mkdirSync(join(project, "node_modules", "playwright-core"), { recursive: true });
      writeFileSync(join(project, "package.json"), "{}");
      writeFileSync(join(project, "node_modules", "playwright-core", "package.json"), "{}");
    }
    process.env["PLAYWRIGHT_BROWSERS_PATH"] = "0";
    expect(
      playwrightCacheRootsForPlatform("linux", process.env, join(cache, "home"), cache, [
        join(first, "package.json"),
        join(second, "package.json"),
      ]),
    ).toEqual([join(realpathSync(first), "node_modules", "playwright-core", ".local-browsers")]);
  });

  test("reads the revision from a playwright-core install", () => {
    const pkgDir = join(cache, "proj", "node_modules", "playwright-core");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "playwright-core" }));
    writeFileSync(
      join(pkgDir, "browsers.json"),
      JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "1199" }] }),
    );
    expect(
      playwrightCoreRevision("chromium-headless-shell", [join(cache, "proj", "package.json")]),
    ).toBe("1199");
    expect(
      playwrightCoreRevision("chromium", [join(cache, "proj", "package.json")]),
    ).toBeUndefined();
  });
});

describe("resolveChromiumBinary", () => {
  test("picks the newest cached headless shell for a headless run", () => {
    touch(join(cache, "pw", "chromium_headless_shell-1200", shellRel));
    const newest = touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    touch(join(cache, "pw", "chromium-1255", chromeRel));
    expect(findPlaywrightCachedHeadlessShell()).toBe(newest);
    expect(resolveChromiumBinary({ headless: true })).toEqual({
      kind: "headless-shell",
      executablePath: newest,
    });
  });

  test("SPANA_HEADLESS_SHELL_PATH wins over the cache", () => {
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    const pinned = touch(join(cache, "custom", "shell"));
    process.env["SPANA_HEADLESS_SHELL_PATH"] = pinned;
    expect(resolveChromiumBinary({})).toEqual({ kind: "headless-shell", executablePath: pinned });
  });

  test("keeps full Chrome for headed runs, extensions, hardware GPU, channel and chromiumBinary: chrome", () => {
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    const chrome = touch(join(cache, "pw", "chromium-1255", chromeRel));
    expect(resolveChromiumBinary({ headless: false })).toMatchObject({
      kind: "chrome",
      executablePath: chrome,
      reason: "headed mode",
    });
    expect(resolveChromiumBinary({ extensions: [] }).kind).toBe("headless-shell");
    expect(resolveChromiumBinary({ extensions: ["./ext"] })).toMatchObject({
      kind: "chrome",
      reason: "browser extensions",
    });
    expect(resolveChromiumBinary({ gpu: "hardware" })).toMatchObject({
      kind: "chrome",
      reason: 'gpu: "hardware"',
    });
    expect(resolveChromiumBinary({ channel: "chrome" })).toEqual({
      kind: "chrome",
      reason: 'channel: "chrome"',
    });
    expect(resolveChromiumBinary({ chromiumBinary: "chrome" })).toMatchObject({
      kind: "chrome",
      executablePath: chrome,
      reason: 'chromiumBinary: "chrome"',
    });
    // SwiftShader / WebGPU work in the shell, so they keep it.
    expect(resolveChromiumBinary({ gpu: "swiftshader" }).kind).toBe("headless-shell");
  });

  test("an explicit executablePath always wins", () => {
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    expect(resolveChromiumBinary({ executablePath: "/opt/chrome", headless: false })).toEqual({
      kind: "explicit",
      executablePath: "/opt/chrome",
    });
  });

  test("falls back to full Chrome with one warning when the shell is missing", () => {
    const chrome = touch(join(cache, "pw", "chromium-1255", chromeRel));
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(resolveChromiumBinary({}, warn)).toMatchObject({
      kind: "chrome",
      executablePath: chrome,
      reason: "chrome-headless-shell not installed",
    });
    resolveChromiumBinary({}, warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("npx spana install headless-shell");
  });

  test('chromiumBinary: "headless-shell" errors instead of falling back', () => {
    expect(() => resolveChromiumBinary({ chromiumBinary: "headless-shell" })).toThrow(
      /chrome-headless-shell not found/,
    );
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    expect(() =>
      resolveChromiumBinary({ chromiumBinary: "headless-shell", headless: false }),
    ).toThrow(/headed mode needs full Chrome/);
  });
});

describe("resolvePlaywrightChromiumLaunch", () => {
  test("leaves Playwright's own headless shell default alone", () => {
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    expect(resolvePlaywrightChromiumLaunch({ headless: true })).toEqual({});
  });

  test('pins full Chromium via channel "chromium" for chromiumBinary: chrome or a missing shell', () => {
    touch(join(cache, "pw", "chromium_headless_shell-1255", shellRel));
    expect(resolvePlaywrightChromiumLaunch({ chromiumBinary: "chrome" })).toEqual({
      channel: "chromium",
    });
    rmSync(join(cache, "pw"), { recursive: true, force: true });
    expect(resolvePlaywrightChromiumLaunch({})).toEqual({ channel: "chromium" });
  });

  test("passes explicit channel/executablePath and non-Chromium browsers through", () => {
    expect(resolvePlaywrightChromiumLaunch({ channel: "msedge" })).toEqual({ channel: "msedge" });
    expect(resolvePlaywrightChromiumLaunch({ executablePath: "/x" })).toEqual({
      executablePath: "/x",
    });
    expect(resolvePlaywrightChromiumLaunch({ browser: "firefox" })).toEqual({});
    expect(resolvePlaywrightChromiumLaunch({ headless: false })).toEqual({});
  });
});

describe("headless shell launch args", () => {
  test("the shell gets strict site isolation so cross-site iframes are OOPIFs as in Chrome", () => {
    expect(isHeadlessShellPath("/c/chrome-headless-shell-linux64/chrome-headless-shell")).toBe(
      true,
    );
    expect(isHeadlessShellPath("C:\\x\\chrome-headless-shell.exe")).toBe(true);
    expect(isHeadlessShellPath("/c/chrome-linux/headless_shell")).toBe(true);
    expect(isHeadlessShellPath("/c/headless-shell-evil")).toBe(false);
    expect(isHeadlessShellPath("/c/chrome-linux64/chrome")).toBe(false);
    expect(isHeadlessShellPath("/c/custom-headless-shell")).toBe(true);
    expect(isHeadlessShellPath("/c/notheadless-shell")).toBe(true);
    expect(isHeadlessShellPath("notheadless-shell")).toBe(true);
    const shell = buildDirectChromiumLaunchArgs({ userDataDir: "/tmp/x", headlessShell: true });
    expect(shell).toContain("--site-per-process");
    expect(buildDirectChromiumLaunchArgs({ userDataDir: "/tmp/x" })).not.toContain(
      "--site-per-process",
    );
    const optOut = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/x",
      headlessShell: true,
      args: ["--disable-site-isolation-trials"],
    });
    expect(optOut).not.toContain("--site-per-process");
    const explicitValueOptOut = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/x",
      headlessShell: true,
      args: ["--disable-site-isolation-trials=1"],
    });
    expect(explicitValueOptOut).not.toContain("--site-per-process");
    const lookalike = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/x",
      headlessShell: true,
      args: ["--disable-site-isolation-trialsx"],
    });
    expect(lookalike).toContain("--site-per-process");
    const suffixedLookalike = buildDirectChromiumLaunchArgs({
      userDataDir: "/tmp/x",
      headlessShell: true,
      args: ["x--disable-site-isolation-trials="],
    });
    expect(suffixedLookalike).toContain("--site-per-process");
  });
});
