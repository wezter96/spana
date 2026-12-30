import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "./unchecked-generic.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { ftlcInstallDir, installFtlc } from "./ftlc-installer.js";

test("does not execute a cached FTLC compiler whose checksum mismatches", async () => {
  if (process.platform !== "linux" || process.arch !== "x64") return;
  const root = mkdtempSync(join(tmpdir(), "spana-ftlc-installer-"));
  const previousBrowsersPath = process.env["SPANA_BROWSERS_PATH"];
  process.env["SPANA_BROWSERS_PATH"] = root;
  try {
    mkdirSync(ftlcInstallDir(), { recursive: true });
    const marker = join(root, "cached-compiler-executed");
    writeFileSync(
      join(ftlcInstallDir(), "ftlc-x64-linux"),
      `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`,
    );
    chmodSync(join(ftlcInstallDir(), "ftlc-x64-linux"), 0o755);
    const sourcePath = join(root, "invalid.cpp");
    writeFileSync(sourcePath, "this is not C++\n");

    await rejectionOf(
      installFtlc({
        sourcePath,
        fetchFn: uncheckedCast<typeof fetch>(async () => {
          throw new Error("download blocked for checksum regression test");
        }),
        log: () => {},
      }),
    );

    expect(existsSync(marker)).toBe(false);
  } finally {
    if (previousBrowsersPath === undefined) delete process.env["SPANA_BROWSERS_PATH"];
    else process.env["SPANA_BROWSERS_PATH"] = previousBrowsersPath;
    rmSync(root, { recursive: true, force: true });
  }
});
