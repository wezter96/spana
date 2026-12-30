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
      text: "Welcome",
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    },
  ],
};

function harnessScript(forceTty: boolean): string {
  return [
    `process.stdin.isTTY = ${String(forceTty)};`,
    `process.stdout.isTTY = ${String(forceTty)};`,
    'const { runDebugReplOnce } = await import("./src/core/debug-repl.ts");',
    'const { Effect } = await import("effect");',
    `const hierarchy = ${JSON.stringify(hierarchy)};`,
    "const context = {",
    '  app: { marker: "app-marker" },',
    "  expect: (selector) => ({ selector }),",
    "  driver: { dumpHierarchy: Effect.succeed(JSON.stringify(hierarchy)) },",
    '  error: new Error("boom"),',
    '  flowName: "checkout",',
    '  platform: "web",',
    "  parseHierarchy: (raw) => JSON.parse(raw),",
    "};",
    "const first = await runDebugReplOnce(context);",
    "const second = await runDebugReplOnce(context);",
    "console.log(`RESULTS:${first}:${second}`);",
  ].join("\n");
}

function runHarness(forceTty: boolean, input = ""): string {
  const result = spawnSync(process.execPath, ["-e", harnessScript(forceTty)], {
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
  'console.log("HIERARCHY:"+JSON.stringify((await hierarchy()).id))',
  'console.log("SELECTORS:"+JSON.stringify(await selectors()))',
  'console.log("BINDINGS:"+[platform,flowName,error.message,app.marker].join(","))',
  'console.log("EXPECT:"+JSON.stringify(expect({text:"Login"}).selector))',
  "help()",
  ".exit",
  "",
].join("\n");

let interactiveStdout = "";
let nonInteractiveStdout = "";

beforeAll(() => {
  interactiveStdout = runHarness(true, interactiveInput);
  nonInteractiveStdout = runHarness(false);
});

describe("runDebugReplOnce", () => {
  test("starts an interactive REPL with exact bindings, selector suggestions, help, and singleton semantics", () => {
    const stdout = interactiveStdout;

    expect(stdout).toContain('Entering debug REPL for failed flow "checkout" on web.');
    expect(stdout).toContain(
      "Available bindings: app, expect, driver, platform, flowName, error, hierarchy(), selectors(), help()",
    );
    expect(stdout).toContain('HIERARCHY:"root"');
    expect(stdout).toContain("BINDINGS:web,checkout,boom,app-marker");
    expect(stdout).toContain('EXPECT:{"text":"Login"}');
    expect(stdout).toContain("app        Promise-based app API with auto-waiting");
    expect(stdout).toContain(".exit      Leave the REPL");
    expect(stdout).toContain("RESULTS:true:false");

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
});
