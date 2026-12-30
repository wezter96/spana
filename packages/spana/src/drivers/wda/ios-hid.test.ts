import { runEffectPromise } from "../../effect/runtime.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rejectionOf } from "../../testing/rejection-of.js";
import { createWDADriver } from "./driver.js";
import { IosHidClient, resolveIosHidSourcePath } from "./ios-hid.js";

let tempDir: string;
let helperScriptPath: string;
let requestLogPath: string;
let failingHelperPath: string;
let hidClient: IosHidClient;
let wdaServer: Server;
let wdaPort: number;
const wdaCalls: Array<{ method: string; path: string; body: string }> = [];

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "spana-ios-hid-test-"));

  // Minimal NDJSON helper echoing requests so we test the real stdio transport
  helperScriptPath = join(tempDir, "fake-hid.js");
  requestLogPath = join(tempDir, "hid-requests.jsonl");
  writeFileSync(
    helperScriptPath,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
console.log(JSON.stringify({ ready: true, transport: "indigo", coreSimulatorVersion: "1051.49", screenWidth: 402, screenHeight: 874, scale: 3 }));
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk);
  while (buf.includes("\\n")) {
    const idx = buf.indexOf("\\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    appendFileSync(${JSON.stringify(requestLogPath)}, line + "\\n");
    const req = JSON.parse(line);
    if (req.method === "quit") {
      console.log(JSON.stringify({ id: req.id, ok: true }));
      process.exit(0);
    }
    if (req.x === -999) {
      console.log(JSON.stringify({ id: req.id, ok: false, error: "simulated HID fault" }));
      continue;
    }
    console.log(JSON.stringify({ id: req.id, ok: true, echo: req }));
  }
}
`,
    "utf8",
  );
  chmodSync(helperScriptPath, 0o755);

  failingHelperPath = join(tempDir, "fail-hid.js");
  writeFileSync(
    failingHelperPath,
    `#!/usr/bin/env bun
