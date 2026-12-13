import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  cftPlatform,
  executableInArchive,
  findSpanaInstalledBrowser,
  installBrowser,
  installLinuxDeps,
  LINUX_DEPS,
} from "./browser-install.js";
import { spawnSync } from "node:child_process";

const plat = cftPlatform();

describe("cftPlatform", () => {
  test("maps OS and arch to Chrome for Testing names", () => {
    expect(cftPlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(cftPlatform("darwin", "x64")).toBe("mac-x64");
    expect(cftPlatform("linux", "x64")).toBe("linux64");
    expect(cftPlatform("linux", "arm64")).toBeUndefined();
    expect(cftPlatform("win32", "x64")).toBe("win64");
    expect(cftPlatform("win32", "ia32")).toBe("win32");
  });

  test("knows where the executable sits in each archive", () => {
    expect(executableInArchive("headless-shell", "linux64")).toBe(
      join("chrome-headless-shell-linux64", "chrome-headless-shell"),
    );
    expect(executableInArchive("headless-shell", "win64")).toBe(
      join("chrome-headless-shell-win64", "chrome-headless-shell.exe"),
    );
    expect(executableInArchive("chrome", "mac-arm64")).toContain("Google Chrome for Testing.app");
    expect(executableInArchive("chrome", "linux64")).toBe(join("chrome-linux64", "chrome"));
  });
});

describe.skipIf(!plat)("spana browser cache", () => {
  let root: string;
  let prev: string | undefined;
  const fakeInstall = (kind: "chrome" | "headless-shell", version: string) => {
    if (!plat) throw new Error("expected supported platform");
    const exe = join(root, `${kind}-${version}`, executableInArchive(kind, plat));
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "");
    chmodSync(exe, 0o755);
    return exe;
  };
  const versionList = (url: string) =>
    ({
      channels: {
        Stable: {
          version: "200.0.1.2",
          downloads: { "chrome-headless-shell": [{ platform: plat, url }] },
        },
      },
    }) as const;
  const fetchJson = (body: unknown): typeof fetch =>
    Object.assign(async () => new Response(JSON.stringify(body)), {
      preconnect: fetch.preconnect,
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "spana-browsers-"));
    prev = process.env["SPANA_BROWSERS_PATH"];
    process.env["SPANA_BROWSERS_PATH"] = root;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = prev;
    rmSync(root, { recursive: true, force: true });
  });

  test("finds the newest version by number, not by text", () => {
    fakeInstall("headless-shell", "99.0.1.0");
    const newest = fakeInstall("headless-shell", "120.0.1.0");
    mkdirSync(join(root, "headless-shell-130.0.0.0")); // no executable: skipped
    fakeInstall("chrome", "140.0.0.0");
    expect(findSpanaInstalledBrowser("headless-shell")).toBe(newest);
  });

  test("returns undefined for an empty cache", () => {
    expect(findSpanaInstalledBrowser("chrome")).toBeUndefined();
  });

  test("does not download a version that is already installed", async () => {
    const exe = fakeInstall("headless-shell", "200.0.1.2");
    const urls: string[] = [];
    const list = versionList("https://storage.googleapis.com/chrome-for-testing-public/x.zip");
    const fetchFn: typeof fetch = Object.assign(
      async (input: string | URL | Request) => {
        urls.push(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        );
        return new Response(JSON.stringify(list));
      },
      { preconnect: fetch.preconnect },
    );
    const r = await installBrowser("headless-shell", { fetchFn });
    expect(r).toEqual({
      kind: "headless-shell",
      version: "200.0.1.2",
      executablePath: exe,
      alreadyInstalled: true,
    });
    expect(urls).toHaveLength(1);
  });

  test("refuses an archive from a host other than Google storage", async () => {
    const fetchFn = fetchJson(versionList("https://evil.example.com/x.zip"));
    const err = await installBrowser("headless-shell", { fetchFn }).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("Unexpected Chrome for Testing download host");
  });

  test("refuses other paths on the Google host and a version that is not numbers", async () => {
    const fail = (body: unknown) =>
      installBrowser("headless-shell", { fetchFn: fetchJson(body) }).then(
        () => "",
        (e: unknown) => String(e),
      );
    expect(await fail(versionList("https://storage.googleapis.com/other-bucket/x.zip"))).toContain(
      "Unexpected Chrome for Testing download host",
    );
    const bad = versionList("https://storage.googleapis.com/chrome-for-testing-public/x.zip");
    expect(
      await fail({
        channels: { Stable: { ...bad.channels.Stable, version: "../../etc" } },
      }),
    ).toContain("Unexpected Chrome for Testing version");
  });

  test("fails clearly when the list has no build for this platform", async () => {
    const fetchFn = fetchJson({ channels: { Stable: { version: "1", downloads: {} } } });
    const err = await installBrowser("headless-shell", { fetchFn }).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(err).toContain("lists no Stable chrome-headless-shell");
  });
});

describe("installLinuxDeps", () => {
  const hasApt =
    process.platform === "linux" && spawnSync("sh", ["-c", "command -v apt-get"]).status === 0;

  test("does nothing outside Linux", () => {
    if (process.platform === "linux") return;
    const calls: string[] = [];
    installLinuxDeps(["headless-shell"], {
      run: (c, a) => (calls.push([c, ...a].join(" ")), { status: 0 }),
    });
    expect(calls).toEqual([]);
  });

  test.skipIf(!hasApt)(
    "runs apt-get update, then one install with a name for every library",
    () => {
      const calls: string[][] = [];
      installLinuxDeps(["headless-shell"], {
        run: (c, a) => (calls.push([c, ...a]), { status: 0 }),
        // The host's apt-cache took over 5 s on a GitHub runner; the names are not under test.
        knownPackages: () => [],
      });
      const flat = calls.map((c) => c.filter((x) => x !== "sudo"));
      expect(flat[0]).toEqual(["apt-get", "update"]);
      const install = flat[1];
      if (!install) throw new Error("expected install command");
      expect(install.slice(0, 4)).toEqual(["apt-get", "install", "-y", "--no-install-recommends"]);
      expect(install.length - 4).toBe(LINUX_DEPS["headless-shell"].length);
    },
  );

  test("the chrome list covers the headless-shell list", () => {
    const flat = (k: "chrome" | "headless-shell") => LINUX_DEPS[k].map((n) => n.join("|"));
    expect(flat("chrome")).toEqual(expect.arrayContaining(flat("headless-shell")));
  });
});
