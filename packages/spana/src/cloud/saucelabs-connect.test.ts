import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { SauceLabsProvider } from "./saucelabs.js";

let fixtureDir = "";
let binaryPath = "";
let startsPath = "";
let flakyBinaryPath = "";
let flakyStartsPath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "spana-sauce-connect-"));
  binaryPath = join(fixtureDir, "fake-sc");
  startsPath = join(fixtureDir, "starts.txt");
  writeFileSync(
    binaryPath,
    `#!/bin/sh\necho start >> ${JSON.stringify(startsPath)}\necho 'Sauce Connect is up'\nexec sleep 1000\n`,
    { mode: 0o755 },
  );

  flakyBinaryPath = join(fixtureDir, "flaky-sc");
  flakyStartsPath = join(fixtureDir, "flaky-starts.txt");
  const flakyFailureMarkerPath = join(fixtureDir, "failed-once");
  writeFileSync(
    flakyBinaryPath,
    `#!/bin/sh\necho start >> ${JSON.stringify(flakyStartsPath)}\nif [ ! -f ${JSON.stringify(flakyFailureMarkerPath)} ]; then\n  touch ${JSON.stringify(flakyFailureMarkerPath)}\n  echo startup boom >&2\n  exit 1\nfi\necho 'Sauce Connect is up'\nexec sleep 1000\n`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function connectHelper(binary: string, tunnelName = "configured-tunnel") {
  return new SauceLabsProvider().createHelper(
    "https://user:pass@ondemand.eu-central-1.saucelabs.com/wd/hub",
    uncheckedCast<AppiumExecutionConfig>({
      saucelabs: {
        connect: { enabled: true, binary, tunnelName },
      },
    }),
  );
}

describe("Sauce Connect lifecycle", () => {
  test("shares one in-flight tunnel across concurrent capability preparation", async () => {
    const helper = connectHelper(binaryPath);
    try {
      const [first, second] = await Promise.all([
        helper.prepareCapabilities("ios", {}, undefined),
        helper.prepareCapabilities("ios", {}, undefined),
      ]);
      expect(first).toEqual({ "sauce:options": { tunnelName: "configured-tunnel" } });
      expect(second).toEqual(first);
      expect(readFileSync(startsPath, "utf8").trim().split("\n")).toEqual(["start"]);
    } finally {
      await helper.cleanup();
    }
  });

  test("rejects capabilities for a different tunnel name than the active tunnel", async () => {
    const helper = connectHelper(binaryPath);
    try {
      await helper.prepareCapabilities("ios", {}, undefined);
      expect(
        await rejectionOf(
          helper.prepareCapabilities(
            "ios",
            { "sauce:options": { tunnelName: "other-tunnel" } },
            undefined,
          ),
        ),
      ).toContain('Sauce Connect tunnel already uses tunnel name "configured-tunnel"');
    } finally {
      await helper.cleanup();
    }
  });

  test("retries tunnel startup after a transient failure", async () => {
    const helper = connectHelper(flakyBinaryPath);
    try {
      expect(await rejectionOf(helper.prepareCapabilities("ios", {}, undefined))).toContain(
        "Sauce Connect exited before it became ready",
      );
      const caps = await helper.prepareCapabilities("ios", {}, undefined);
      expect(caps).toEqual({ "sauce:options": { tunnelName: "configured-tunnel" } });
      expect(readFileSync(flakyStartsPath, "utf8").trim().split("\n")).toEqual(["start", "start"]);
    } finally {
      await helper.cleanup();
    }
  });
});
