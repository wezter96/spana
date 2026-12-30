import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeBrowserCdpEndpoint,
  resolveElectronAttachUrl,
  resolveElectronExecutable,
} from "./electron-cdp.js";

const tempRoot = mkdtempSync(join(tmpdir(), "spana-electron-cdp-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function electronPackage(appDir: string, pathText: string | undefined): string {
  const packageDir = join(appDir, "node_modules", "electron");
  mkdirSync(packageDir, { recursive: true });
  if (pathText !== undefined) writeFileSync(join(packageDir, "path.txt"), pathText, "utf8");
  return join(packageDir, "dist");
}

function withElectronOverride<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env["ELECTRON_OVERRIDE_DIST_PATH"];
  if (value === undefined) delete process.env["ELECTRON_OVERRIDE_DIST_PATH"];
  else process.env["ELECTRON_OVERRIDE_DIST_PATH"] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env["ELECTRON_OVERRIDE_DIST_PATH"];
    else process.env["ELECTRON_OVERRIDE_DIST_PATH"] = saved;
  }
}

describe("resolveElectronExecutable", () => {
  test("resolves the nearest electron package binary walking upward", () => {
    const root = join(tempRoot, "nearest");
    const nested = join(root, "packages", "app", "src");
    mkdirSync(nested, { recursive: true });
    const dist = electronPackage(root, "electron\n");
    expect(resolveElectronExecutable(nested)).toBe(join(dist, "electron"));
  });

  test("prefers the closest package over a parent package", () => {
    const root = join(tempRoot, "closest");
    const app = join(root, "app");
    mkdirSync(app, { recursive: true });
    electronPackage(root, "parent-electron");
    const appDist = electronPackage(app, "app-electron");
    expect(resolveElectronExecutable(app)).toBe(join(appDist, "app-electron"));
  });

  test("missing or empty path.txt does not resolve to a directory", () => {
    const missing = join(tempRoot, "missing");
    mkdirSync(missing, { recursive: true });
    electronPackage(missing, undefined);
    expect(resolveElectronExecutable(missing)).toBeUndefined();

    const empty = join(tempRoot, "empty");
    mkdirSync(empty, { recursive: true });
    electronPackage(empty, " \n");
    expect(resolveElectronExecutable(empty)).toBeUndefined();
  });

  test("ELECTRON_OVERRIDE_DIST_PATH uses the override layout", () => {
    const root = join(tempRoot, "override");
    mkdirSync(root, { recursive: true });
    electronPackage(root, "electron");
    withElectronOverride("/opt/electron-dist", () => {
      expect(resolveElectronExecutable(root)).toBe(join("/opt/electron-dist", "electron"));
    });
  });
});

describe("Electron CDP endpoint resolution", () => {
  test("explicit cdpUrl wins over every launch/attach hint", () => {
    expect(
      resolveElectronAttachUrl({
        cdpUrl: "http://127.0.0.1:9222",
        cdpPort: 9333,
        entry: "main.js",
      }),
    ).toBe("http://127.0.0.1:9222");
  });

  test("cdpPort attaches only when no local launch input is present", () => {
    expect(resolveElectronAttachUrl({ cdpPort: 9333 })).toBe("http://127.0.0.1:9333");
    expect(resolveElectronAttachUrl({ cdpPort: 9333, entry: "main.js" })).toBeUndefined();
    expect(
      resolveElectronAttachUrl({ cdpPort: 9333, executablePath: "/opt/electron" }),
    ).toBeUndefined();
    expect(resolveElectronAttachUrl({})).toBeUndefined();
  });

  test("browser websocket endpoints normalize to their HTTP host only", () => {
    expect(normalizeBrowserCdpEndpoint("ws://127.0.0.1:9222/devtools/browser/abc")).toBe(
      "http://127.0.0.1:9222",
    );
    expect(normalizeBrowserCdpEndpoint("wss://example.test/devtools/browser/abc")).toBe(
      "https://example.test",
    );
    expect(normalizeBrowserCdpEndpoint("ws://127.0.0.1:9222/devtools/page/1")).toBe(
      "ws://127.0.0.1:9222/devtools/page/1",
    );
    expect(normalizeBrowserCdpEndpoint("http://127.0.0.1:9222")).toBe("http://127.0.0.1:9222");
  });
});