console.log(JSON.stringify({ ready: false, error: "Simulator not booted" }));
process.exit(1);
`,
    "utf8",
  );
  chmodSync(failingHelperPath, 0o755);

  // Pre-connect in beforeAll to avoid spawning inside test()
  hidClient = await IosHidClient.connect("TEST-UDID-1234", {
    binaryPath: helperScriptPath,
    startTimeoutMs: 5000,
    requestTimeoutMs: 5000,
  });

  // Real local HTTP server standing in for WDA
  wdaServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = req.url ?? "/";
      wdaCalls.push({
        method: req.method ?? "GET",
        path,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (path === "/session") {
        res.end(JSON.stringify({ sessionId: "hid-test-sess", value: {} }));
      } else if (path.endsWith("/window/size")) {
        res.end(JSON.stringify({ value: { width: 402, height: 874 } }));
      } else if (path.endsWith("/element/active")) {
        res.end(JSON.stringify({ value: { ELEMENT: "active-el-1" } }));
      } else {
        res.end(JSON.stringify({ value: null }));
      }
    });
  });
  await new Promise<void>((resolve) => wdaServer.listen(0, "127.0.0.1", resolve));
  const addr = wdaServer.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  wdaPort = addr.port;
});

afterAll(async () => {
  await hidClient?.close();
  if (wdaServer) {
    await new Promise<void>((resolve) => wdaServer.close(() => resolve()));
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe("IosHidClient", () => {
  test("resolves bundled SpanaIosHid.swift source file from both src/ and dist/chunk-*.js", () => {
    const src = resolveIosHidSourcePath();
    expect(src).not.toBeNull();
    expect(src?.endsWith("ios-hid/SpanaIosHid.swift")).toBe(true);

    if (!src) throw new Error("expected ios-hid source path");
    // Simulate a bundled npm install running from <package>/dist/chunk-abc.js
    const pkgRoot = src.replace(/\/ios-hid\/SpanaIosHid\.swift$/, "");
    const bundledUrl = pathToFileURL(join(pkgRoot, "dist", "chunk-abc.js")).href;
    const fromBundle = resolveIosHidSourcePath(bundledUrl);
    expect(fromBundle).toBe(src);
  });

  test("WDA replaceFocusedText waits for focus after HID tap, clears active element, and sends keys", async () => {
    wdaCalls.length = 0;
    const driver = await runEffectPromise(
      createWDADriver("127.0.0.1", wdaPort, "com.example.app", undefined, 100, {
        hidClient,
        inputEngine: "auto",
      }),
    );

    const before = wdaCalls.length;
    await runEffectPromise(driver.tapAtCoordinate(200, 300));
    if (!driver.replaceFocusedText) throw new Error("expected driver.replaceFocusedText");
    await runEffectPromise(driver.replaceFocusedText("219733"));

    const afterCalls = wdaCalls.slice(before).map((c) => `${c.method} ${c.path}`);
    expect(afterCalls).toEqual([
      "GET /session/hid-test-sess/element/active",
      "POST /session/hid-test-sess/element/active-el-1/clear",
      "POST /session/hid-test-sess/wda/keys",
    ]);
  });

  test("parses ready metadata and executes tap, doubleTap, longPress, swipe, pinch, button over NDJSON", async () => {
    expect(hidClient.info).toEqual({
      transport: "indigo",
      coreSimulatorVersion: "1051.49",
      screenWidth: 402,
      screenHeight: 874,
      scale: 3,
    });
    expect(hidClient.isAlive()).toBe(true);

    await hidClient.ping();
    await hidClient.tap(100, 200, { holdMs: 25, orientation: "portrait" });
    await hidClient.doubleTap(100, 200);
    await hidClient.longPress(100, 200, 500);
    await hidClient.swipe(100, 600, 100, 200, 200);
    await hidClient.pinch(200, 400, 120, 20, 250);
    await hidClient.pressButton("home");
    await hidClient.pressKey(0x28);
    await hidClient.typeText("Hello_123", 12);

    const errMsg = await rejectionOf(hidClient.tap(-999, 10));
    expect(errMsg).toContain("simulated HID fault");
  });

  test("rejects non-finite gesture input before writing to the HID helper", async () => {
    writeFileSync(requestLogPath, "");

    expect(await rejectionOf(hidClient.tap(Number.NaN, 20))).toContain("finite");
    expect(await rejectionOf(hidClient.doubleTap(10, Infinity))).toContain("finite");
    expect(await rejectionOf(hidClient.longPress(10, 20, Number.NaN))).toContain("finite");
    expect(await rejectionOf(hidClient.swipe(10, 20, Infinity, 40, 100))).toContain("finite");
    expect(await rejectionOf(hidClient.swipe(10, 20, 30, 40, Infinity))).toContain("finite");
    expect(await rejectionOf(hidClient.pinch(10, 20, Number.NaN, 10, 100))).toContain("finite");

    expect(readFileSync(requestLogPath, "utf8")).toBe("");
  });

  test("routes WDA driver touches through HID without hitting WDA tap/swipe endpoints, and falls back on HID failure", async () => {
    wdaCalls.length = 0;
    const driver = await runEffectPromise(
      createWDADriver("127.0.0.1", wdaPort, "com.example.app", undefined, 100, {
        hidClient,
        inputEngine: "auto",
      }),
    );

    const beforeCalls = wdaCalls.length;
    await runEffectPromise(driver.tapAtCoordinate(150, 300));
    await runEffectPromise(driver.doubleTapAtCoordinate(150, 300));
    await runEffectPromise(driver.longPressAtCoordinate(150, 300, 400));
    // No WDA tap/actions HTTP calls should have been made
    expect(wdaCalls.slice(beforeCalls)).toHaveLength(0);

    // Triggering a simulated HID fault in auto mode falls back cleanly to WDA /actions
    await runEffectPromise(driver.tapAtCoordinate(-999, 300));
    const fallbackCall = wdaCalls.at(-1);
    expect(fallbackCall?.path).toBe("/session/hid-test-sess/actions");
  });

  test("invalid driver gestures do not disable a healthy HID client or fall back to WDA", async () => {
    wdaCalls.length = 0;
    const driver = await runEffectPromise(
      createWDADriver("127.0.0.1", wdaPort, "com.example.app", undefined, 100, {
        hidClient,
        inputEngine: "auto",
      }),
    );
    const baseline = wdaCalls.length;

    expect(await rejectionOf(runEffectPromise(driver.tapAtCoordinate(Number.NaN, 20)))).toContain(
      "finite",
    );
    expect(wdaCalls).toHaveLength(baseline);

    await runEffectPromise(driver.tapAtCoordinate(150, 300));
    expect(wdaCalls).toHaveLength(baseline);
  });

  test("rejects startup cleanly when helper reports ready: false", async () => {
    const errMsg = await rejectionOf(
      IosHidClient.connect("BAD-UDID", { binaryPath: failingHelperPath }),
    );
    expect(errMsg).toContain("Simulator not booted");
  });
});
