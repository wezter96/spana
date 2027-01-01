import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyExtensionChromeArgs,
  getLoadedExtensions,
  resolveBrowserExtensions,
  runOAuthPopupFlow,
  type OAuthPopupFlowOptions,
} from "./browser-extensions.js";
import type { PromiseApp } from "../api/app.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spana-ext-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function extension(dir: string, manifest: unknown): string {
  const abs = join(root, dir);
  mkdirSync(abs, { recursive: true });
  writeFileSync(
    join(abs, "manifest.json"),
    typeof manifest === "string" ? manifest : JSON.stringify(manifest),
  );
  return abs;
}

describe("resolveBrowserExtensions boundary shapes", () => {
  test("reads name, version, manifest version and popup", () => {
    const abs = extension("good", {
      manifest_version: 2,
      name: "Ad Blocker",
      version: "1.2.3",
      browser_action: { default_popup: "popup.html" },
    });
    const [resolved] = resolveBrowserExtensions([abs]);
    expect(resolved?.name).toBe("Ad Blocker");
    expect(resolved?.version).toBe("1.2.3");
    expect(resolved?.manifestVersion).toBe(2);
    expect(resolved?.defaultPopup).toBe("popup.html");
  });

  test("relative paths resolve against the given base directory", () => {
    extension("rel", { manifest_version: 3, name: "Rel" });
    const [resolved] = resolveBrowserExtensions(["rel"], root);
    expect(resolved?.path).toBe(join(root, "rel"));
  });

  test("missing directory and missing manifest fail with the path in the message", async () => {
    expect(
      await rejectionOf(
        Promise.resolve().then(() => resolveBrowserExtensions([join(root, "nope")])),
      ),
    ).toContain("not found");
    mkdirSync(join(root, "empty"), { recursive: true });
    expect(
      await rejectionOf(
        Promise.resolve().then(() => resolveBrowserExtensions([join(root, "empty")])),
      ),
    ).toContain("manifest.json");
  });

  test("a file instead of a directory is not an extension", async () => {
    writeFileSync(join(root, "file.txt"), "x");
    expect(
      await rejectionOf(
        Promise.resolve().then(() => resolveBrowserExtensions([join(root, "file.txt")])),
      ),
    ).toContain("not found");
  });

  test("non-record manifests degrade to defaults", () => {
    const arr = extension("arr", [1, 2, 3]);
    const nul = extension("nul", "null");
    for (const abs of [arr, nul]) {
      const [resolved] = resolveBrowserExtensions([abs]);
      expect(resolved?.name).toBe("Unnamed Extension");
      expect(resolved?.version).toBe("0.0.0");
      expect(resolved?.manifestVersion).toBe(3);
      expect(resolved && "defaultPopup" in resolved).toBe(false);
    }
  });

  test("non-string name and version fall back individually", () => {
    const abs = extension("types", { manifest_version: 3, name: 42, version: null });
    const [resolved] = resolveBrowserExtensions([abs]);
    expect(resolved?.name).toBe("Unnamed Extension");
    expect(resolved?.version).toBe("0.0.0");
  });

  test("action takes precedence over browser_action entirely", () => {
    const abs = extension("both", {
      manifest_version: 3,
      action: {},
      browser_action: { default_popup: "legacy.html" },
    });
    const [resolved] = resolveBrowserExtensions([abs]);
    expect(resolved && "defaultPopup" in resolved).toBe(false);
  });

  test("non-record action and non-string popup are dropped", () => {
    const a = extension("actstr", { manifest_version: 3, action: "yes" });
    const b = extension("popnum", { manifest_version: 3, action: { default_popup: 7 } });
    for (const abs of [a, b]) {
      const [resolved] = resolveBrowserExtensions([abs]);
      expect(resolved && "defaultPopup" in resolved).toBe(false);
    }
  });

  test("missing manifest_version defaults to 3", () => {
    const abs = extension("defaultver", { name: "x" });
    const [resolved] = resolveBrowserExtensions([abs]);
    expect(resolved?.manifestVersion).toBe(3);
  });
});

describe("applyExtensionChromeArgs boundaries", () => {
  test("empty extension list copies base args untouched", () => {
    const base = ["--headless", "--disable-extensions"];
    const out = applyExtensionChromeArgs(base, []);
    expect(out).toEqual(base);
    expect(out).not.toBe(base);
  });

  test("strips conflicting flags and appends the joined extension flags", () => {
    const out = applyExtensionChromeArgs(
      [
        "--headless",
        "--disable-extensions",
        "--disable-extensions-except=/old",
        "--load-extension=/old",
      ],
      [{ path: "/ext/a", name: "a", version: "1", manifestVersion: 3 }, "/ext/b"],
    );
    expect(out).toEqual([
      "--headless",
      "--disable-extensions-except=/ext/a,/ext/b",
      "--load-extension=/ext/a,/ext/b",
    ]);
  });

  test("keeps unrelated flags that merely share a prefix", () => {
    const out = applyExtensionChromeArgs(
      ["--disable-extensions2", "--load-extensionless"],
      ["/ext/a"],
    );
    expect(out).toContain("--disable-extensions2");
    expect(out).toContain("--load-extensionless");
  });
});

