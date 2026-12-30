import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  applyExtensionChromeArgs,
  getLoadedExtensions,
  resolveBrowserExtensions,
} from "./browser-extensions.js";
import {
  cftPlatform,
  executableInArchive,
  findSpanaInstalledBrowser,
  spanaBrowsersDir,
} from "./installed-browsers.js";
import {
  buildIOSLaunchConfiguration,
  deviceStateToAppiumCapabilities,
  hasLaunchDeviceState,
  isPlainLaunch,
  mergeLaunchOptions,
} from "./launch-options.js";

const originalBrowsersPath = process.env["SPANA_BROWSERS_PATH"];

afterEach(() => {
  if (originalBrowsersPath === undefined) {
    delete process.env["SPANA_BROWSERS_PATH"];
  } else {
    process.env["SPANA_BROWSERS_PATH"] = originalBrowsersPath;
  }
});

describe("launch option contracts", () => {
  test("merges launch arguments and device state shallowly by key", () => {
    expect(
      mergeLaunchOptions(
        {
          clearState: true,
          launchArguments: { nested: { old: true }, keep: "base" },
          deviceState: { language: "en", timeZone: "UTC" },
        },
        {
          deepLink: "app://home",
          launchArguments: { nested: { new: true } },
          deviceState: { locale: "en-US" },
        },
      ),
    ).toEqual({
      clearState: true,
      deepLink: "app://home",
      launchArguments: { nested: { new: true }, keep: "base" },
      deviceState: { language: "en", timeZone: "UTC", locale: "en-US" },
    });
    expect(mergeLaunchOptions(undefined, undefined)).toBeUndefined();
  });

  test("detects plain launches and meaningful device state exactly", () => {
    expect(isPlainLaunch(undefined)).toBe(true);
    expect(isPlainLaunch({})).toBe(true);
    expect(isPlainLaunch({ launchArguments: {} })).toBe(true);
    expect(isPlainLaunch({ clearState: true })).toBe(false);
    expect(isPlainLaunch({ deviceState: { timeZone: "UTC" } })).toBe(false);
    expect(hasLaunchDeviceState({})).toBe(false);
    expect(hasLaunchDeviceState({ locale: "sv" })).toBe(true);
  });

  test("maps Android device state to exact Appium capabilities", () => {
    expect(
      deviceStateToAppiumCapabilities("android", { locale: "sv-SE", timeZone: "Europe/Stockholm" }),
    ).toEqual({
      "appium:language": "sv",
      "appium:locale": "SE",
      "appium:timeZone": "Europe/Stockholm",
    });
    expect(deviceStateToAppiumCapabilities("android", undefined)).toEqual({});
  });

  test("rejects incomplete Android language/locale pairs", async () => {
    expect(
      await rejectionOf(
        Promise.resolve().then(() => deviceStateToAppiumCapabilities("android", { locale: "SE" })),
      ),
    ).toBe("Appium Android deviceState requires both language and locale when either is provided.");
    expect(
      await rejectionOf(
        Promise.resolve().then(() =>
          deviceStateToAppiumCapabilities("android", { language: "sv" }),
        ),
      ),
    ).toBe("Appium Android deviceState requires both language and locale when either is provided.");
  });

  test("normalizes iOS locales without duplicating language-only locales", () => {
    expect(deviceStateToAppiumCapabilities("ios", { locale: "sv-SE" })).toEqual({
      "appium:language": "sv",
      "appium:locale": "sv_SE",
    });
    expect(deviceStateToAppiumCapabilities("ios", { locale: "sv" })).toEqual({
      "appium:locale": "sv",
    });
    expect(deviceStateToAppiumCapabilities("ios", { language: "sv", locale: "sv" })).toEqual({
      "appium:language": "sv",
      "appium:locale": "sv",
    });
    expect(deviceStateToAppiumCapabilities("ios", { language: "sv", locale: "SE" })).toEqual({
      "appium:language": "sv",
      "appium:locale": "sv_SE",
    });
    expect(deviceStateToAppiumCapabilities("ios", { timeZone: "UTC" })).toEqual({
      "appium:appTimeZone": "UTC",
    });
  });

  test("builds exact iOS launch arguments and environment", () => {
    expect(
      buildIOSLaunchConfiguration({
        deviceState: { locale: "sv-SE", timeZone: "Europe/Stockholm" },
        launchArguments: {
          plain: "yes",
          count: 2,
          enabled: false,
          nested: { a: [1] },
        },
      }),
    ).toEqual({
      arguments: [
        "-AppleLanguages",
        "(sv)",
        "-AppleLocale",
        "sv_SE",
        "-plain",
        "yes",
        "-count",
        "2",
        "-enabled",
        "false",
        "-nested",
        '{"a":[1]}',
      ],
      environment: { TZ: "Europe/Stockholm" },
    });
    expect(buildIOSLaunchConfiguration(undefined)).toBeUndefined();
    expect(buildIOSLaunchConfiguration({})).toBeUndefined();
  });
});

