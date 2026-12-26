import { createBrowserLogs } from "../drivers/browser-logs.js";
import { secret } from "../api/agent-fixture.js";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { z } from "zod";
import { SpanaMcpServer, buildFlowFileFromLines } from "./server.js";
import { Session } from "../agent/session.js";
import { createPromiseApp } from "../api/app.js";
import type { RawDriverService } from "../drivers/raw-driver.js";
import { DriverError } from "../errors.js";
import { isRecord } from "../core/type-guards.js";

const ObserveJsonSchema = z.object({
  elementCount: z.number(),
  recentConsoleLogs: z.array(z.unknown()),
  jsErrors: z.array(z.unknown()),
});

const CodeLineSchema = z.object({
  codeLine: z.string(),
});

const AssertMissSchema = z.object({
  availableTestIDs: z.array(z.string()),
});

const DiagnosticsSchema = z.object({
  testIDCount: z.number(),
  jsErrorCount: z.number(),
});

const RunFlowSchema = z.object({
  passed: z.boolean(),
});

const StopSessionSchema = z.object({
  stepCount: z.number(),
  code: z.string(),
});

const ExportFlowSchema = z.object({
  code: z.string(),
});

function getToolText(result: { content: ReadonlyArray<{ text?: string }> }): string {
  const text = result.content[0]?.text;
  expect(text).toBeDefined();
  if (text === undefined) throw new Error("Expected tool text response");
  return text;
}

function parseToolJson<T>(
  result: { content: ReadonlyArray<{ text?: string }> },
  schema: z.ZodType<T>,
): T {
  const raw: unknown = JSON.parse(getToolText(result));
  return schema.parse(raw);
}

function makeBaseStubDriver(): RawDriverService {
  const root = { bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [] };
  return {
    dumpHierarchy: Effect.succeed(JSON.stringify(root)),
    tapAtCoordinate: () => Effect.void,
    doubleTapAtCoordinate: () => Effect.void,
    longPressAtCoordinate: () => Effect.void,
    swipe: () => Effect.void,
    inputText: () => Effect.void,
    pressKey: () => Effect.void,
    hideKeyboard: Effect.void,
    takeScreenshot: Effect.succeed(new Uint8Array([137, 80, 78, 71])),
    getDeviceInfo: Effect.succeed({
      platform: "ios",
      deviceId: "stub-ios",
      name: "Stub iOS",
      isEmulator: true,
      screenWidth: 390,
      screenHeight: 844,
      driverType: "wda",
    }),
    launchApp: () => Effect.void,
    stopApp: () => Effect.void,
    killApp: () => Effect.void,
    clearAppState: () => Effect.void,
    openLink: () => Effect.void,
    back: Effect.void,
    evaluate: () => Effect.fail(new DriverError({ message: "stub evaluate" })),
  };
}

class StubSession extends Session {
  constructor(overrides: Partial<Session>) {
    super(makeBaseStubDriver(), "ios", () => ({
      bounds: { x: 0, y: 0, width: 390, height: 844 },
      children: [],
    }));
    Object.assign(this, overrides);
  }
}

function createStubSession(): { session: Session; events: string[] } {
  const events: string[] = [];
  const session: Session = new StubSession({
    selectors: async () => [
      {
        suggestedSelector: { testID: "sign-in" },
        id: "sign-in",
        text: "Sign In",
        bounds: { x: 10, y: 20, width: 100, height: 40 },
      },
      {
        suggestedSelector: { testID: "profile-id" },
        id: "profile-id",
        text: "user_42",
        bounds: { x: 10, y: 80, width: 100, height: 24 },
      },
    ],
    tap: async (sel) => {
      events.push(`tap:${JSON.stringify(sel)}`);
    },
    inputText: async (text) => {
      events.push(`input:${text}`);
    },
    openLink: async (url) => {
      events.push(`open:${url}`);
    },
    screenshot: async () => new Uint8Array([137, 80, 78, 71]),
    getConsoleLogs: async () => [{ type: "error", text: "500 /api/checkout", timestamp: 1 }],
    getJSErrors: async () => [{ message: "TypeError: undefined", timestamp: 2 }],
    disconnect: async () => {
      events.push("disconnect");
    },
  });

  return { session, events };
}