describe("getLoadedExtensions target parsing", () => {
  type Cdp = Parameters<typeof getLoadedExtensions>[0];
  const cdpWith = (targetInfos: unknown): Cdp =>
    uncheckedCast<Cdp>({ send: async () => ({ targetInfos }) });

  test("extracts extension ids and tolerates missing fields", async () => {
    const id = "abcdef0123456789";
    const out = await getLoadedExtensions(
      cdpWith([
        {
          targetId: "t1",
          type: "service_worker",
          url: `chrome-extension://${id}/bg.js`,
          title: "bg",
        },
        { targetId: "t2", type: "page", url: "https://example.test/" },
        { targetId: "t3", type: "page", url: "chrome-extension://short/x.html" },
        {},
      ]),
    );
    expect(out.length).toBe(1);
    expect(out[0]?.extensionId).toBe(id);
    expect(out[0]?.targetId).toBe("t1");
    expect(out[0]?.title).toBe("bg");
  });

  test("missing or malformed targetInfos produce an empty list", async () => {
    expect(await getLoadedExtensions(cdpWith(undefined))).toEqual([]);
    expect(await getLoadedExtensions(cdpWith("junk"))).toEqual([]);
  });

  test("missing targetId/type degrade without dropping the target", async () => {
    const id = "abcdef0123456789";
    const [target] = await getLoadedExtensions(
      cdpWith([{ url: `chrome-extension://${id}/x.html` }]),
    );
    expect(target?.targetId).toBe("");
    expect(target?.type).toBe("unknown");
    expect(target && "title" in target).toBe(false);
  });
});

describe("runOAuthPopupFlow tab orchestration", () => {
  interface FakeApp {
    tabs: string[];
    switched: number[];
    failSwitch?: boolean;
  }

  function fakeApp(state: FakeApp): PromiseApp {
    return uncheckedCast<PromiseApp>({
      getTabIds: async () => [...state.tabs],
      switchToTab: async (index: number) => {
        state.switched.push(index);
        if (state.failSwitch) throw new Error("tab gone");
      },
    });
  }

  function options(over: Partial<OAuthPopupFlowOptions> = {}): OAuthPopupFlowOptions {
    return {
      trigger: async () => {},
      inPopup: async () => {},
      timeoutMs: 200,
      pollIntervalMs: 5,
      ...over,
    };
  }

  test("waits for the new tab, switches into it, and returns to the opener", async () => {
    const state: FakeApp = { tabs: ["opener"], switched: [] };
    const app = fakeApp(state);
    const result = await runOAuthPopupFlow(
      app,
      options({
        trigger: async () => {
          state.tabs.push("popup");
        },
      }),
    );
    expect(result).toEqual({ popupTabId: "popup", openerTabIndex: 0 });
    expect(state.switched).toEqual([1, 0]);
  });

  test("times out with the configured budget in the message when no popup appears", async () => {
    const state: FakeApp = { tabs: ["opener"], switched: [] };
    const message = await rejectionOf(
      runOAuthPopupFlow(fakeApp(state), options({ timeoutMs: 60 })),
    );
    expect(message).toContain("60ms");
    expect(state.switched).toEqual([]);
  });

  test("returnToOpener false leaves the popup active", async () => {
    const state: FakeApp = { tabs: ["opener"], switched: [] };
    await runOAuthPopupFlow(
      fakeApp(state),
      options({
        returnToOpener: false,
        trigger: async () => {
          state.tabs.push("popup");
        },
      }),
    );
    expect(state.switched).toEqual([1]);
  });

  test("a popup that closed during the interactions does not fail the flow", async () => {
    const state: FakeApp = { tabs: ["opener"], switched: [] };
    const result = await runOAuthPopupFlow(
      fakeApp(state),
      options({
        trigger: async () => {
          state.tabs.push("popup");
        },
        inPopup: async () => {
          state.tabs.splice(1);
        },
      }),
    );
    expect(result.popupTabId).toBe("popup");
  });

  test("the opener index clamps when earlier tabs close before returning", async () => {
    const state: FakeApp = { tabs: ["first", "second", "opener"], switched: [] };
    await runOAuthPopupFlow(
      fakeApp(state),
      options({
        trigger: async () => {
          state.tabs.push("popup");
        },
        inPopup: async () => {
          // Only the popup and one earlier tab remain; the opener index 2 is out of range.
          state.tabs = ["second"];
        },
      }),
    );
    // switch into popup (3), then clamp min(2, 0) = 0 rather than switching out of range.
    expect(state.switched).toEqual([3, 0]);
  });

  test("opener is the last pre-existing tab even when several are open", async () => {
    const state: FakeApp = { tabs: ["a", "b", "c"], switched: [] };
    const result = await runOAuthPopupFlow(
      fakeApp(state),
      options({
        trigger: async () => {
          state.tabs.push("popup");
        },
      }),
    );
    expect(result.openerTabIndex).toBe(2);
  });
});
