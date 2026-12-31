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
let startsPath = "";
let flakyBinaryPath = "";
let flakyStartsPath = "";

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "spana-browserstack-local-"));
  binaryPath = join(fixtureDir, "fake-browserstack-local");
  startsPath = join(fixtureDir, "starts.txt");
  writeFileSync(
    binaryPath,
    `#!/bin/sh\necho start >> ${JSON.stringify(startsPath)}\necho Connected\nexec sleep 1000\n`,
    { mode: 0o755 },
  );

  flakyBinaryPath = join(fixtureDir, "flaky-browserstack-local");
  flakyStartsPath = join(fixtureDir, "flaky-starts.txt");
  const flakyFailureMarkerPath = join(fixtureDir, "failed-once");
  writeFileSync(
    flakyBinaryPath,
    `#!/bin/sh\necho start >> ${JSON.stringify(flakyStartsPath)}\nif [ ! -f ${JSON.stringify(flakyFailureMarkerPath)} ]; then\n  touch ${JSON.stringify(flakyFailureMarkerPath)}\n  echo startup boom >&2\n  exit 1\nfi\necho Connected\nexec sleep 1000\n`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function localHelper(binary: string, identifier?: string) {
  return new BrowserStackProvider().createHelper(
    "https://user:pass@hub-cloud.browserstack.com/wd/hub",
    uncheckedCast<AppiumExecutionConfig>({
      browserstack: {
        local: { enabled: true, binary, ...(identifier ? { identifier } : {}) },
      },
    }),
  );
}

describe("BrowserStack Local lifecycle", () => {
  test("shares one in-flight local tunnel across concurrent capability preparation", async () => {
    const helper = localHelper(binaryPath);
    try {
      const [first, second] = await Promise.all([
        helper.prepareCapabilities("android", {}, undefined),
        helper.prepareCapabilities("android", {}, undefined),
      ]);
      expect(first).toEqual({ "bstack:options": { local: true } });
      expect(second).toEqual(first);
      expect(readFileSync(startsPath, "utf8").trim().split("\n")).toEqual(["start"]);
    } finally {
      await helper.cleanup();
    }
  });

  test("retries tunnel startup after a transient failure", async () => {
    const helper = localHelper(flakyBinaryPath);
    try {
      expect(await rejectionOf(helper.prepareCapabilities("android", {}, undefined))).toContain(
        "BrowserStack Local exited before it became ready",
      );
      const caps = await helper.prepareCapabilities("android", {}, undefined);
      expect(caps).toEqual({ "bstack:options": { local: true } });
      expect(readFileSync(flakyStartsPath, "utf8").trim().split("\n")).toEqual(["start", "start"]);
    } finally {
      await helper.cleanup();
    }
  });
  test("rejects capabilities for a different local identifier than the active tunnel", async () => {
    const helper = localHelper(binaryPath, "configured-local");
    try {
      await helper.prepareCapabilities("android", {}, undefined);
      expect(
        await rejectionOf(
          helper.prepareCapabilities(
            "android",
            { "bstack:options": { localIdentifier: "other-local" } },
            undefined,
          ),
        ),
      ).toContain('BrowserStack local tunnel already uses local identifier "configured-local"');
    } finally {
      await helper.cleanup();
    }
  });
});