describe("Spana stdio MCP server (spana mcp)", () => {
  test("handles initialize, tools/list, live actions, diagnostics, and exports verified .flow.ts", async () => {
    const stub = createStubSession();
    const server = new SpanaMcpServer({
      connectFn: async () => stub.session,
      runFlowFn: async ({ flowPath }) => flowPath.includes("login"),
    });

    const init = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const initResult = isRecord(init?.result) ? init.result : {};
    const serverInfo = isRecord(initResult["serverInfo"]) ? initResult["serverInfo"] : {};
    expect(serverInfo["name"]).toBe("spana-mcp");

    const list = await server.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listResult = isRecord(list?.result) ? list.result : {};
    expect(
      Array.isArray(listResult["tools"]) ? listResult["tools"].length : 0,
    ).toBeGreaterThanOrEqual(10);

    // Start session
    const started = await server.callTool("spana_session_start", { platform: "ios" });
    expect(started.isError).toBeUndefined();

    // Observe screen + inline console/JS error diagnostics
    const obs = await server.callTool("spana_observe", { format: "json" });
    const obsData = parseToolJson(obs, ObserveJsonSchema);
    expect(obsData.elementCount).toBe(2);
    expect(obsData.recentConsoleLogs).toHaveLength(1);
    expect(obsData.jsErrors).toHaveLength(1);

    // Tap DOM element & native systemUI sheet
    const tap1 = await server.callTool("spana_tap", { selector: { testID: "sign-in" } });
    expect(parseToolJson(tap1, CodeLineSchema).codeLine).toBe(
      'await app.tap({"testID":"sign-in"});',
    );

    const tap2 = await server.callTool("spana_tap", {
      selector: { text: "Continue", systemUI: true },
    });
    expect(parseToolJson(tap2, CodeLineSchema).codeLine).toBe(
      'await app.tap(systemUI({"text":"Continue"}));',
    );

    // Assert visible
    const assertOk = await server.callTool("spana_assert_visible", {
      selector: { testID: "profile-id" },
    });
    expect(assertOk.isError).toBeUndefined();

    // Assert missing returns actionable error with availableTestIDs
    const assertMiss = await server.callTool("spana_assert_visible", {
      selector: { testID: "missing-el" },
    });
    expect(assertMiss.isError).toBe(true);
    expect(parseToolJson(assertMiss, AssertMissSchema).availableTestIDs).toContain("profile-id");

    // Screenshot returns base64 image block
    const shot = await server.callTool("spana_screenshot", {});
    expect(shot.content[0]?.type).toBe("image");
    expect(shot.content[0]?.mimeType).toBe("image/png");

    // Diagnostics snapshot
    const diag = await server.callTool("spana_diagnostics", {});
    const diagData = parseToolJson(diag, DiagnosticsSchema);
    expect(diagData.testIDCount).toBe(2);
    expect(diagData.jsErrorCount).toBe(1);

    // Run flow helper
    const runRes = await server.callTool("spana_run_flow", {
      flowPath: "flows/login.flow.ts",
      platform: "web",
    });
    expect(parseToolJson(runRes, RunFlowSchema).passed).toBe(true);

    // Stop session & verify exported TypeScript flow imports systemUI automatically
    const stopped = await server.callTool("spana_session_stop", { flowName: "SSO Sign-In" });
    const stopData = parseToolJson(stopped, StopSessionSchema);
    expect(stopData.stepCount).toBe(3);
    expect(stopData.code).toContain('import { flow, systemUI } from "spana-test";');
    expect(stopData.code).toContain('await app.tap(systemUI({"text":"Continue"}));');
    expect(stopData.code).toContain('await expect({"testID":"profile-id"}).toBeVisible();');
    expect(stub.events).toContain("disconnect");
  });

  test("compact observe: one line per element, nth for repeated testIDs", async () => {
    const session: Session = new StubSession({
      selectors: async () => [
        {
          suggestedSelector: { testID: "row" },
          id: "row",
          text: "First",
          elementType: "link",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
        {
          suggestedSelector: { testID: "row" },
          id: "row",
          text: "Second",
          elementType: "link",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
        {
          suggestedSelector: { text: "Help" },
          text: "Help",
          elementType: "button",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
        },
      ],
      getJSErrors: async () => [],
      disconnect: async () => {},
    });
    const server = new SpanaMcpServer({ connectFn: async () => session });
    const started = await server.callTool("spana_session_start", { platform: "ios" });
    expect(started.content[0]?.text).toContain("connected: ios");
    const text = getToolText(await server.callTool("spana_observe", {}));
    expect(text.split("\n")).toEqual([
      "elements: 3",
      'link "First" {"testID":"row","nth":0}',
      'link "Second" {"testID":"row","nth":1}',
      'button {"text":"Help"}',
    ]);
  });

  test("spana_back and spana_batch record verified lines and stop at the first failure", async () => {
    const events: string[] = [];
    const baseDriver = makeBaseStubDriver();
    const baseApp = createPromiseApp(baseDriver, "com.example.app", {
      parse: () => ({ bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [] }),
      platform: "ios",
    });
    const app = {
      ...baseApp,
      tap: async (sel: unknown) => void events.push(`tap:${JSON.stringify(sel)}`),
      fill: async (sel: unknown, v: string) => void events.push(`fill:${JSON.stringify(sel)}=${v}`),
      back: async () => void events.push("back"),
      getText: async () => "SKU LC-1123",
      isVisible: async (sel: unknown) => !(isRecord(sel) && sel["testID"] === "missing"),
    };
    const session: Session = new StubSession({
      flowApp: async () => app,
      back: async () => void events.push("session-back"),
      selectors: async () => [],
      getJSErrors: async () => [],
      disconnect: async () => {},
    });
    const server = new SpanaMcpServer({ connectFn: async () => session });
    await server.callTool("spana_session_start", { platform: "ios" });

    const back = await server.callTool("spana_back", {});
    expect(parseToolJson(back, CodeLineSchema).codeLine).toBe("await app.back();");

    const ok = await server.callTool("spana_batch", {
      steps: [
        { action: "fill", selector: { testID: "q" }, value: "lamp" },
        { action: "tap", selector: { testID: "row", nth: 2 } },
        { action: "assert_text", selector: { testID: "sku" }, value: "LC-1123" },
        { action: "observe" },
        { action: "back" },
      ],
      observe: false,
    });
    expect(ok.isError).toBeUndefined();
    // The mid-batch screen sits between the step lines and is not recorded as a flow line.
    expect(ok.content[0]?.text).toMatch(
      /toContainText[^\n]*\nscreen after step 3:\nelements: 0\nok: await app\.back\(\);$/,
    );
    expect(events).toEqual([
      "session-back",
      'fill:{"testID":"q"}=lamp',
      'tap:{"testID":"row","nth":2}',
      "back",
    ]);

    const bad = await server.callTool("spana_batch", {
      steps: [{ action: "assert_visible", selector: { testID: "missing" } }, { action: "back" }],
    });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]?.text).toContain("failed at step 1 of 2 (assert_visible)");
    expect(events.filter((e) => e === "back")).toHaveLength(1);

    const url =
      "https://test:example-password@example.test/?productKey=ABCDEFGHIJKLMNOP&apiKey=private&resetKey=reset-credential#password_reset_key=second-credential";
    await server.callTool("spana_batch", { steps: [{ action: "open_link", url }] });
    const id = "token:abcdefghijklmno12345";
    await server.callTool("spana_batch", { steps: [{ action: "tap", selector: { testID: id } }] });
    const flow = parseToolJson(
      await server.callTool("spana_export_flow", {}),
      ExportFlowSchema,
    ).code;
    expect(flow).toContain(id);
    expect(flow).toContain("https://***@example.test/");
    expect(flow).not.toContain("example-password");
    expect(flow).toContain(
      "?productKey=ABCDEFGHIJKLMNOP&apiKey=***&resetKey=***#password_reset_key=***",
    );
    expect(flow).toContain("await app.back();");
    expect(flow).toContain('await app.tap({"testID":"row","nth":2});');
    expect(flow).toContain('await expect({"testID":"sku"}).toContainText("LC-1123");');
  });

  test("buildFlowFileFromLines omits systemUI import when unused", () => {
    const code = buildFlowFileFromLines("simple", ['await app.tap({"testID":"go"});']);
    expect(code).toContain('import { flow } from "spana-test";');
  });
});

