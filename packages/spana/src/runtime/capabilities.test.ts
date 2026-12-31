import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCapabilities } from "./capabilities.js";
import { rejectionOf } from "../testing/rejection-of.js";

const createdTempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-caps-"));
  createdTempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of createdTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveCapabilities", () => {
  test("returns config capabilities when no file or CLI caps given", async () => {
    const result = await resolveCapabilities(
      { capabilities: { platformName: "Android", deviceName: "Pixel 6" } },
      {},
    );
    expect(result).toEqual({ platformName: "Android", deviceName: "Pixel 6" });
  });

  test("returns empty object when no sources are provided", async () => {
    const result = await resolveCapabilities({}, {});
    expect(result).toEqual({});
  });

  test("loads capabilities from a JSON file", async () => {
    const dir = createTempDir();
    const capsFile = join(dir, "caps.json");
    writeFileSync(capsFile, JSON.stringify({ browserName: "chrome", platformVersion: "14" }));

    const result = await resolveCapabilities({}, { capsPath: capsFile });
    expect(result).toEqual({ browserName: "chrome", platformVersion: "14" });
  });

  test("uses config capabilitiesFile when --caps is not provided", async () => {
    const dir = createTempDir();
    const capsFile = join(dir, "default-caps.json");
    writeFileSync(capsFile, JSON.stringify({ app: "bs://abc123" }));

    const result = await resolveCapabilities({ capabilitiesFile: capsFile }, {});
    expect(result).toEqual({ app: "bs://abc123" });
  });

  test("--caps flag overrides config capabilitiesFile", async () => {
    const dir = createTempDir();
    const configFile = join(dir, "config-caps.json");
    const cliFile = join(dir, "cli-caps.json");
    writeFileSync(configFile, JSON.stringify({ source: "config-file" }));
    writeFileSync(cliFile, JSON.stringify({ source: "cli-file" }));

    const result = await resolveCapabilities(
      { capabilitiesFile: configFile },
      { capsPath: cliFile },
    );
    expect(result).toEqual({ source: "cli-file" });
  });

  test("merges config caps + file caps + CLI JSON caps with correct precedence", async () => {
    const dir = createTempDir();
    const capsFile = join(dir, "caps.json");
    writeFileSync(capsFile, JSON.stringify({ platformName: "iOS", deviceName: "file-device" }));

    const result = await resolveCapabilities(
      {
        capabilities: { platformName: "Android", app: "my-app.apk", deviceName: "config-device" },
      },
      {
        capsPath: capsFile,
        capsJson: JSON.stringify({ deviceName: "cli-device" }),
      },
    );

    // config: platformName=Android, app=my-app.apk, deviceName=config-device
    // file:   platformName=iOS, deviceName=file-device  (overrides config)
    // cli:    deviceName=cli-device                     (overrides file)
    expect(result).toEqual({
      platformName: "iOS",
      app: "my-app.apk",
      deviceName: "cli-device",
    });
  });

  test("parses inline --caps-json", async () => {
    const result = await resolveCapabilities(
      {},
      { capsJson: '{"browserName":"safari","platformVersion":"17"}' },
    );
    expect(result).toEqual({ browserName: "safari", platformVersion: "17" });
  });

  test("maps launchOptions.deviceState into Appium capabilities", async () => {
    const result = await resolveCapabilities(
      {},
      {
        platform: "ios",
        launchOptions: {
          deviceState: {
            language: "fr",
            locale: "fr_CA",
            timeZone: "America/Toronto",
          },
        },
      },
    );

    expect(result).toEqual({
      "appium:language": "fr",
      "appium:locale": "fr_CA",
      "appium:appTimeZone": "America/Toronto",
    });
  });

  test("explicit capabilities override typed deviceState defaults", async () => {
    const result = await resolveCapabilities(
      {
        capabilities: {
          "appium:language": "en",
          "appium:locale": "en_US",
        },
        platformCapabilities: {
          ios: {
            "appium:appTimeZone": "UTC",
          },
        },
      },
      {
        platform: "ios",
        launchOptions: {
          deviceState: {
            language: "fr",
            locale: "fr_CA",
            timeZone: "America/Toronto",
          },
        },
      },
    );

    expect(result).toEqual({
      "appium:language": "en",
      "appium:locale": "en_US",
      "appium:appTimeZone": "UTC",
    });
  });

  test("normalizes combined locale values for Appium Android", async () => {
    const result = await resolveCapabilities(
      {},
      {
        platform: "android",
        launchOptions: {
          deviceState: {
            locale: "fr_CA",
          },
        },
      },
    );

    expect(result).toEqual({
      "appium:language": "fr",
      "appium:locale": "CA",
    });
  });

  test("rejects Android deviceState when only one of language or locale is provided", async () => {
    expect(
      await rejectionOf(
        resolveCapabilities(
          {},
          {
            platform: "android",
            launchOptions: {
              deviceState: {
                language: "fr",
              },
            },
          },
        ),
      ),
    ).toContain("Appium Android deviceState requires both language and locale");
  });

  test("throws on malformed caps file", async () => {
    const dir = createTempDir();
    const capsFile = join(dir, "bad.json");
    writeFileSync(capsFile, "not json at all");

    await rejectionOf(resolveCapabilities({}, { capsPath: capsFile }));
  });

  test("throws on malformed --caps-json", async () => {
    await rejectionOf(resolveCapabilities({}, { capsJson: "{bad json" }));
  });
  test("rejects valid JSON capabilities that are not objects", async () => {
    for (const raw of ["[]", "null", '"text"', "1", "true"]) {
      expect(await rejectionOf(resolveCapabilities({}, { capsJson: raw }))).toContain(
        "capabilities JSON must be an object",
      );
    }
  });

  test("selects android platform capabilities exactly and ignores them for non-mobile platforms", async () => {
    const config = {
      platformCapabilities: {
        android: { "appium:automationName": "UiAutomator2" },
        ios: { "appium:automationName": "XCUITest" },
      },
    };

    expect(await resolveCapabilities(config, { platform: "android" })).toEqual({
      "appium:automationName": "UiAutomator2",
    });
    expect(await resolveCapabilities(config, { platform: "ios" })).toEqual({
      "appium:automationName": "XCUITest",
    });
    expect(await resolveCapabilities(config, { platform: "web" })).toEqual({});
    expect(await resolveCapabilities(config, {})).toEqual({});
  });

  test("ignores launch device state for non-mobile platforms and tolerates omitted device state", async () => {
    const launchOptions = { deviceState: { language: "fr", locale: "fr_CA" } };
    expect(await resolveCapabilities({}, { platform: "web", launchOptions })).toEqual({});
    expect(await resolveCapabilities({}, { platform: "ios", launchOptions: {} })).toEqual({});
  });
});
