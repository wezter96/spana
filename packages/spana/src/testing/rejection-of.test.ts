import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { rejectionOf } from "./rejection-of.js";

const packagesDir = join(import.meta.dir, "../../..");

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith("."))
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(full));
    else if (/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("rejectionOf", () => {
  test("resolves with the rejection's message", async () => {
    expect(await rejectionOf(Promise.reject(new Error("boom")))).toBe("boom");
    expect(await rejectionOf(Promise.reject("plain"))).toBe("plain");
  });

  test("fails when the promise resolves", async () => {
    const outcome = await rejectionOf(Promise.resolve(1)).then(
      () => "resolved",
      (e: unknown) => String(e),
    );
    expect(outcome).toContain("Expected the promise to reject");
  });

  test("no test in the repo uses bun's blocking expect(promise).rejects / .resolves", () => {
    const offenders = testFiles(packagesDir).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(packagesDir, file)}:${i + 1}` }))
        .filter(({ line }) => /^\s*\)?\.(rejects|resolves)\.|\)\.(rejects|resolves)\./.test(line))
        .map(({ at }) => at),
    );
    expect(offenders).toEqual([]);
  });
});
