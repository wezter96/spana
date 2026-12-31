import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInitFlowCommand, toFlowFileName } from "./init-flow-command.js";
import { generateFlowTemplate, isFlowStubPreset, isInitPreset } from "./scaffolds.js";

const originalCwd = process.cwd();
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "spana-init-flow-")));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  process.chdir(originalCwd);
});

afterAll(() => {
  process.chdir(originalCwd);
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runInitFlowCommand", () => {
  test("creates a smoke flow file with default preset", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "flows", "login-smoke.flow.ts");

    const lines: string[] = [];
    const result = runInitFlowCommand({
      name: "login smoke",
      outputPath,
      platforms: [],
      force: false,
      log: (line) => lines.push(line),
    });

    expect(result).toBe(true);
    expect(lines).toEqual([`Created ${outputPath}`]);
    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain("flow(");
    expect(content).toContain('"login smoke"');
    expect(content).toContain('tags: ["smoke"]');
    expect(content).toContain("toBeVisible");
  });

  test("creates a flow at custom output path", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "flows", "checkout-flow.flow.ts");

    const result = runInitFlowCommand({
      name: "checkout flow",
      outputPath,
      platforms: ["web", "android"],
      tags: ["e2e", "checkout"],
      force: false,
    });

    expect(result).toBe(true);
    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain('"checkout flow"');
    expect(content).toContain('"web"');
    expect(content).toContain('"android"');
    expect(content).toContain('"e2e"');
    expect(content).toContain('"checkout"');
  });

  test("refuses to overwrite without --force", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "flows", "checkout-flow.flow.ts");

    runInitFlowCommand({ name: "checkout flow", outputPath, platforms: [], force: false });
    const lines: string[] = [];
    const result = runInitFlowCommand({
      name: "checkout flow",
      outputPath,
      platforms: [],
      force: false,
      log: (line) => lines.push(line),
    });

    expect(result).toBe(false);
    expect(lines).toEqual([`Flow file already exists at ${outputPath}. Use --force to overwrite.`]);
  });

  test("overwrites with --force", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "flows", "checkout-flow.flow.ts");

    runInitFlowCommand({ name: "first", outputPath, platforms: [], force: false });
    const result = runInitFlowCommand({ name: "second", outputPath, platforms: [], force: true });

    expect(result).toBe(true);
    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain('"second"');
  });

  test("generates blank preset", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "blank.flow.ts");

    runInitFlowCommand({
      name: "empty test",
      outputPath,
      platforms: [],
      preset: "blank",
      force: false,
    });

    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain("Write your test flow here");
    expect(content).not.toContain("toBeVisible");
  });

  test("generates auth preset", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "auth.flow.ts");

    runInitFlowCommand({
      name: "login test",
      outputPath,
      platforms: ["web"],
      preset: "auth",
      force: false,
    });

    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain("login-email-input");
    expect(content).toContain("login-password-input");
    expect(content).toContain("login-submit-button");
    expect(content).toContain("home-screen");
  });

  test("derives exact portable filenames in the current directory", () => {
    const cases = [
      ["My Flow!!", "my-flow.flow.ts"],
      ["  leading---trailing  ", "leading-trailing.flow.ts"],
      ['a/b\\c:d*e?f"g<h>i|j', "a-b-c-d-e-f-g-h-i-j.flow.ts"],
      ["Åsa Test", "åsa-test.flow.ts"],
      ["éè 123", "éè-123.flow.ts"],
    ] as const;

    for (const [name, expectedFile] of cases) {
      const tempDir = createTempDir();
      process.chdir(tempDir);
      expect(runInitFlowCommand({ name, platforms: [], force: false })).toBe(true);
      expect(existsSync(join(tempDir, "flows", expectedFile))).toBe(true);
    }
  });

  test("reuses the legacy ASCII path for existing Unicode flow scaffolds", () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    mkdirSync(join(tempDir, "flows"), { recursive: true });
    const legacyPath = join(tempDir, "flows", "sa-test.flow.ts");
    writeFileSync(legacyPath, generateFlowTemplate("Åsa Test", { platforms: [] }), "utf8");

    expect(runInitFlowCommand({ name: "Åsa Test", platforms: [], force: false })).toBe(false);
    expect(existsSync(join(tempDir, "flows", "åsa-test.flow.ts"))).toBe(false);

    expect(runInitFlowCommand({ name: "Åsa Test", platforms: [], force: true })).toBe(true);
    expect(readFileSync(legacyPath, "utf8")).toContain('"Åsa Test"');
    expect(existsSync(join(tempDir, "flows", "åsa-test.flow.ts"))).toBe(false);
  });

  test("does not overwrite a distinct ASCII-named flow that collides with Unicode input", () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    mkdirSync(join(tempDir, "flows"), { recursive: true });
    const legacyPath = join(tempDir, "flows", "sa-test.flow.ts");
    writeFileSync(legacyPath, generateFlowTemplate("Sa Test", { platforms: [] }), "utf8");

    expect(runInitFlowCommand({ name: "Åsa Test", platforms: [], force: true })).toBe(true);
    expect(readFileSync(legacyPath, "utf8")).toContain('"Sa Test"');
    expect(existsSync(join(tempDir, "flows", "åsa-test.flow.ts"))).toBe(true);
  });

  test("ignores an unreadable legacy path instead of failing the scaffold", () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    mkdirSync(join(tempDir, "flows", "sa-test.flow.ts"), { recursive: true });

    expect(runInitFlowCommand({ name: "Åsa Test", platforms: [], force: false })).toBe(true);
    expect(existsSync(join(tempDir, "flows", "åsa-test.flow.ts"))).toBe(true);
  });

  test("rejects names that cannot produce a portable default filename", () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);

    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    expect(runInitFlowCommand({ name: "!!!", platforms: [], force: false, log })).toBe(false);
    expect(runInitFlowCommand({ name: "   ", platforms: [], force: false, log })).toBe(false);
    expect(lines).toEqual([
      'Cannot derive a flow filename from "!!!". Use --output.',
      'Cannot derive a flow filename from "   ". Use --output.',
    ]);
    expect(existsSync(join(tempDir, "flows"))).toBe(false);
  });

  test("allows punctuation-only names when the output path is explicit", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "custom.flow.ts");

    expect(runInitFlowCommand({ name: "!!!", outputPath, platforms: [], force: false })).toBe(true);
    expect(readFileSync(outputPath, "utf8")).toContain('"!!!"');
  });

  test("returns false instead of throwing when forced output is a directory", () => {
    const tempDir = createTempDir();
    const outputPath = join(tempDir, "directory-output");
    mkdirSync(outputPath);

    const lines: string[] = [];
    expect(
      runInitFlowCommand({
        name: "directory output",
        outputPath,
        platforms: [],
        force: true,
        log: (line) => lines.push(line),
      }),
    ).toBe(false);
    expect(lines[0]).toStartWith(`Failed to create flow file at ${outputPath}: `);
  });

  test("returns false instead of throwing when a parent path is a file", () => {
    const tempDir = createTempDir();
    const parentFile = join(tempDir, "not-a-directory");
    writeFileSync(parentFile, "occupied", "utf8");

    expect(
      runInitFlowCommand({
        name: "parent file",
        outputPath: join(parentFile, "flow.ts"),
        platforms: [],
        force: false,
      }),
    ).toBe(false);
  });
});

