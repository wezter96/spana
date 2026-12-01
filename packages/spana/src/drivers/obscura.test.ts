import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installObscura, launchObscura, obscuraInstallDir } from "./obscura.js";
import {
  buildEngineConfig,
  getWebLaunchGroupKey,
  resolveCdpWarmBrowser,
  resolveWebEngine,
} from "../runtime/local.js";
import type { ProvConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";

describe('engine "obscura"', () => {
  let dir: string;
  const saved = { browsers: process.env["SPANA_BROWSERS_PATH"], path: process.env["PATH"] };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "spana-obscura-test-"));
    process.env["SPANA_BROWSERS_PATH"] = dir;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved.browsers === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = saved.browsers;
    process.env["PATH"] = saved.path;
  });

  test("a download whose checksum does not match is refused and leaves nothing in the cache", async () => {
    const fetchFn = (async () =>
      new Response("not the release archive")) as unknown as typeof fetch;
    const supported = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"];
    if (!supported.includes(`${process.platform}-${process.arch}`)) return;
    expect(await rejectionOf(installObscura({ fetchFn }))).toMatch(/refusing to install/);
    expect(existsSync(obscuraInstallDir())).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith(".install-"))).toEqual([]);
  });

  test("a missing binary is an error that names spana install obscura (no Chromium fallback)", async () => {
    process.env["PATH"] = dir;
    expect(await rejectionOf(launchObscura())).toMatch(/spana install obscura/);
  });

  test("runs on the Direct CDP path, never warm, in its own launch group", () => {
    const obscura = { execution: { web: { engine: "obscura", warmBrowser: true } } } as ProvConfig;
    const chromium = { execution: { web: { engine: "cdp", warmBrowser: false } } } as ProvConfig;
    expect(resolveWebEngine(obscura)).toBe("cdp");
    expect(resolveCdpWarmBrowser(obscura)).toBe(false);
    expect(getWebLaunchGroupKey(obscura)).not.toBe(getWebLaunchGroupKey(chromium));
  });

  test("taps skip the animation-frame wait on obscura unless the config or env sets it", () => {
    const savedFrames = process.env["SPANA_ACTION_STABLE_FRAMES"];
    delete process.env["SPANA_ACTION_STABLE_FRAMES"];
    try {
      const frames = (config: ProvConfig) =>
        buildEngineConfig("", "web", JSON.parse, config).coordinatorConfig.defaults
          ?.actionStableFrames;
      const obscura = { execution: { web: { engine: "obscura" } } } as ProvConfig;
      expect(frames(obscura)).toBe(0);
      expect(frames({ execution: { web: { engine: "cdp" } } } as ProvConfig)).toBeUndefined();
      expect(frames({ ...obscura, defaults: { actionStableFrames: 2 } } as ProvConfig)).toBe(2);
      process.env["SPANA_ACTION_STABLE_FRAMES"] = "1";
      expect(frames(obscura)).toBeUndefined();
    } finally {
      if (savedFrames === undefined) delete process.env["SPANA_ACTION_STABLE_FRAMES"];
      else process.env["SPANA_ACTION_STABLE_FRAMES"] = savedFrames;
    }
  });
});
