import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { BrowserStackProvider } from "./browserstack.js";

let fixtureDir = "";
let binaryPath = "";
let compactReadyBinaryPath = "";
let argsPath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "spana-browserstack-contracts-"));
  binaryPath = join(fixtureDir, "fake-browserstack-local");
  argsPath = join(fixtureDir, "args.txt");
  writeFileSync(
    binaryPath,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsPath)}\necho Connected\nexec sleep 1000\n`,
    { mode: 0o755 },
  );
  compactReadyBinaryPath = join(fixtureDir, "fake-browserstack-local-compact");
  writeFileSync(
    compactReadyBinaryPath,
    `#!/bin/sh\necho 'local testing is running'\nexec sleep 1000\n`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("BrowserStack local option contracts", () => {
  test("passes decoded credentials, identifier, and extra args to the tunnel binary exactly", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user%40example.com:p%40ss%3Aword@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: {
          local: {
            enabled: true,
            binary: binaryPath,
            identifier: "configured-local",
            args: ["--verbose", "--force-local"],
          },
        },
      }),
    );
    try {
      expect(await helper.prepareCapabilities("android", {}, undefined)).toEqual({
        "bstack:options": { local: true, localIdentifier: "configured-local" },
      });
      expect(readFileSync(argsPath, "utf8").trim().split("\n")).toEqual([
        "--key",
        "p@ss:word",
        "--local-identifier",
        "configured-local",
        "--verbose",
        "--force-local",
      ]);
    } finally {
      await helper.cleanup();
    }
  });

  test("omits the local identifier key exactly when using the default tunnel", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: binaryPath } },
      }),
    );
    try {
      const caps = await helper.prepareCapabilities("android", {}, undefined);
      expect(caps).toEqual({ "bstack:options": { local: true } });
      expect(Object.keys(uncheckedCast<Record<string, unknown>>(caps["bstack:options"]))).toEqual([
        "local",
      ]);
      expect(readFileSync(argsPath, "utf8").trim().split("\n")).toEqual(["--key", "pass"]);
    } finally {
      await helper.cleanup();
    }
  });

  test("returns capability input unchanged when no helper is configured", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({}),
    );
    const caps = { platformName: "Android" };
    expect(Object.is(await helper.prepareCapabilities("android", caps, undefined), caps)).toBe(
      true,
    );
    await helper.cleanup();
  });

  test("rejects missing local credentials with the BrowserStack context", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user-only@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: binaryPath } },
      }),
    );
    expect(await rejectionOf(helper.prepareCapabilities("android", {}, undefined))).toBe(
      "BrowserStack helper features require credentials in execution.appium.serverUrl.",
    );
  });

  test("accepts the compact BrowserStack readiness wording", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: compactReadyBinaryPath } },
      }),
    );
    try {
      expect(await helper.prepareCapabilities("android", {}, undefined)).toEqual({
        "bstack:options": { local: true },
      });
    } finally {
      await helper.cleanup();
    }
  });

  test("does not resolve an app when neither managed nor execution config supplies a path", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({ browserstack: {} }),
    );
    const caps = await helper.prepareCapabilities("android", {}, undefined);
    expect(caps).toEqual({});
  });

  test("reports active and requested local identifiers exactly", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: binaryPath } },
      }),
    );
    try {
      await helper.prepareCapabilities("android", {}, undefined);
      expect(
        await rejectionOf(
          helper.prepareCapabilities(
            "android",
            { "bstack:options": { localIdentifier: "other" } },
            undefined,
          ),
        ),
      ).toBe(
        'BrowserStack local tunnel already uses local identifier "(default)" and cannot also prepare "other".',
      );
    } finally {
      await helper.cleanup();
    }
  });

  test("rejects malformed capability local identifiers before starting a tunnel", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: "/definitely/missing" } },
      }),
    );
    for (const localIdentifier of [0, false, null, ""]) {
      expect(
        await rejectionOf(
          helper.prepareCapabilities(
            "android",
            { "bstack:options": { localIdentifier } },
            undefined,
          ),
        ),
      ).toBe("BrowserStack local identifier must be a non-empty string.");
    }
  });

  test("rejects an empty configured local identifier before starting a tunnel", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      "https://user:pass@hub-cloud.browserstack.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: { local: { enabled: true, binary: "/definitely/missing", identifier: "" } },
      }),
    );
    expect(await rejectionOf(helper.prepareCapabilities("android", {}, undefined))).toBe(
      "BrowserStack local identifier must be a non-empty string.",
    );
  });
});

describe("BrowserStack metadata contracts", () => {
  test("extracts only own string metadata and ignores malformed option containers", () => {
    const provider = new BrowserStackProvider();
    const arrayOptions = ["build"];
    Object.assign(arrayOptions, { buildName: "array-build", projectName: "array-project" });
    for (const options of [null, "bad", arrayOptions]) {
      const meta: Record<string, string> = {};
      provider.extractMeta("session", { "bstack:options": options }, meta);
      expect(meta).toEqual({ sessionId: "session" });
    }

    const inherited = Object.create({ buildName: "inherited", projectName: "inherited" });
    inherited.projectName = "own-project";
    inherited.other = true;
    const meta: Record<string, string> = {};
    provider.extractMeta("session", { "bstack:options": inherited }, meta);
    expect(meta).toEqual({ sessionId: "session", projectName: "own-project" });

    const nonStrings: Record<string, string> = {};
    provider.extractMeta(
      "session",
      { "bstack:options": { buildName: 4, projectName: false } },
      nonStrings,
    );
    expect(nonStrings).toEqual({ sessionId: "session" });
  });
});