describe("toFlowFileName laws", () => {
  test("filenames are lowercase, portable, trimmed, and idempotent", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 60 }), (name) => {
        const fileName = toFlowFileName(name);
        expect(fileName).toBe(fileName.toLowerCase());
        expect(fileName).not.toMatch(/[\\/<>:"|?*\p{C}]/u);
        expect(fileName).not.toMatch(/^-|-$/);
        expect(fileName).not.toContain("--");
        expect(toFlowFileName(fileName)).toBe(fileName);
      }),
    );
  });
});

describe("scaffolds", () => {
  test("isFlowStubPreset validates correctly", () => {
    expect(isFlowStubPreset("blank")).toBe(true);
    expect(isFlowStubPreset("smoke")).toBe(true);
    expect(isFlowStubPreset("auth")).toBe(true);
    expect(isFlowStubPreset("unknown")).toBe(false);
  });

  test("isInitPreset validates correctly", () => {
    expect(isInitPreset("local-web")).toBe(true);
    expect(isInitPreset("browserstack")).toBe(true);
    expect(isInitPreset("unknown")).toBe(false);
  });

  test("uses exact comma-separated config entries for tags and platforms", () => {
    const content = generateFlowTemplate("checkout flow", {
      platforms: ["web", "android"],
      tags: ["e2e", "checkout"],
      preset: "smoke",
    });

    expect(content).toContain('{ tags: ["e2e", "checkout"], platforms: ["web", "android"] }');
    expect(content).toContain('"main-screen"');
    expect(content).not.toContain("login-email-input");
  });

  test("omits empty platforms and defaults empty tags to smoke", () => {
    const content = generateFlowTemplate("empty options", {
      platforms: [],
      tags: [],
      preset: "smoke",
    });

    expect(content).toContain('{ tags: ["smoke"] }');
    expect(content).not.toContain("platforms:");
  });

  test("escapes hostile names, tags, and platforms as JSON string literals", () => {
    const hostileName = 'x"; throw new Error("name"); //\nnext';
    const hostileTag = 'tag"; throw new Error("tag"); //';
    const hostilePlatform = 'web"; throw new Error("platform"); //';
    const content = generateFlowTemplate(hostileName, {
      platforms: [hostilePlatform],
      tags: [hostileTag],
      preset: "smoke",
    });

    expect(content).toContain(`  ${JSON.stringify(hostileName)},`);
    expect(content).toContain(`tags: [${JSON.stringify(hostileTag)}]`);
    expect(content).toContain(`platforms: [${JSON.stringify(hostilePlatform)}]`);
  });
});
