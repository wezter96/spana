import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uncheckedCast } from "../core/unchecked-generic.js";
import type { AppiumExecutionConfig } from "../schemas/config.js";
import { rejectionOf } from "../testing/rejection-of.js";
import { BrowserStackProvider } from "./browserstack.js";
import {
  hasConfig,
  parseAppiumCredentials,
  readOptionRecord,
  startManagedProcess,
  uploadMultipartJson,
} from "./common.js";
import { SauceLabsProvider } from "./saucelabs.js";

let uploadServer: Server;
let uploadUrl = "";
let uploadFilePath = "";
let uploadRequests: Array<{
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
}> = [];
let managedStop: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "spana-cloud-test-"));
  uploadFilePath = join(dir, "fixture.apk");
  writeFileSync(uploadFilePath, "apk-binary-content");
  uploadServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      uploadRequests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ app_url: "bs://uploaded" }));
      } else if (req.url === "/err") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "bad upload" }));
      } else if (req.url === "/error-field") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad error field" }));
      } else if (req.url === "/empty-error") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({}));
      } else if (req.url === "/empty-strings") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "", error: "" }));
      } else {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("not json");
      }
    });
  });
  await new Promise<void>((resolve) => uploadServer.listen(0, "127.0.0.1", resolve));
  uploadUrl = `http://127.0.0.1:${uncheckedCast<AddressInfo>(uploadServer.address()).port}`;

  managedStop = await startManagedProcess({
    label: "test daemon",
    command: process.execPath,
    args: ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
    readyWhen: ["ready"],
  });
});

afterAll(async () => {
  await managedStop?.();
  await new Promise<void>((resolve) => uploadServer.close(() => resolve()));
});

