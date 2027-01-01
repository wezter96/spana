import { expect, jest, test } from "bun:test";
import fc from "fast-check";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PromiseApp } from "../api/app.js";
import { uncheckedCast } from "../core/unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import {
  applyExtensionChromeArgs,
  getLoadedExtensions,
  resolveBrowserExtensions,
  runOAuthPopupFlow,
} from "./browser-extensions.js";

function extensionRoot(manifest: unknown): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "spana-extension-boundary-"));
  mkdirSync(join(root, "ext"));
  writeFileSync(join(root, "ext", "manifest.json"), JSON.stringify(manifest));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("extension manifests reject unsupported or malformed manifest versions", async () => {
  for (const manifestVersion of [1, 4, Number.NaN, Number.POSITIVE_INFINITY, "3"]) {
    const { root, cleanup } = extensionRoot({ manifest_version: manifestVersion });
    try {
      expect(
        await rejectionOf(Promise.resolve().then(() => resolveBrowserExtensions(["ext"], root))),
      ).toContain("manifest_version must be 2 or 3");
    } finally {
      cleanup();
    }
  }
});

test("extension Chrome arguments reject comma-containing paths instead of corrupting the list", async () => {
  expect(
    await rejectionOf(
      Promise.resolve().then(() => applyExtensionChromeArgs([], [join(tmpdir(), "a,b")])),
    ),
  ).toContain("must not contain a comma");
});

function partialPopupApp(tabs: string[], events: string[]): PromiseApp {
  return uncheckedCast<PromiseApp>({
    getTabIds: async () => [...tabs],
    switchToTab: async (index: number) => {
      events.push(`switch:${index}`);
    },
  });
}

test("OAuth popup timing options reject non-finite or nonpositive values before triggering", async () => {
  let triggered = 0;
  const app = partialPopupApp(["opener"], []);
  for (const options of [
    { timeoutMs: Number.NaN },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { timeoutMs: 0 },
    { pollIntervalMs: 0 },
    { pollIntervalMs: -1 },
    { pollIntervalMs: Number.NaN },
  ]) {
    expect(
      await rejectionOf(
        runOAuthPopupFlow(app, {
          ...options,
          trigger: async () => {
            triggered += 1;
          },
          inPopup: async () => {},
        }),
      ),
    ).toContain("must be a positive finite number");
  }
  expect(triggered).toBe(0);
});

test("extension manifest defaults and malformed fields stay exact", () => {
  const { root, cleanup } = extensionRoot({
    manifest_version: 2,
    name: 7,
    version: null,
    action: { default_popup: 9 },
  });
  try {
    expect(resolveBrowserExtensions(["ext"], root)).toEqual([
      {
        path: join(root, "ext"),
        name: "Unnamed Extension",
        version: "0.0.0",
        manifestVersion: 2,
      },
    ]);
  } finally {
    cleanup();
  }
  const popup = extensionRoot({ browser_action: { default_popup: "legacy.html" } });
  try {
    expect(resolveBrowserExtensions(["ext"], popup.root)[0]).toMatchObject({
      manifestVersion: 3,
      defaultPopup: "legacy.html",
    });
  } finally {
    popup.cleanup();
  }
});

test("empty extension input copies Chrome arguments without stripping disabled extensions", () => {
  const base = ["--disable-extensions", "--headless"];
  const out = applyExtensionChromeArgs(base, []);
  expect(out).toEqual(base);
  expect(out).not.toBe(base);
});

test("extension target extraction requires a path and preserves missing metadata defaults", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const loaded = await getLoadedExtensions({
    send: async <T = Record<string, unknown>>() =>
      uncheckedCast<T>({
        targetInfos: [
          { url: `chrome-extension://${id}` },
          { url: `chrome-extension://${id}/` },
          { url: `chrome-extension://${id}/background.js` },
        ],
      }),
  });
  expect(loaded).toEqual([
    {
      extensionId: id,
      targetId: "",
      type: "unknown",
      url: `chrome-extension://${id}/`,
    },
    {
      extensionId: id,
      targetId: "",
      type: "unknown",
      url: `chrome-extension://${id}/background.js`,
    },
  ]);
  expect(
    await getLoadedExtensions({
      send: async <T = Record<string, unknown>>() => uncheckedCast<T>({ targetInfos: "bad" }),
    }),
  ).toEqual([]);
});

