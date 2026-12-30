import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import { SauceLabsProvider } from "./saucelabs.js";

let fixtureDir = "";
let binaryPath = "";
let argsPath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "spana-sauce-region-"));
  binaryPath = join(fixtureDir, "fake-sc");
  argsPath = join(fixtureDir, "args.txt");
  writeFileSync(
    binaryPath,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsPath)}\necho 'Sauce Connect is up'\nexec sleep 1000\n`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe("Sauce Labs region resolution", () => {
  test("passes the exact regional data-center id to Sauce Connect", async () => {
    const provider = new SauceLabsProvider();
    const helper = provider.createHelper(
      "https://user:pass@ondemand.eu-central-1.saucelabs.com/wd/hub",
      uncheckedCast<AppiumExecutionConfig>({
        saucelabs: {
          connect: {
            enabled: true,
            binary: binaryPath,
            tunnelName: "contract-tunnel",
          },
        },
      }),
    );
    try {
      const caps = await helper.prepareCapabilities("ios", {}, undefined);
      expect(caps).toEqual({ "sauce:options": { tunnelName: "contract-tunnel" } });
      expect(readFileSync(argsPath, "utf8").trim().split("\n")).toEqual([
        "run",
        "--username",
        "user",
        "--access-key",
        "pass",
        "--region",
        "eu-central-1",
        "--tunnel-name",
        "contract-tunnel",
      ]);
    } finally {
      await helper.cleanup();
    }
  });
});
