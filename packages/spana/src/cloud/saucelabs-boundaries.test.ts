import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import { SauceLabsProvider } from "./saucelabs.js";

const appiumUrl = "https://user:pass@ondemand.us-west-1.saucelabs.com/wd/hub";

function helperWith(config: Record<string, unknown>) {
  const provider = new SauceLabsProvider();
  return provider.createHelper(
    appiumUrl,
    uncheckedCast<AppiumExecutionConfig>({ saucelabs: config }),
  );
}

describe("Sauce Labs prepareCapabilities boundaries", () => {
  test("returns capabilities unchanged when no helper config exists", async () => {
    const provider = new SauceLabsProvider();
    const helper = provider.createHelper(appiumUrl, uncheckedCast<AppiumExecutionConfig>({}));
    const caps = { platformName: "iOS" };
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>(caps),
      undefined,
    );
    expect(out).toBe(caps);
  });

  test("existing sauce:options override configured options", async () => {
    const helper = helperWith({ options: { build: "config-build", shared: "config" } });
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>({
        "sauce:options": { build: "caps-build" },
      }),
      undefined,
    );
    const opts = uncheckedCast<Record<string, unknown>>(out["sauce:options"]);
    expect(opts["build"]).toBe("caps-build");
    expect(opts["shared"]).toBe("config");
  });

  test("empty merged options add no sauce:options key", async () => {
    const helper = helperWith({});
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>({ platformName: "iOS" }),
      undefined,
    );
    expect("sauce:options" in uncheckedCast<Record<string, unknown>>(out)).toBe(false);
  });

  test("managed app id sets appium:app without an upload", async () => {
    const helper = helperWith({ app: { id: "storage:abc123" } });
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>({}),
      undefined,
    );
    expect(out["appium:app"]).toBe("storage:abc123");
  });

  test("an existing appium:app is never overwritten", async () => {
    const helper = helperWith({ app: { id: "storage:abc123" } });
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>({ "appium:app": "storage:existing" }),
      undefined,
    );
    expect(out["appium:app"]).toBe("storage:existing");
  });

  test("input capabilities are not mutated", async () => {
    const helper = helperWith({ options: { build: "b" }, app: { id: "storage:x" } });
    const caps = uncheckedCast<Record<string, unknown>>({ platformName: "iOS" });
    await helper.prepareCapabilities("ios", caps, undefined);
    expect(caps["sauce:options"]).toBe(undefined);
    expect(caps["appium:app"]).toBe(undefined);
  });

  test("cleanup is a no-op when no tunnel ever started", async () => {
    const helper = helperWith({});
    await helper.cleanup();
    await helper.cleanup();
  });

  test("tunnel options merge does not throw with disabled connect", async () => {
    const helper = helperWith({ connect: { enabled: false }, options: { x: 1 } });
    const out = await helper.prepareCapabilities(
      "ios",
      uncheckedCast<Record<string, unknown>>({}),
      undefined,
    );
    const opts = uncheckedCast<Record<string, unknown>>(out["sauce:options"]);
    expect(opts["x"]).toBe(1);
    expect("tunnelName" in opts).toBe(false);
  });
});

describe("Sauce Labs extractMeta boundaries", () => {
  function extract(caps: Record<string, unknown>) {
    const meta: Record<string, string> = {};
    new SauceLabsProvider().extractMeta(
      "session-1",
      uncheckedCast<Record<string, unknown>>(caps),
      meta,
    );
    return meta;
  }

  test("session id is always recorded", () => {
    expect(extract({})["sessionId"]).toBe("session-1");
  });

  test("build and name strings are extracted from sauce options", () => {
    const meta = extract({ "sauce:options": { build: "b-1", name: "n-1" } });
    expect(meta["build"]).toBe("b-1");
    expect(meta["name"]).toBe("n-1");
  });

  test("non-string build and name are ignored", () => {
    const meta = extract({ "sauce:options": { build: 7, name: null } });
    expect("build" in meta).toBe(false);
    expect("name" in meta).toBe(false);
  });

  test("non-record sauce options contribute nothing", () => {
    const meta = extract({ "sauce:options": "not-a-record" });
    expect("build" in meta).toBe(false);
  });
});

describe("Sauce Connect region derivation", () => {
  async function sauceConnectArgs(host: string): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), "spana-sauce-args-"));
    const argsFile = join(dir, "args.txt");
    const binary = join(dir, "fake-sc");
    writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\necho 'Sauce Connect is up'\nexec sleep 1000\n`,
      { mode: 0o755 },
    );
    const provider = new SauceLabsProvider();
    const helper = provider.createHelper(
      `https://user:pass@${host}/wd/hub`,
      uncheckedCast<AppiumExecutionConfig>({
        saucelabs: { connect: { enabled: true, binary, tunnelName: "t" } },
      }),
    );
    try {
      await helper.prepareCapabilities("ios", {}, undefined);
      return readFileSync(argsFile, "utf8").trim().split("\n");
    } finally {
      await helper.cleanup();
    }
  }

  test("a hostname without a regional prefix falls back to us-west", async () => {
    const args = await sauceConnectArgs("ondemand.saucelabs.com");
    const idx = args.indexOf("--region");
    expect(args[idx + 1]).toBe("us-west");
  });

  test("multi-digit region suffixes strip fully for Sauce Connect", async () => {
    const args = await sauceConnectArgs("ondemand.us-east-4.saucelabs.com");
    const idx = args.indexOf("--region");
    expect(args[idx + 1]).toBe("us-east");
  });

  test("the api region regex requires the ondemand prefix shape", async () => {
    const args = await sauceConnectArgs("evil-ondemand.eu-central-1.saucelabs.com");
    const idx = args.indexOf("--region");
    expect(args[idx + 1]).toBe("us-west");
  });
});
