import { afterAll, beforeEach, describe, expect, test } from "bun:test";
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
import { PassThrough, Writable } from "node:stream";
import { generateConfig, runInitCommand } from "./init-command.js";

const originalCwd = process.cwd();
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "spana-init-command-")));
  tempDirs.push(dir);
  return dir;
}

async function runWizard(tempDir: string, answers: string[]): Promise<boolean> {
  process.chdir(tempDir);
  const input = new PassThrough();
  let index = 0;
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      const answer = answers[index];
      index += 1;
      if (answer !== undefined) input.write(`${answer}\n`);
      callback();
    },
  });
  try {
    return await runInitCommand({ force: false, input, output });
  } finally {
    input.destroy();
    output.destroy();
  }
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

describe("init command scaffolding", () => {
  test("escapes prompted values inside the generated TypeScript config", () => {
    const hostile = 'x"; throw new Error("injected"); //\\nnext';
    const config = generateConfig({
      web: true,
      android: true,
      ios: true,
      webUrl: hostile,
      androidPackage: hostile,
      iosBundleId: hostile,
    });

    expect(config).toContain(`url: ${JSON.stringify(hostile)} },`);
    expect(config).toContain(`packageName: ${JSON.stringify(hostile)} },`);
    expect(config).toContain(`bundleId: ${JSON.stringify(hostile)} },`);
    expect(config).not.toContain('throw new Error("injected"); //\nnext";');
  });

  test("emits only the selected platform blocks in order", () => {
    const webOnly = generateConfig({
      web: true,
      android: false,
      ios: false,
      webUrl: "http://localhost:3000",
      androidPackage: "",
      iosBundleId: "",
    });
    expect(webOnly).toBe(`import { defineConfig } from "spana-test";

export default defineConfig({
  apps: {
    web: { url: "http://localhost:3000" },
  },
  platforms: ["web"],
  flowDir: "./flows",
  reporters: ["console"],
  defaults: {
    waitTimeout: 5_000,
  },
});
`);

    const mobileOnly = generateConfig({
      web: false,
      android: true,
      ios: true,
      webUrl: "",
      androidPackage: "com.example.android",
      iosBundleId: "com.example.ios",
    });
    expect(mobileOnly).toContain('platforms: ["android", "ios"]');
    expect(mobileOnly).toContain('android: { packageName: "com.example.android" },');
    expect(mobileOnly).toContain('ios: { bundleId: "com.example.ios" },');
    expect(mobileOnly).not.toContain("url:");
  });
});

describe("runInitCommand capacitor preset", () => {
  test("writes the five-target preset config and sign-in flow", async () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);

    expect(await runInitCommand({ force: false, preset: "capacitor-web-first" })).toBe(true);
    const config = readFileSync(join(tempDir, "spana.config.ts"), "utf8");
    const flow = readFileSync(join(tempDir, "flows", "sign-in.flow.ts"), "utf8");
    expect(config).toContain('platforms: ["web", "android", "ios", "electron", "electrobun"]');
    expect(config).toContain("bridge: { enabled: true, port: 9333 }");
    expect(config).toContain("warmDaemons: { enabled: true, reuseSession: true }");
    expect(config).toContain('renderer: "native"');
    expect(flow).toContain("OAuth sign-in across web, Capacitor, Electron, and Electrobun");
    expect(flow).toContain("systemUI");
    expect(flow).toContain('testID: "profile-id"');
  });

  test("refuses to overwrite an existing config without force", async () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    writeFileSync(join(tempDir, "spana.config.ts"), "// manual config", "utf8");

    expect(await runInitCommand({ force: false, preset: "capacitor-web-first" })).toBe(false);
    expect(readFileSync(join(tempDir, "spana.config.ts"), "utf8")).toBe("// manual config");
    expect(existsSync(join(tempDir, "flows"))).toBe(false);
  });

  test("returns false without partial config when the flows path is not a directory", async () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    writeFileSync(join(tempDir, "flows"), "occupied", "utf8");

    expect(await runInitCommand({ force: false, preset: "capacitor-web-first" })).toBe(false);
    expect(existsSync(join(tempDir, "spana.config.ts"))).toBe(false);
  });

  test("preserves an existing preset flow without force and overwrites it with force", async () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);
    mkdirSync(join(tempDir, "flows"), { recursive: true });
    const flowPath = join(tempDir, "flows", "sign-in.flow.ts");
    writeFileSync(flowPath, "// manual flow", "utf8");

    expect(await runInitCommand({ force: false, preset: "capacitor-web-first" })).toBe(true);
    expect(readFileSync(flowPath, "utf8")).toBe("// manual flow");

    expect(await runInitCommand({ force: true, preset: "capacitor-web-first" })).toBe(true);
    expect(readFileSync(flowPath, "utf8")).toContain("OAuth sign-in");
  });
});

