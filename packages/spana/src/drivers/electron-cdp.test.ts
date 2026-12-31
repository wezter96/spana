import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Exit } from "effect";
import { runEffectPromiseExit } from "../effect/runtime.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  launchElectronForCdp,
  makeElectronCdpDriver,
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

describe("launchElectronForCdp", () => {
  function writeExecutable(name: string, script: string): string {
    const file = join(tempRoot, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
    return file;
  }

  test("launches with exact arguments, a clean Electron mode env, and closes the child", async () => {
    if (process.platform === "win32") return;
    let targetRequests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        if (!new URL(request.url).pathname.endsWith("/json/list"))
          return new Response("not found", { status: 404 });
        targetRequests += 1;
        const type = targetRequests === 1 ? "worker" : "page";
        return Response.json([{ type }]);
      },
    });
    const fake = writeExecutable(
      "fake-electron-valid",
      `#!/bin/sh
[ "$1" = "--remote-debugging-port=0" ] || exit 1
[ "$2" = "main.js" ] || exit 1
[ "$3" = "--custom-flag" ] || exit 1
[ -z "$ELECTRON_RUN_AS_NODE" ] || exit 1
[ "$SPANA_ELECTRON_TEST_ENV" = "forwarded" ] || exit 1
echo "DevTools listening on ws://127.0.0.1:${server.port}/devtools/browser/abc" >&2
exec sleep 5
`,
    );
    const savedRunAsNode = process.env["ELECTRON_RUN_AS_NODE"];
    process.env["ELECTRON_RUN_AS_NODE"] = "1";
    try {
      const handle = await launchElectronForCdp({
        executablePath: fake,
        cwd: tempRoot,
        entry: "main.js",
        args: ["--custom-flag"],
        env: { SPANA_ELECTRON_TEST_ENV: "forwarded" },
      });
      expect(handle.endpoint).toBe(`http://127.0.0.1:${server.port}`);
      expect(targetRequests).toBeGreaterThanOrEqual(2);
      const pid = handle.pid;
      if (pid === undefined) throw new Error("expected an electron pid");
      await handle.close();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (savedRunAsNode === undefined) delete process.env["ELECTRON_RUN_AS_NODE"];
      else process.env["ELECTRON_RUN_AS_NODE"] = savedRunAsNode;
      await server.stop(true);
    }
  });

  test("rejects non-loopback or malformed DevTools websocket metadata before attaching", async () => {
    if (process.platform === "win32") return;
    for (const [index, wsUrl] of [
      "ws://192.0.2.1:9222/devtools/browser/abc",
      "ws://127.0.0.1:65536/devtools/browser/abc",
      "ws://user@127.0.0.1:9222/devtools/browser/abc",
      "ws://127.0.0.1:9222/not-devtools",
    ].entries()) {
      const fake = writeExecutable(
        `fake-electron-invalid-${index}`,
        `#!/bin/sh\necho "DevTools listening on ${wsUrl}" >&2\nexec sleep 5\n`,
      );
      expect(
        await rejectionOf(launchElectronForCdp({ executablePath: fake, cwd: tempRoot })),
      ).toMatch(/invalid local DevTools websocket URL/);
    }
  });

  test("invalid CDP ports fail before executable resolution or process launch", async () => {
    for (const cdpPort of [Number.NaN, Number.POSITIVE_INFINITY, -1, 65_536, 1.5]) {
      expect(
        await rejectionOf(
          launchElectronForCdp({ executablePath: join(tempRoot, "missing"), cdpPort }),
        ),
      ).toBe(`cdpPort must be a safe integer between 0 and 65535, got ${cdpPort}`);
      expect(() => resolveElectronAttachUrl({ cdpPort })).toThrow(
        `cdpPort must be a safe integer between 0 and 65535, got ${cdpPort}`,
      );
    }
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

  test("an explicit cdpUrl wins without validating an unused cdpPort", () => {
    expect(resolveElectronAttachUrl({ cdpUrl: "http://127.0.0.1:9222", cdpPort: 65_536 })).toBe(
      "http://127.0.0.1:9222",
    );
  });

  test("invalid attach ports surface as typed driver errors rather than defects", async () => {
    const exit = await runEffectPromiseExit(makeElectronCdpDriver({ cdpPort: 65_536 }));
    expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(true);
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
      "cdpPort must be a safe integer between 0 and 65535",
    );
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