describe("cloud common helpers", () => {
  test("reads exact option records and rejects non-objects", () => {
    const input = {
      nested: { array: [1, "two", false, null] },
      missing: undefined,
    };
    expect(readOptionRecord(input, "test:options")).toBe(input);
    expect(readOptionRecord(undefined, "test:options")).toEqual({});
    expect(() => readOptionRecord("bad", "test:options")).toThrow(
      "test:options must be an object.",
    );
    expect(() => readOptionRecord(null, "test:options")).toThrow("test:options must be an object.");
    const nullPrototypeOption = Object.create(null);
    const nullPrototypeRecord = { "null-prototype": nullPrototypeOption };
    expect(readOptionRecord(nullPrototypeRecord, "test:options")).toBe(nullPrototypeRecord);
    expect(() => readOptionRecord({ fn: () => true }, "test:options")).toThrow(
      "test:options must be an object.",
    );
    expect(hasConfig({})).toBe(false);
    expect(hasConfig({ key: false })).toBe(true);
    expect(hasConfig(undefined)).toBe(false);
  });

  test("rejects cyclic option values and traverses deep option trees iteratively", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => readOptionRecord({ cyclic }, "test:options")).toThrow(
      "test:options must be an object.",
    );

    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let index = 0; index < 10_000; index += 1) {
      const next: Record<string, unknown> = {};
      cursor["next"] = next;
      cursor = next;
    }
    cursor["leaf"] = true;
    const deepRecord = { deep };
    expect(Object.is(readOptionRecord(deepRecord, "test:options"), deepRecord)).toBe(true);

    const shared = { value: [1, "two"] };
    expect(readOptionRecord({ first: shared, second: shared }, "test:options")).toEqual({
      first: shared,
      second: shared,
    });
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expect(() => readOptionRecord({ cyclicArray }, "test:options")).toThrow(
      "test:options must be an object.",
    );
    expect(() => readOptionRecord({ nested: { invalid: () => true } }, "test:options")).toThrow(
      "test:options must be an object.",
    );
    expect(() => readOptionRecord({ date: new Date(0) }, "test:options")).toThrow(
      "test:options must be an object.",
    );
    expect(() => readOptionRecord(new Date(0), "test:options")).toThrow(
      "test:options must be an object.",
    );
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => readOptionRecord({ nonFinite }, "test:options")).toThrow(
        "test:options must be an object.",
      );
    }
  });

  test("parses percent-encoded Appium credentials exactly and requires both parts", () => {
    const parsed = parseAppiumCredentials(
      "https://user%40example.com:p%40ss%3Aword@hub.example.test/wd/hub",
      "Test Cloud",
    );
    expect(parsed.username).toBe("user@example.com");
    expect(parsed.password).toBe("p@ss:word");
    expect(parsed.url.hostname).toBe("hub.example.test");
    expect(() =>
      parseAppiumCredentials("https://user-only@hub.example.test/wd/hub", "Test Cloud"),
    ).toThrow("Test Cloud helper features require credentials in execution.appium.serverUrl.");
    expect(() => parseAppiumCredentials("not a url", "Test Cloud")).toThrow(
      "Test Cloud helper features require a valid URL in execution.appium.serverUrl.",
    );
    expect(() =>
      parseAppiumCredentials("https://user%ZZ:pass@hub.example.test/wd/hub", "Test Cloud"),
    ).toThrow("Test Cloud helper features require credentials in execution.appium.serverUrl.");
  });

  test("uploads multipart files with exact auth, fields, filename, and JSON decoding", async () => {
    uploadRequests = [];
    const json = await uploadMultipartJson({
      url: `${uploadUrl}/ok`,
      auth: "Basic exact-auth",
      fileField: "file",
      filePath: uploadFilePath,
      fileName: "named.apk",
      fields: { custom_id: "custom-1" },
    });
    expect(json).toEqual({ app_url: "bs://uploaded" });
    expect(uploadRequests).toHaveLength(1);
    expect(uploadRequests[0]).toMatchObject({
      method: "POST",
      path: "/ok",
      auth: "Basic exact-auth",
    });
    expect(uploadRequests[0]?.body).toContain('name="file"; filename="named.apk"');
    expect(uploadRequests[0]?.body).toContain("apk-binary-content");
    expect(uploadRequests[0]?.body).toContain('name="custom_id"');
    expect(uploadRequests[0]?.body).toContain("custom-1");
  });

  test("returns exact upload failure messages for JSON errors and invalid JSON", async () => {
    expect(
      await rejectionOf(
        uploadMultipartJson({
          url: `${uploadUrl}/err`,
          auth: "Basic auth",
          fileField: "file",
          filePath: uploadFilePath,
        }),
      ),
    ).toBe("Upload request failed with 400: bad upload");
    expect(
      await rejectionOf(
        uploadMultipartJson({
          url: `${uploadUrl}/bad-json`,
          auth: "Basic auth",
          fileField: "file",
          filePath: uploadFilePath,
        }),
      ),
    ).toBe("Upload request returned invalid JSON: not json");
    expect(
      await rejectionOf(
        uploadMultipartJson({
          url: `${uploadUrl}/error-field`,
          auth: "Basic auth",
          fileField: "file",
          filePath: uploadFilePath,
        }),
      ),
    ).toBe("Upload request failed with 400: bad error field");
    expect(
      await rejectionOf(
        uploadMultipartJson({
          url: `${uploadUrl}/empty-error`,
          auth: "Basic auth",
          fileField: "file",
          filePath: uploadFilePath,
        }),
      ),
    ).toBe("Upload request failed with 400: {}");
    expect(
      await rejectionOf(
        uploadMultipartJson({
          url: `${uploadUrl}/empty-strings`,
          auth: "Basic auth",
          fileField: "file",
          filePath: uploadFilePath,
        }),
      ),
    ).toBe('Upload request failed with 400: {"message":"","error":""}');
  });

  test("rejects managed process spawn and premature-exit failures with exact diagnostics", async () => {
    expect(
      await rejectionOf(
        startManagedProcess({
          label: "missing daemon",
          command: "/definitely/missing/spana-cloud-daemon",
          args: [],
          readyWhen: ["ready"],
        }),
      ),
    ).toContain("Failed to start missing daemon:");

    expect(
      await rejectionOf(
        startManagedProcess({
          label: "exiting daemon",
          command: process.execPath,
          args: ["-e", 'console.error("startup boom"); process.exit(7)'],
          readyWhen: ["ready"],
        }),
      ),
    ).toBe("exiting daemon exited before it became ready (code=7, signal=null).\nstartup boom");
  });

  test("isolates stateful regular-expression readiness matchers across process starts", async () => {
    const readyMatcher = /ready/g;
    const firstStop = await startManagedProcess({
      label: "first regex daemon",
      command: process.execPath,
      args: ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
      readyWhen: [readyMatcher],
    });
    await firstStop();
    const secondStop = await startManagedProcess({
      label: "second regex daemon",
      command: process.execPath,
      args: ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
      readyWhen: [readyMatcher],
    });
    await secondStop();
    expect(readyMatcher.lastIndex).toBe(0);
  });

  test("starts a managed process only after its readiness output and stops it cleanly", async () => {
    expect(managedStop).toBeDefined();
    await managedStop?.();
    await managedStop?.();
    managedStop = undefined;
  });
});