test("diagnostics checkpoint scopes logs and errors and masks secrets in MCP output", async () => {
  const logs = createBrowserLogs();
  const value = secret('private-"value').reveal();
  const session = new StubSession({
    watch: logs.driver.watch,
    selectors: async () => [],
    getConsoleLogs: async () => [{ type: "log", text: value }],
    getJSErrors: async () => [{ message: value }],
  });
  const server = new SpanaMcpServer({ connectFn: async () => session });
  const started = await server.callTool("spana_session_start", { platform: "ios" });
  expect(getToolText(started)).not.toContain(value);
  logs.error({ message: "old" });
  await server.callTool("spana_diagnostics", { watch: true });
  logs.error({ message: value });
  logs.log({ type: "error", text: value });
  const result = await server.callTool("spana_diagnostics", {});
  expect(parseToolJson(result, DiagnosticsSchema).jsErrorCount).toBe(1);
  expect(getToolText(result)).not.toContain("old");
  expect(getToolText(result)).toContain("***");
  const full = await server.callTool("spana_diagnostics", { watch: false });
  expect(getToolText(full)).not.toContain("private-");
});

test("compact step connects, recovers missed deltas and exports only verified steps", async () => {
  const { session } = createStubSession();
  const server = new SpanaMcpServer({ compact: true, connectFn: async () => session });
  const list = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(list?.result).toMatchObject({ tools: [{ name: "spana_step" }] });
  expect((await server.callTool("spana_session_start", { platform: "ios" })).isError).toBe(true);
  const step = (args: Parameters<typeof server.callTool>[1]) => server.callTool("spana_step", args);
  expect(getToolText(await step({}))).toContain("Pass platform");
  expect(getToolText(await step({ platform: "ios" }))).toContain('"kind":"full"');
  expect(getToolText(await step({ base: 1 }))).toBe('{"kind":"delta","base":1,"revision":2}');
  expect(getToolText(await step({ base: 1 }))).toContain('"kind":"full"');
  expect((await step({ steps: [null] })).isError).toBe(true);
  expect(getToolText(await step({ steps: [{ action: "back" }], observe: "none" }))).toBe(
    '{"ok":true}',
  );
  expect(getToolText(await step({ base: 3 }))).toContain('"base":3');
  expect(getToolText(await step({ stop: true }))).toContain('"stepCount":1');
  expect(getToolText(await step({ platform: "ios" }))).toContain('"revision":1');
});

test("observation modes on the standard tools do not change the default text screen", async () => {
  const { session } = createStubSession();
  const server = new SpanaMcpServer({ connectFn: async () => session });
  await server.callTool("spana_session_start", { platform: "ios" });
  expect(getToolText(await server.callTool("spana_observe", {}))).toContain("elements: 2");
  expect(getToolText(await server.callTool("spana_observe", { observe: "delta" }))).toContain(
    '"kind":"full"',
  );
  expect(
    getToolText(await server.callTool("spana_batch", { steps: [], observe: "delta" })),
  ).toContain('"base":1');
  expect((await server.callTool("spana_observe", { observe: "bad" })).isError).toBe(true);
});