describe("browser extension contracts", () => {
  test("resolves exact extension metadata and strips conflicting Chrome flags", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-extension-test-"));
    try {
      const extension = join(root, "ext");
      mkdirSync(extension);
      writeFileSync(
        join(extension, "manifest.json"),
        JSON.stringify({
          manifest_version: 3,
          name: "Test Extension",
          version: "1.2.3",
          action: { default_popup: "popup.html" },
        }),
      );

      expect(resolveBrowserExtensions(["ext"], root)).toEqual([
        {
          path: extension,
          name: "Test Extension",
          version: "1.2.3",
          manifestVersion: 3,
          defaultPopup: "popup.html",
        },
      ]);
      expect(
        applyExtensionChromeArgs(
          [
            "--headless",
            "--disable-extensions",
            "--disable-extensions-except=old",
            "--load-extension=old",
          ],
          [extension],
        ),
      ).toEqual([
        "--headless",
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects missing extension directories and manifests with exact paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "spana-extension-test-"));
    try {
      const missing = join(root, "missing");
      expect(
        await rejectionOf(
          Promise.resolve().then(() => resolveBrowserExtensions(["missing"], root)),
        ),
      ).toBe(`Browser extension directory not found: ${missing}`);
      mkdirSync(missing);
      expect(
        await rejectionOf(
          Promise.resolve().then(() => resolveBrowserExtensions(["missing"], root)),
        ),
      ).toBe(`Browser extension at ${missing} is missing manifest.json`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extracts only extension targets with exact target metadata", async () => {
    const loaded = await getLoadedExtensions({
      send: async <T = Record<string, unknown>>() =>
        uncheckedCast<T>({
          targetInfos: [
            {
              targetId: "target-1",
              type: "service_worker",
              url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js",
              title: "Worker",
            },
            { targetId: "target-2", type: "page", url: "https://example.test/" },
            { targetId: "target-3", type: "page", url: "chrome-extension://not-an-extension-id/x" },
          ],
        }),
    });
    expect(loaded).toEqual([
      {
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
        targetId: "target-1",
        type: "service_worker",
        url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/background.js",
        title: "Worker",
      },
    ]);
  });
});

describe("installed browser cache contracts", () => {
  test("maps Chrome for Testing platforms and archive executable paths exactly", () => {
    expect(cftPlatform("linux", "x64")).toBe("linux64");
    expect(cftPlatform("linux", "arm64")).toBeUndefined();
    expect(cftPlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(cftPlatform("win32", "ia32")).toBe("win32");
    expect(executableInArchive("headless-shell", "linux64")).toBe(
      join("chrome-headless-shell-linux64", "chrome-headless-shell"),
    );
    expect(executableInArchive("chrome", "win64")).toBe(join("chrome-win64", "chrome.exe"));
  });

  test("chooses the newest numerically versioned complete browser install", () => {
    const root = mkdtempSync(join(tmpdir(), "spana-browsers-test-"));
    try {
      process.env["SPANA_BROWSERS_PATH"] = root;
      expect(spanaBrowsersDir()).toBe(root);
      const platform = cftPlatform();
      expect(platform).toBeDefined();
      if (!platform) return;

      for (const version of ["1.9.0", "1.10.0", "2.bad.0"]) {
        const exe = join(root, `chrome-${version}`, executableInArchive("chrome", platform));
        mkdirSync(dirname(exe), { recursive: true });
        if (version !== "2.bad.0") writeFileSync(exe, "exe");
      }
      mkdirSync(join(root, "chrome-3.0.0", `chrome-${platform}`), { recursive: true });

      expect(findSpanaInstalledBrowser("chrome")).toBe(
        join(root, "chrome-1.10.0", executableInArchive("chrome", platform)),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