describe("BrowserStackProvider", () => {
  const appiumUrl = "https://user:pass@hub-cloud.browserstack.com/wd/hub";

  test("merges capability options with exact precedence and managed app ids", async () => {
    const provider = new BrowserStackProvider();
    const helper = provider.createHelper(
      appiumUrl,
      uncheckedCast<AppiumExecutionConfig>({
        browserstack: {
          options: { projectName: "helper-project", helperOnly: true },
          app: { id: "bs://configured" },
        },
      }),
    );
    const caps = {
      platformName: "Android",
      "bstack:options": { projectName: "cap-project", buildName: "cap-build" },
    };
    const prepared = await helper.prepareCapabilities("android", caps, undefined);
    expect(prepared).toEqual({
      platformName: "Android",
      "bstack:options": {
        projectName: "cap-project",
        helperOnly: true,
        buildName: "cap-build",
      },
      "appium:app": "bs://configured",
    });
    expect(caps).toEqual({
      platformName: "Android",
      "bstack:options": { projectName: "cap-project", buildName: "cap-build" },
    });
    await helper.cleanup();
  });

  test("preserves explicit apps, validates option shapes, rejects local false, and extracts exact metadata", async () => {
    const provider = new BrowserStackProvider();
    expect(provider.name()).toBe("BrowserStack");
    const helper = provider.createHelper(
      appiumUrl,
      uncheckedCast<AppiumExecutionConfig>({ browserstack: { app: { id: "bs://unused" } } }),
    );
    expect(
      await helper.prepareCapabilities("android", { "appium:app": "bs://explicit" }, undefined),
    ).toEqual({ "appium:app": "bs://explicit" });
    expect(
      await rejectionOf(
        helper.prepareCapabilities("android", { "bstack:options": "bad" }, undefined),
      ),
    ).toBe("bstack:options must be an object.");

    const localHelper = provider.createHelper(
      appiumUrl,
      uncheckedCast<AppiumExecutionConfig>({ browserstack: { local: { enabled: true } } }),
    );
    expect(
      await rejectionOf(
        localHelper.prepareCapabilities(
          "android",
          { "bstack:options": { local: false } },
          undefined,
        ),
      ),
    ).toBe("BrowserStack local helper requires bstack:options.local to be true when set.");

    const meta: Record<string, string> = {};
    provider.extractMeta(
      "session-1",
      { "bstack:options": { buildName: "build", projectName: "project" } },
      meta,
    );
    expect(meta).toEqual({ sessionId: "session-1", buildName: "build", projectName: "project" });
  });
});

describe("SauceLabsProvider", () => {
  const appiumUrl = "https://user:pass@ondemand.eu-central-1.saucelabs.com/wd/hub";

  test("merges sauce options with exact precedence and managed app ids", async () => {
    const provider = new SauceLabsProvider();
    const helper = provider.createHelper(
      appiumUrl,
      uncheckedCast<AppiumExecutionConfig>({
        saucelabs: {
          options: { build: "helper-build", helperOnly: true },
          app: { id: "storage:configured" },
        },
      }),
    );
    expect(
      await helper.prepareCapabilities(
        "ios",
        { platformName: "iOS", "sauce:options": { build: "cap-build", name: "cap-name" } },
        undefined,
      ),
    ).toEqual({
      platformName: "iOS",
      "sauce:options": { build: "cap-build", helperOnly: true, name: "cap-name" },
      "appium:app": "storage:configured",
    });
    await helper.cleanup();
  });

  test("preserves explicit apps, validates option shapes, and extracts exact metadata", async () => {
    const provider = new SauceLabsProvider();
    expect(provider.name()).toBe("Sauce Labs");
    const helper = provider.createHelper(
      appiumUrl,
      uncheckedCast<AppiumExecutionConfig>({ saucelabs: { app: { id: "storage:unused" } } }),
    );
    expect(
      await helper.prepareCapabilities("ios", { "appium:app": "storage:explicit" }, undefined),
    ).toEqual({
      "appium:app": "storage:explicit",
    });
    expect(
      await rejectionOf(helper.prepareCapabilities("ios", { "sauce:options": 4 }, undefined)),
    ).toBe("sauce:options must be an object.");

    const meta: Record<string, string> = {};
    provider.extractMeta("session-2", { "sauce:options": { build: "build", name: "test" } }, meta);
    expect(meta).toEqual({ sessionId: "session-2", build: "build", name: "test" });
  });
});
