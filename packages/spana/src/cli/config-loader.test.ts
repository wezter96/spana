import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config-loader.js";
import { rejectionOf } from "../testing/rejection-of.js";

const originalCwd = process.cwd();
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-config-loader-"));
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

describe("config loader", () => {
  test("loads and resolves relative config paths", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(
      configPath,
      `export default {
        flowDir: "./flows",
        artifacts: { outputDir: "./artifacts" },
        apps: {
          android: { packageName: "com.example.app", appPath: "./builds/app.apk" },
          harmonyos: { appPath: "./builds/app.hap" },
          linux: { appPath: "./builds/linux-app" },
          macos: { appPath: "./builds/App.app" },
          windows: { appPath: "./builds/app.exe" },
          "android-tv": { packageName: "com.example.tv", appPath: "./builds/tv.apk" },
          tvos: { bundleId: "com.example.tvos", appPath: "./builds/Tv.app" }
        },
        execution: {
          web: {
            storageState: "./auth/storage-state.json",
            storybook: {
              url: "http://localhost:6006",
              iframePath: "/iframe.html"
            }
          },
          appium: {
            capabilitiesFile: "./caps.json",
            cloudProvider: "./providers/custom.ts",
            browserstack: {
              app: { path: "./uploads/browserstack.apk" },
              local: { binary: "./bin/BrowserStackLocal" }
            },
            saucelabs: {
              app: { path: "./uploads/sauce.apk" },
              connect: { binary: "./bin/sc" }
            }
          }
        },
        visualRegression: {
          baselinesDir: "./visual-baselines"
        },
        defaults: { timingsFile: "./timings/last-run.json" }
      };`,
      "utf8",
    );

    const result = await loadConfig({ configPath });

    expect(result.configPath).toBe(configPath);
    expect(result.config.flowDir).toBe(join(tempDir, "flows"));
    expect(result.config.artifacts?.outputDir).toBe(join(tempDir, "artifacts"));
    expect(result.config.apps?.android?.appPath).toBe(join(tempDir, "builds", "app.apk"));
    expect(result.config.apps?.harmonyos?.appPath).toBe(join(tempDir, "builds", "app.hap"));
    expect(result.config.apps?.linux?.appPath).toBe(join(tempDir, "builds", "linux-app"));
    expect(result.config.apps?.macos?.appPath).toBe(join(tempDir, "builds", "App.app"));
    expect(result.config.apps?.windows?.appPath).toBe(join(tempDir, "builds", "app.exe"));
    expect(result.config.apps?.["android-tv"]?.appPath).toBe(join(tempDir, "builds", "tv.apk"));
    expect(result.config.apps?.tvos?.appPath).toBe(join(tempDir, "builds", "Tv.app"));
    expect(result.config.execution?.web?.storageState).toBe(
      join(tempDir, "auth", "storage-state.json"),
    );
    expect(result.config.execution?.web?.storybook).toEqual({
      url: "http://localhost:6006",
      iframePath: "/iframe.html",
    });
    expect(result.config.execution?.appium?.capabilitiesFile).toBe(join(tempDir, "caps.json"));
    expect(result.config.execution?.appium?.cloudProvider).toBe(
      join(tempDir, "providers", "custom.ts"),
    );
    expect(result.config.execution?.appium?.browserstack?.app?.path).toBe(
      join(tempDir, "uploads", "browserstack.apk"),
    );
    expect(result.config.execution?.appium?.browserstack?.local?.binary).toBe(
      join(tempDir, "bin", "BrowserStackLocal"),
    );
    expect(result.config.execution?.appium?.saucelabs?.app?.path).toBe(
      join(tempDir, "uploads", "sauce.apk"),
    );
    expect(result.config.execution?.appium?.saucelabs?.connect?.binary).toBe(
      join(tempDir, "bin", "sc"),
    );
    expect(result.config.visualRegression?.baselinesDir).toBe(join(tempDir, "visual-baselines"));
    expect(result.config.defaults?.timingsFile).toBe(join(tempDir, "timings", "last-run.json"));
  });

  test("returns an empty config when missing configs are allowed", async () => {
    const tempDir = createTempDir();
    process.chdir(tempDir);

    const result = await loadConfig({ allowMissing: true });

    expect(result).toEqual({ config: {} });
  });

  test("does not create optional path properties when their parent objects are empty", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(
      configPath,
      `export default {
        artifacts: {},
        apps: { web: {}, android: {}, harmonyos: {}, linux: {}, macos: {}, windows: {} },
        execution: { appium: {} },
        visualRegression: {},
        defaults: {}
      };`,
      "utf8",
    );

    const { config } = await loadConfig({ configPath });

    expect(Object.keys(config)).toEqual([
      "apps",
      "defaults",
      "artifacts",
      "execution",
      "visualRegression",
    ]);
    expect(Object.keys(config.apps?.web ?? {})).toEqual([]);
    expect(Object.keys(config.apps?.android ?? {})).toEqual([]);
    expect(Object.keys(config.execution ?? {})).toEqual(["appium"]);
    expect(Object.keys(config.execution?.appium ?? {})).toEqual([]);
    expect(Object.keys(config.visualRegression ?? {})).toEqual([]);
    expect(Object.keys(config.defaults ?? {})).toEqual([]);
  });

  test("missing nested appium path parents stay absent without throwing", async () => {
    const tempDir = createTempDir();
    const browserstackPath = join(tempDir, "browserstack.config.ts");
    const saucelabsPath = join(tempDir, "saucelabs.config.ts");
    writeFileSync(
      browserstackPath,
      "export default { execution: { appium: { browserstack: {} } } };\n",
      "utf8",
    );
    writeFileSync(
      saucelabsPath,
      "export default { execution: { appium: { saucelabs: {} } } };\n",
      "utf8",
    );

    const browserstack = await loadConfig({ configPath: browserstackPath });
    const saucelabs = await loadConfig({ configPath: saucelabsPath });

    expect(Object.keys(browserstack.config.execution?.appium?.browserstack ?? {})).toEqual([]);
    expect(browserstack.config.execution?.appium?.saucelabs).toBeUndefined();
    expect(Object.keys(saucelabs.config.execution?.appium?.saucelabs ?? {})).toEqual([]);
    expect(saucelabs.config.execution?.appium?.browserstack).toBeUndefined();
  });

  test("resolves explicit relative config paths from the supplied cwd", async () => {
    const tempDir = createTempDir();
    writeFileSync(join(tempDir, "custom.config.ts"), "export default {};\n", "utf8");

    const result = await loadConfig({ cwd: tempDir, configPath: "custom.config.ts" });

    expect(result.configPath).toBe(join(tempDir, "custom.config.ts"));
  });

  test("explicit missing config paths fail even when missing configs are allowed", async () => {
    const tempDir = createTempDir();
    const missing = join(tempDir, "missing.config.ts");

    expect(
      await rejectionOf(loadConfig({ cwd: tempDir, configPath: missing, allowMissing: true })),
    ).toBe(`Config file not found: ${missing}`);
  });

  test("missing default configs report both candidates", async () => {
    const tempDir = createTempDir();

    expect(await rejectionOf(loadConfig({ cwd: tempDir }))).toBe(
      `No config file found. Looked in: ${join(tempDir, "spana.config.ts")}, ${join(tempDir, "packages", "spana", "spana.config.ts")}`,
    );
  });

  test("discovers the default config in the supplied cwd", async () => {
    const tempDir = createTempDir();
    writeFileSync(
      join(tempDir, "spana.config.ts"),
      'export default { flowDir: "./flows" };\n',
      "utf8",
    );

    const result = await loadConfig({ cwd: tempDir });

    expect(result.configPath).toBe(join(tempDir, "spana.config.ts"));
    expect(result.config.flowDir).toBe(join(tempDir, "flows"));
  });

  test("accepts direct named exports as the raw config object", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(configPath, 'export const flowDir = "./flows";\n', "utf8");

    expect((await loadConfig({ configPath })).config.flowDir).toBe(join(tempDir, "flows"));
  });

  test("wraps config import failures with the config path", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(configPath, "export default { broken: ; };\n", "utf8");

    expect(await rejectionOf(loadConfig({ configPath }))).toContain(
      `Failed to load config at ${configPath}:`,
    );
  });

  test("preserves non-validation errors thrown while reading hostile config values", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(
      configPath,
      'export default { get platforms() { throw new Error("hostile getter"); } };\n',
      "utf8",
    );

    expect(await rejectionOf(loadConfig({ configPath }))).toBe("hostile getter");
  });

  test("throws a formatted validation error for invalid configs", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(
      configPath,
      `export default {
        platforms: ["tvOS"],
        reporters: ["console"]
      };`,
      "utf8",
    );

    expect(await rejectionOf(loadConfig({ configPath }))).toContain(
      `Config validation failed for ${configPath}:\n- platforms.0: Invalid option: expected one of "web"|"android"|"ios"`,
    );
  });

  test("resolves web and iOS app paths plus timings files exactly", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(
      configPath,
      `export default {
        apps: {
          web: { url: "http://localhost:3000", appPath: "./web-fixture" },
          ios: { bundleId: "com.example.app", appPath: "./builds/app.app" }
        },
        defaults: { timingsFile: "./timings.json" }
      };`,
      "utf8",
    );

    const result = await loadConfig({ configPath });
    expect(result.config.apps?.web?.appPath).toBe(join(tempDir, "web-fixture"));
    expect(result.config.apps?.ios?.appPath).toBe(join(tempDir, "builds", "app.app"));
    expect(result.config.defaults?.timingsFile).toBe(join(tempDir, "timings.json"));
  });

  test("keeps absolute paths unchanged and does not synthesize absent path objects", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    const absoluteFlowDir = join(tempDir, "absolute-flows");
    writeFileSync(
      configPath,
      `export default { flowDir: ${JSON.stringify(absoluteFlowDir)} };`,
      "utf8",
    );

    const result = await loadConfig({ configPath });
    expect(result.config.flowDir).toBe(absoluteFlowDir);
    expect(result.config.artifacts).toBeUndefined();
    expect(result.config.apps).toBeUndefined();
    expect(result.config.execution).toBeUndefined();
    expect(result.config.visualRegression).toBeUndefined();
    expect(result.config.defaults).toBeUndefined();
  });

  test("uses default candidate order and reports exact missing-config errors", async () => {
    const tempDir = createTempDir();
    writeFileSync(join(tempDir, "spana.config.ts"), `export default { flowDir: "root" };`, "utf8");
    const nestedDir = join(tempDir, "packages", "spana");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(
      join(nestedDir, "spana.config.ts"),
      `export default { flowDir: "nested" };`,
      "utf8",
    );

    const found = await loadConfig({ cwd: tempDir });
    expect(found.configPath).toBe(join(tempDir, "spana.config.ts"));
    expect(found.config.flowDir).toBe(join(tempDir, "root"));

    const explicitMissing = join(tempDir, "missing.config.ts");
    expect(await rejectionOf(loadConfig({ configPath: explicitMissing }))).toBe(
      `Config file not found: ${explicitMissing}`,
    );
    expect(await rejectionOf(loadConfig({ cwd: tempDir, configPath: "missing.config.ts" }))).toBe(
      `Config file not found: ${join(tempDir, "missing.config.ts")}`,
    );
  });

  test("explicit missing config paths still fail when missing configs are allowed", async () => {
    const tempDir = createTempDir();
    const missing = join(tempDir, "missing.config.ts");
    expect(await rejectionOf(loadConfig({ configPath: missing, allowMissing: true }))).toBe(
      `Config file not found: ${missing}`,
    );
  });

  test("reports the exact default search paths when no config exists", async () => {
    const tempDir = createTempDir();
    expect(await rejectionOf(loadConfig({ cwd: tempDir }))).toBe(
      `No config file found. Looked in: ${join(tempDir, "spana.config.ts")}, ${join(tempDir, "packages", "spana", "spana.config.ts")}`,
    );
  });

  test("wraps config import failures with the exact path", async () => {
    const tempDir = createTempDir();
    const configPath = join(tempDir, "spana.config.ts");
    writeFileSync(configPath, "export default {", "utf8");

    expect(await rejectionOf(loadConfig({ configPath }))).toContain(
      `Failed to load config at ${configPath}:`,
    );
  });
});
