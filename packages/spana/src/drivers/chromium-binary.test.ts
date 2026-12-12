import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findPlaywrightCachedChromium,
  findPlaywrightCachedHeadlessShell,
  playwrightCoreRevision,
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
    expect(resolveChromiumBinary({ extensions: ["./ext"] }).kind).toBe("chrome");
    expect(resolveChromiumBinary({ gpu: "hardware" }).kind).toBe("chrome");
    expect(resolveChromiumBinary({ channel: "chrome" }).kind).toBe("chrome");
    expect(resolveChromiumBinary({ chromiumBinary: "chrome" })).toMatchObject({
      kind: "chrome",
      executablePath: chrome,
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
    expect(isHeadlessShellPath("/c/chrome-linux64/chrome")).toBe(false);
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
  });
});
