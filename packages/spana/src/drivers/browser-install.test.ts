import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  installBrowser,
  installLinuxDeps,
  LINUX_DEPS,
  powershellExpandArchiveCommand,
} from "./browser-install.js";
import {
  cftPlatform,
  executableInArchive,
  findSpanaInstalledBrowser,
} from "./installed-browsers.js";
import { spawnSync } from "node:child_process";

const plat = cftPlatform();

function versionList(url: string) {
  return {
    channels: {
      Stable: {
        version: "200.0.1.2",
        downloads: { "chrome-headless-shell": [{ platform: plat, url }] },
      },
    },
  } as const;
}

function fetchJson(body: object): typeof fetch {
  return Object.assign(async () => new Response(JSON.stringify(body)), {
    preconnect: fetch.preconnect,
  });
}

function installError(body: object): Promise<string> {
  return installBrowser("headless-shell", { fetchFn: fetchJson(body) }).then(
    () => "",
    (cause: unknown) => String(cause),
  );
}

function flatDeps(k: "chrome" | "headless-shell"): string[] {
  return LINUX_DEPS[k].map((n) => n.join("|"));
}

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
          typeof input === "string" ? input : "url" in input ? input.url : input.toString(),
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

  test("coalesces concurrent installs and releases the lock after failure", async () => {
    let fetches = 0;
    const list = versionList("https://evil.example.com/x.zip");
    const fetchFn: typeof fetch = Object.assign(
      async () => {
        fetches += 1;
        return new Response(JSON.stringify(list));
      },
      { preconnect: fetch.preconnect },
    );
    const install = () =>
      installBrowser("headless-shell", { fetchFn }).then(
        () => "",
        (cause: unknown) => String(cause),
      );
    const [first, second] = await Promise.all([install(), install()]);
    expect(first).toContain("Unexpected Chrome for Testing download host");
    expect(second).toContain("Unexpected Chrome for Testing download host");
    expect(fetches).toBe(1);

    await install();
    expect(fetches).toBe(2);
  });

  test.skipIf(process.platform === "win32")(
    "does not trust a cached browser that is not executable",
    async () => {
      fakeInstall("headless-shell", "200.0.1.2");
      const exe = join(
        root,
        "headless-shell-200.0.1.2",
        executableInArchive("headless-shell", plat!),
      );
      chmodSync(exe, 0o644);
      const archiveUrl = "https://storage.googleapis.com/chrome-for-testing-public/x.zip";
      const list = versionList(archiveUrl);
      const fetchFn: typeof fetch = Object.assign(
        async (input: string | URL | Request) => {
          const url =
            typeof input === "string" ? input : "url" in input ? input.url : input.toString();
          if (url === archiveUrl) return new Response(null, { status: 503 });
          return new Response(JSON.stringify(list));
        },
        { preconnect: fetch.preconnect },
      );
      const err = await installBrowser("headless-shell", { fetchFn }).then(
        () => "",
        (cause: unknown) => String(cause),
      );
      expect(err).toContain("chrome-headless-shell download: HTTP 503");
    },
  );

  test("refuses an archive from a host other than Google storage", async () => {
    const err = await installError(versionList("https://evil.example.com/x.zip"));
    expect(err).toContain("Unexpected Chrome for Testing download host");
    expect(await installError(versionList("not a url"))).toContain(
      "Unexpected Chrome for Testing download host",
    );
  });

  test("refuses other paths on the Google host and a version that is not numbers", async () => {
    expect(
      await installError(versionList("https://storage.googleapis.com/other-bucket/x.zip")),
    ).toContain("Unexpected Chrome for Testing download host");
    const bad = versionList("https://storage.googleapis.com/chrome-for-testing-public/x.zip");
    for (const version of ["../../etc", "x1.2.3.4", "1.2.3.4x", "1.2.3.4.5"]) {
      expect(
        await installError({
          channels: { Stable: { ...bad.channels.Stable, version } },
        }),
      ).toContain("Unexpected Chrome for Testing version");
    }
  });

  test("accepts the exact Google archive boundary and surfaces archive HTTP failures", async () => {
    const archiveUrl = "https://storage.googleapis.com/chrome-for-testing-public/x.zip";
    const list = versionList(archiveUrl);
    const requested: string[] = [];
    const fetchFn: typeof fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : "url" in input ? input.url : input.toString();
        requested.push(url);
        if (url === archiveUrl) return new Response(null, { status: 503 });
        return new Response(JSON.stringify(list));
      },
      { preconnect: fetch.preconnect },
    );
    const err = await installBrowser("headless-shell", { fetchFn }).then(
      () => "",
      (cause: unknown) => String(cause),
    );
    expect(err).toContain("chrome-headless-shell download: HTTP 503");
    expect(requested.filter((url) => url === archiveUrl)).toHaveLength(1);
  });

  test("fails clearly when the list has no build for this platform", async () => {
    const err = await installError({ channels: { Stable: { version: "1", downloads: {} } } });
    expect(err).toContain("lists no Stable chrome-headless-shell");
  });
});

test("quotes PowerShell archive paths without command injection", () => {
  expect(powershellExpandArchiveCommand("C:\\tmp\\it's zip.zip", "D:\\cache\\o'hare")).toBe(
    "Expand-Archive -LiteralPath 'C:\\tmp\\it''s zip.zip' -DestinationPath 'D:\\cache\\o''hare' -Force",
  );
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

  test.skipIf(!hasApt)("does not invoke apt when no browser kinds were requested", () => {
    const calls: string[] = [];
    installLinuxDeps([], {
      run: (c, a) => (calls.push([c, ...a].join(" ")), { status: 0 }),
      knownPackages: () => [],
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

  test.skipIf(!hasApt)("prefers available t64 package names and deduplicates shared deps", () => {
    const calls: string[][] = [];
    installLinuxDeps(["chrome", "headless-shell"], {
      run: (c, a) => (calls.push([c, ...a]), { status: 0 }),
      knownPackages: () => ["libatk1.0-0t64", "libasound2t64", "libcups2t64", "libgtk-3-0t64"],
    });
    const install = calls.at(-1);
    if (!install) throw new Error("expected install command");
    expect(install).toContain("libatk1.0-0t64");
    expect(install).toContain("libasound2t64");
    expect(install).toContain("libcups2t64");
    expect(install).toContain("libgtk-3-0t64");
    expect(install).not.toContain("libatk1.0-0");
    expect(install.filter((pkg) => pkg === "fonts-liberation")).toHaveLength(1);
  });

  test("the chrome list covers the headless-shell list", () => {
    expect(flatDeps("chrome")).toEqual(expect.arrayContaining(flatDeps("headless-shell")));
  });
});