describe("runInitCommand interactive wizard", () => {
  test("collects and trims custom answers for every selected platform", async () => {
    const tempDir = createTempDir();
    const result = await runWizard(tempDir, [
      "y",
      "yes",
      "",
      "  http://localhost:4444  ",
      "  com.example.android  ",
      "  com.example.ios  ",
    ]);

    expect(result).toBe(true);
    const config = readFileSync(join(tempDir, "spana.config.ts"), "utf8");
    expect(config).toContain('web: { url: "http://localhost:4444" },');
    expect(config).toContain('android: { packageName: "com.example.android" },');
    expect(config).toContain('ios: { bundleId: "com.example.ios" },');
    expect(config).toContain('platforms: ["web", "android", "ios"]');
    const flow = readFileSync(join(tempDir, "flows", "example.flow.ts"), "utf8");
    expect(flow).toContain('platforms: ["web", "android", "ios"]');
  });

  test("uses the default web URL and skips unselected platform prompts", async () => {
    const tempDir = createTempDir();
    const result = await runWizard(tempDir, ["y", "n", "N", ""]);

    expect(result).toBe(true);
    const config = readFileSync(join(tempDir, "spana.config.ts"), "utf8");
    expect(config).toContain('web: { url: "http://localhost:3000" },');
    expect(config).toContain('platforms: ["web"]');
    expect(config).not.toContain("packageName");
    expect(config).not.toContain("bundleId");
  });

  test("collects Android answers without consuming them as web answers", async () => {
    const tempDir = createTempDir();
    const result = await runWizard(tempDir, ["n", "y", "n", "com.example.only-android"]);

    expect(result).toBe(true);
    const config = readFileSync(join(tempDir, "spana.config.ts"), "utf8");
    expect(config).toContain('android: { packageName: "com.example.only-android" },');
    expect(config).toContain('platforms: ["android"]');
    expect(config).not.toContain("url:");
    expect(config).not.toContain("bundleId");
    const flow = readFileSync(join(tempDir, "flows", "example.flow.ts"), "utf8");
    expect(flow).toContain('platforms: ["android"]');
    expect(flow).not.toContain('"false"');
  });

  test("returns false without writing files when no platform is selected", async () => {
    const tempDir = createTempDir();
    const result = await runWizard(tempDir, [" n ", "N", "n"]);

    expect(result).toBe(false);
    expect(existsSync(join(tempDir, "spana.config.ts"))).toBe(false);
    expect(existsSync(join(tempDir, "flows"))).toBe(false);
  });

  test("preserves an existing example flow without force", async () => {
    const tempDir = createTempDir();
    mkdirSync(join(tempDir, "flows"), { recursive: true });
    const flowPath = join(tempDir, "flows", "example.flow.ts");
    writeFileSync(flowPath, "// manual example", "utf8");

    const result = await runWizard(tempDir, ["y", "n", "n", ""]);

    expect(result).toBe(true);
    expect(readFileSync(flowPath, "utf8")).toBe("// manual example");
  });
});