test("OAuth popup return follows the opener tab when the popup is inserted before it", async () => {
  const tabs = ["opener"];
  const events: string[] = [];
  const app = partialPopupApp(tabs, events);
  const result = await runOAuthPopupFlow(app, {
    trigger: async () => {
      tabs.unshift("popup");
    },
    inPopup: async () => {},
  });
  expect(result).toEqual({ popupTabId: "popup", openerTabIndex: 0 });
  expect(events).toEqual(["switch:0", "switch:1"]);
});

test("OAuth popup cleanup runs after popup errors and honors explicit no-return", async () => {
  const tabs = ["opener"];
  const events: string[] = [];
  const app = partialPopupApp(tabs, events);
  expect(
    await rejectionOf(
      runOAuthPopupFlow(app, {
        trigger: async () => {
          tabs.push("popup");
        },
        inPopup: async () => {
          throw new Error("popup failed");
        },
      }),
    ),
  ).toBe("popup failed");
  expect(events).toEqual(["switch:1", "switch:0"]);

  events.length = 0;
  tabs.splice(1);
  await runOAuthPopupFlow(app, {
    returnToOpener: false,
    trigger: async () => {
      tabs.push("popup");
    },
    inPopup: async () => {},
  });
  expect(events).toEqual(["switch:1"]);
});

async function settle(ticks = 20): Promise<void> {
  if (ticks <= 0) return;
  await Promise.resolve();
  return settle(ticks - 1);
}

async function advance(ms: number): Promise<void> {
  if (ms <= 0) return;
  const step = Math.min(10, ms);
  jest.advanceTimersByTime(step);
  await settle();
  return advance(ms - step);
}

test("OAuth popup timeout is deterministic and missing opener cleanup cannot fail the flow", async () => {
  jest.useFakeTimers();
  try {
    const app = partialPopupApp(["opener"], []);
    const timedOut = rejectionOf(
      runOAuthPopupFlow(app, {
        timeoutMs: 50,
        pollIntervalMs: 10,
        trigger: async () => {},
        inPopup: async () => {},
      }),
    );
    await settle();
    await advance(60);
    expect(await timedOut).toBe("Timed out after 50ms waiting for OAuth popup tab to open.");
  } finally {
    jest.useRealTimers();
  }

  const tabs = ["opener"];
  let reads = 0;
  const events: string[] = [];
  const app = uncheckedCast<PromiseApp>({
    getTabIds: async () => {
      reads += 1;
      if (reads > 2) throw new Error("tab query failed");
      return [...tabs];
    },
    switchToTab: async (index: number) => {
      events.push(`switch:${index}`);
    },
  });
  await runOAuthPopupFlow(app, {
    trigger: async () => {
      tabs.push("popup");
    },
    inPopup: async () => {},
  });
  expect(events).toEqual(["switch:1"]);
});

test("OAuth popup rejects a missing opener tab before triggering", async () => {
  let triggered = 0;
  expect(
    await rejectionOf(
      runOAuthPopupFlow(partialPopupApp([], []), {
        trigger: async () => {
          triggered += 1;
        },
        inPopup: async () => {},
      }),
    ),
  ).toContain("requires an opener tab");
  expect(triggered).toBe(0);
});

test("extension target extraction ignores lookalike prefixes and malformed responses", async () => {
  const id = "abcdefghijklmnopabcdefghijklmnop";
  const loaded = await getLoadedExtensions({
    send: async <T = Record<string, unknown>>() =>
      uncheckedCast<T>({
        targetInfos: [{ url: `xchrome-extension://${id}/background.js` }],
      }),
  });
  expect(loaded).toEqual([]);
  expect(
    await getLoadedExtensions({
      send: async <T = Record<string, unknown>>() => uncheckedCast<T>(undefined),
    }),
  ).toEqual([]);
});

test("extension Chrome arguments join every comma-free path exactly", () => {
  const path = fc
    .string({ minLength: 1, maxLength: 24 })
    .filter((value) => !value.includes(",") && !value.includes("\0"));
  fc.assert(
    fc.property(fc.array(path, { minLength: 1, maxLength: 4 }), (paths) => {
      const out = applyExtensionChromeArgs([], paths);
      const joined = paths.map((value) => resolve(value)).join(",");
      expect(out).toEqual([`--disable-extensions-except=${joined}`, `--load-extension=${joined}`]);
    }),
  );
});
