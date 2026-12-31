import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  cftPlatform,
  executableInArchive,
  findSpanaInstalledBrowser,
  spanaBrowsersDir,
  type InstallableBrowser,
} from "./installed-browsers.js";

describe("installed browser cache", () => {
  let dir: string;
  const saved = process.env["SPANA_BROWSERS_PATH"];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-installed-browsers-test-"));
    process.env["SPANA_BROWSERS_PATH"] = dir;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = saved;
  });

  function installFake(kind: InstallableBrowser, version: string, asDirectory = false): string {
    const plat = cftPlatform();
    if (!plat) throw new Error("test requires a supported Chrome for Testing platform");
    const exe = join(dir, `${kind}-${version}`, executableInArchive(kind, plat));
    mkdirSync(join(exe, ".."), { recursive: true });
    if (asDirectory) mkdirSync(exe, { recursive: true });
    else writeFileSync(exe, "browser");
    return exe;
  }

  test("honors the explicit cache root exactly", () => {
    expect(spanaBrowsersDir()).toBe(dir);
  });

  test("uses XDG cache roots on Linux when no explicit cache root is set", () => {
    if (process.platform !== "linux") return;
    const savedXdg = process.env["XDG_CACHE_HOME"];
    delete process.env["SPANA_BROWSERS_PATH"];
    try {
      process.env["XDG_CACHE_HOME"] = join(dir, "xdg");
      expect(spanaBrowsersDir()).toBe(join(dir, "xdg", "spana", "browsers"));
      delete process.env["XDG_CACHE_HOME"];
      expect(spanaBrowsersDir()).toBe(join(homedir(), ".cache", "spana", "browsers"));
    } finally {
      process.env["SPANA_BROWSERS_PATH"] = dir;
      if (savedXdg === undefined) delete process.env["XDG_CACHE_HOME"];
      else process.env["XDG_CACHE_HOME"] = savedXdg;
    }
  });

  test("maps supported operating systems and architectures to Chrome for Testing platforms", () => {
    expect(cftPlatform("linux", "x64")).toBe("linux64");
    expect(cftPlatform("linux", "arm64")).toBeUndefined();
    expect(cftPlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(cftPlatform("darwin", "x64")).toBe("mac-x64");
    expect(cftPlatform("win32", "ia32")).toBe("win32");
    expect(cftPlatform("win32", "x64")).toBe("win64");
    expect(cftPlatform("freebsd", "x64")).toBeUndefined();
  });

  test("describes exact archive executable layouts", () => {
    expect(executableInArchive("chrome", "linux64")).toBe(join("chrome-linux64", "chrome"));
    expect(executableInArchive("chrome", "win64")).toBe(join("chrome-win64", "chrome.exe"));
    expect(executableInArchive("chrome", "mac-arm64")).toBe(
      join(
        "chrome-mac-arm64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ),
    );
    expect(executableInArchive("headless-shell", "linux64")).toBe(
      join("chrome-headless-shell-linux64", "chrome-headless-shell"),
    );
    expect(executableInArchive("headless-shell", "win64")).toBe(
      join("chrome-headless-shell-win64", "chrome-headless-shell.exe"),
    );
  });

  test("chooses the newest numeric version rather than lexicographic or malformed names", () => {
    installFake("chrome", "99.0.0.0");
    const newest = installFake("chrome", "100.0.0.0");
    installFake("chrome", "1e3.0.0.0");
    installFake("chrome", "1000.0.0.");
    installFake("chrome", ".1001");
    expect(findSpanaInstalledBrowser("chrome")).toBe(newest);
  });

  test("breaks numerically equal version ties deterministically and keeps browser kinds isolated", () => {
    installFake("chrome", "100.0");
    installFake("chrome", "100");
    const chrome = installFake("chrome", "100.0.0.0");
    installFake("headless-shell", "101.0.0.0");
    expect(findSpanaInstalledBrowser("chrome")).toBe(chrome);
    expect(findSpanaInstalledBrowser("headless-shell")).toContain("headless-shell-101.0.0.0");
  });

  test("skips directory executables and falls back to the newest regular file", () => {
    const older = installFake("chrome", "99.0.0.0");
    installFake("chrome", "100.0.0.0", true);
    expect(findSpanaInstalledBrowser("chrome")).toBe(older);
  });

  test("a missing or corrupt cache root resolves no browser", () => {
    rmSync(dir, { recursive: true, force: true });
    expect(findSpanaInstalledBrowser("chrome")).toBeUndefined();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cache-file"), "not a directory");
    process.env["SPANA_BROWSERS_PATH"] = join(dir, "cache-file");
    expect(findSpanaInstalledBrowser("chrome")).toBeUndefined();
  });
});
