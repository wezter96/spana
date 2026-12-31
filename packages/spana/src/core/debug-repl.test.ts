import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const hierarchy = {
  id: "root",
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  children: [
    {
      id: "login",
      elementType: "button",
      text: "Login",
      accessibilityLabel: "Log in",
      bounds: { x: 1, y: 2, width: 3, height: 4 },
    },
    {
      accessibilityLabel: "Close",
      visible: false,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    },
    {
      accessibilityLabel: "Settings",
      elementType: "button",
      bounds: { x: 5, y: 6, width: 7, height: 8 },
    },
    {
      text: "Welcome",
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    },
    {
      elementType: "image",
      bounds: { x: 9, y: 9, width: 1, height: 1 },
    },
  ],
};

function harnessScript(stdinTty: boolean, stdoutTty: boolean, flowName = "checkout"): string {
  return [
    `process.stdin.isTTY = ${String(stdinTty)};`,
    `process.stdout.isTTY = ${String(stdoutTty)};`,
    'const { runDebugReplOnce } = await import("./src/core/debug-repl.ts");',
    'const { Effect } = await import("effect");',
    `const hierarchy = ${JSON.stringify(hierarchy)};`,
    "const context = {",
    '  app: { marker: "app-marker" },',
    "  expect: (selector) => ({ selector }),",
    "  driver: { dumpHierarchy: Effect.succeed(JSON.stringify(hierarchy)) },",
    '  error: new Error("boom"),',
    `  flowName: ${JSON.stringify(flowName)},`,
    '  platform: "web",',
    "  parseHierarchy: (raw) => JSON.parse(raw),",
    "};",
    "const firstPromise = runDebugReplOnce(context);",
    'globalThis.afterReplStart = "visible-if-global";',
    "const first = await firstPromise;",
    "const second = await runDebugReplOnce(context);",
    "console.log(`RESULTS:${first}:${second}`);",
  ].join("\n");
}

function runHarness(
  stdinTty: boolean,
  stdoutTty = stdinTty,
  input = "",
  flowName?: string,
): string {
  const result = spawnSync(process.execPath, ["-e", harnessScript(stdinTty, stdoutTty, flowName)], {
    cwd: join(import.meta.dir, "../.."),
    input,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `debug REPL harness exited ${String(result.status)}:\n${result.stderr}\n${result.stdout}`,
    );
  }
  return result.stdout;
}

const interactiveInput = [
  'console.log("GLOBAL:"+typeof afterReplStart)',
  'console.log("HIERARCHY:"+JSON.stringify((await hierarchy()).id))',
  'console.log("SELECTORS:"+JSON.stringify(await selectors()))',
  'console.log("BINDINGS:"+[platform,flowName,error.message,app.marker].join(","))',
  'console.log("EXPECT:"+JSON.stringify(expect({text:"Login"}).selector))',
  "undefined",
  "help()",
  ".exit",
  "",
].join("\n");

let interactiveStdout = "";
let nonInteractiveStdout = "";
let mixedStdout = "";
let hostileFlowNameStdout = "";

beforeAll(() => {
  interactiveStdout = runHarness(true, true, interactiveInput);
  nonInteractiveStdout = runHarness(false);
  mixedStdout = runHarness(false, true, interactiveInput);
  hostileFlowNameStdout = runHarness(true, true, interactiveInput, "bad\u001b[31m\nname");
});

describe("runDebugReplOnce", () => {
  test("starts an interactive REPL with exact bindings, selector suggestions, help, and singleton semantics", () => {
    const stdout = interactiveStdout;

    expect(stdout).toContain('Entering debug REPL for failed flow "checkout" on web.');
    expect(stdout.startsWith("\nEntering debug REPL")).toBe(true);
    expect(stdout).toContain(
      "Available bindings: app, expect, driver, platform, flowName, error, hierarchy(), selectors(), help()",
    );
    expect(stdout).toContain("GLOBAL:undefined");
    expect(stdout).toContain('HIERARCHY:"root"');
    expect(stdout).toContain("BINDINGS:web,checkout,boom,app-marker");
    expect(stdout).toContain('EXPECT:{"text":"Login"}');
    expect(stdout).toContain("spana:web> ");
    expect(stdout).toContain(
      'Use top-level await for async calls, for example: await app.tap({ text: "Login" })',
    );
    expect(stdout).toContain("app        Promise-based app API with auto-waiting");
    expect(stdout).toContain(
      "expect     Assertion helper, e.g. await expect({ text: 'Done' }).toBeVisible()",
    );
    expect(stdout).not.toContain("\nundefined\n");
    expect(stdout).not.toContain("\u001b[90mundefined\u001b[39m");
    expect(stdout).toContain("driver     Raw driver service");
    expect(stdout).toContain("hierarchy  Async helper returning the parsed UI tree");
    expect(stdout).toContain("selectors  Async helper returning suggested selectors");
    expect(stdout).toContain(".exit      Leave the REPL");
    expect(stdout).toContain("\n\nRESULTS:true:false");

    const expectedSuggestions = [
      {
        suggestedSelector: { testID: "root" },
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        id: "root",
      },
      {
        suggestedSelector: { testID: "login" },
        elementType: "button",
        text: "Login",
        accessibilityLabel: "Log in",
        bounds: { x: 1, y: 2, width: 3, height: 4 },
        id: "login",
      },
      {
        suggestedSelector: { accessibilityLabel: "Settings" },
        elementType: "button",
        accessibilityLabel: "Settings",
        bounds: { x: 5, y: 6, width: 7, height: 8 },
      },
      {
        suggestedSelector: { text: "Welcome" },
        text: "Welcome",
        bounds: { x: 0, y: 0, width: 1, height: 1 },
      },
    ];
    expect(stdout).toContain(`SELECTORS:${JSON.stringify(expectedSuggestions)}`);
    expect(stdout).not.toContain("Close");
  });

  test("skips non-interactive stdio before starting the REPL and remains a once-only attempt", () => {
    const stdout = nonInteractiveStdout;
    expect(stdout).toContain("Skipping debug REPL because stdin/stdout is not interactive.");
    expect(stdout).toContain("RESULTS:false:false");
    expect(stdout).not.toContain("Entering debug REPL");
  });

  test("skips when either stdin or stdout is non-interactive", () => {
    expect(mixedStdout).toContain("Skipping debug REPL because stdin/stdout is not interactive.");
    expect(mixedStdout).toContain("RESULTS:false:false");
    expect(mixedStdout).not.toContain("Entering debug REPL");
  });

  test("escapes terminal control characters in the failed flow name", () => {
    expect(hostileFlowNameStdout).toContain(
      'Entering debug REPL for failed flow "bad\\u001b[31m\\nname" on web.',
    );
    expect(hostileFlowNameStdout).not.toContain('failed flow "bad\u001b[31m');
  });
});
