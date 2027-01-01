import { describe, expect, test } from "bun:test";
import { migratePlaywrightConfig, migratePlaywrightTestSource } from "./playwright-migrator.js";

const header = 'import { test, expect } from "@playwright/test";\n';
const transpiler = new Bun.Transpiler({ loader: "ts" });
function convert(source: string) {
  const result = migratePlaywrightTestSource(header + source, "checkout.spec.ts");
  transpiler.transformSync(result.code);
  return result;
}

describe("Playwright configuration", () => {
  test("inlines safe environment defaults and viewport settings without copying the preamble", () => {
    const result = migratePlaywrightConfig(
      `
      const baseURL = process.env.TEST_URL || "http://localhost:3000";
      const workers = Number(process.env.WORKERS || 4);
      export default defineConfig({workers, use: {baseURL, viewport: {width: 900, height: 600}}});`,
      "playwright.config.ts",
    );
    expect(result.code).toContain('url: process.env.TEST_URL || "http://localhost:3000"');
    expect(result.code).toContain("workers: Number(process.env.WORKERS || 4)");
    expect(result.code).toContain("viewport: { width: 900, height: 600 }");
    expect(result.todos).toEqual([]);
  });

  test("maps static config, server and projects and calls out browser engine requirements", () => {
    const result = migratePlaywrightConfig(
      `import { defineConfig, devices } from "@playwright/test";
      export default defineConfig({
        testDir: "./tests", timeout: 15_000, retries: process.env.CI ? 2 : 0, workers: 4,
        use: { baseURL: "http://localhost:3000", actionTimeout: 2500, trace: "on" },
        webServer: { command: "bun run dev --flag='a,b'", url: "http://localhost:3000", reuseExistingServer: !process.env.CI },
        projects: [
          { name: "chromium" }, { name: "ff", use: { browserName: "firefox" } },
          { name: "webkit", use: { ...devices["Desktop Safari"] } },
        ],
        reporter: "dot",
      });`,
      "playwright.config.ts",
    );
    expect(result.flowTimeout).toBe("15_000");
    expect(result.code).toContain('import { defineConfig } from "spana-test"');
    expect(result.code).toContain('apps: { web: { url: "http://localhost:3000" } }');
    expect(result.code).toContain('flowDir: "./tests"');
    expect(result.code).toContain("workers: 4, retries: process.env.CI ? 2 : 0, waitTimeout: 2500");
    expect(result.code).toContain(
      `command: "bun run dev --flag='a,b'", url: "http://localhost:3000"`,
    );
    expect(result.code).toContain('name: "ff", browser: "firefox"');
    expect(result.code).toContain('webkit with engine: "playwright"');
    expect(result.code).toContain("TODO(spana-migrate): Map Playwright option use.trace");
    expect(result.todos.some((todo) => todo.reason.includes("reporter"))).toBe(true);
    expect(migratePlaywrightConfig(result.code, "spana.config.ts").changed).toBe(false);
    transpiler.transformSync(result.code);
  });

  test("never copies unbound values or runs input", () => {
    const { code, todos } = migratePlaywrightConfig(
      "export default defineConfig({workers: compute(), use: {baseURL: server.url}, retries: 0})",
      "playwright.config.mjs",
    );
    expect(code).not.toContain("compute()");
    expect(code).toContain("retries: 0");
    expect(todos).toHaveLength(2);
  });
});

describe("Playwright flows", () => {
  test("creates a discoverable single flow and imports exactly its selectors", () => {
    const result = convert(`test("checkout", async ({ page }) => {
  await page.goto("/cart");
  const cart = page.getByTestId("cart");
  await cart.locator(".product").nth(2).getByRole("button", { name: /buy( now)?/i }).click();
  await page.getByLabel("Email").fill("a,b");
  await page.getByPlaceholder("Search").clear();
  await expect(page.getByText("Done", { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(/done$/);
});`);
    expect(result.code).toContain(
      'import { flow, byCss, within, nth, byRole, byLabel, byPlaceholder } from "spana-test"',
    );
    expect(result.code).toContain('export default flow("checkout", async ({ app, expect })');
    expect(result.code).toContain('app.openLink("/cart")');
    expect(result.code).toContain('const cart = { testID: "cart" }');
    expect(result.code).toContain(
      'app.tap(within(nth(within(cart, byCss(".product")), 2), byRole("button", { name: /buy( now)?/i })))',
    );
    expect(result.code).toContain('app.fill(byLabel("Email"), "a,b")');
    expect(result.code).toContain('app.clear(byPlaceholder("Search"))');
    expect(result.code).toContain('expect(nth({ text: "Done", exact: true }, 0)).toBeVisible()');
    expect(result.code).toContain("expect.toHaveURL(/done$/)");
    expect(result).toMatchObject({
      changed: true,
      flowsConverted: 1,
      locatorsConverted: 8,
      actionsConverted: 4,
      assertionsConverted: 2,
      todos: [],
    });
  });

  test("uses suite builders for hooks, nested suites and modifiers", () => {
    const result = convert(`test.beforeEach(async ({page}) => page.goto("/"));
test.describe("group", () => {
  test.skip("later", async () => {});
  test.only("now", async ({ page }) => { await page.locator("a").hover(); });
  test.describe("next", () => { test.fixme("broken", async () => {}); });
});
test.afterEach(async ({ page }) => { await page.screenshot(); });`);
    expect(result.code).toContain('export default suite("checkout", (s) => {');
    expect(result.code).toContain('s.beforeEach(async ({ app }) => { await app.openLink("/")');
    expect(result.code).toContain('s.suite("group", (s) => {');
    expect(result.code).toContain('s.skip("later"');
    expect(result.code).toContain('s.only("now"');
    expect(result.code).toContain('s.fixme("broken"');
    expect(result.code).toContain("s.afterEach(async ({ app })");
    expect(result.flowsConverted).toBe(3);
    expect(result.todos).toEqual([]);
  });

  test("preserves declarations between flows, import aliases, and commonJS specs", () => {
    const source = `const { test: it, expect: check } = require('@playwright/test');
it.only("first", async ({page: p}) => { await check(p.getByTestId('ok')).not.toBeHidden(); });
const title = "second";
it.fixme(title, async () => {});
it.skip("third", async () => {});`;
    const { code } = migratePlaywrightTestSource(source, "example.test.cjs");
    expect(code).toContain('flow.only("first", async ({ expect })');
    expect(code).toContain("expect({ testID: 'ok' }).not.toBeHidden()");
    expect(code).toContain('const title = "second"');
    expect(code).toContain("flow.fixme(title");
    expect(code).toContain('flow.skip("third"');
    expect(code).toContain("export default [migrated1, migrated2, migrated3]");
    transpiler.transformSync(code);
  });

  test("maps keyboard, input, browser, network and clock actions", () => {
    const calls = [
      ['page.check("#yes")', 'app.check(byCss("#yes"))'],
      ['page.locator("#no").uncheck()', 'app.uncheck(byCss("#no"))'],
      [
        'page.locator("#a").press("Enter")',
        'app.focus(byCss("#a")).then(() => app.pressKey("Enter"))',
      ],
      [
        'page.type("#a", "abc", { delay: 50 })',
        'app.focus(byCss("#a")).then(() => app.type("abc", { delay: 50 }))',
      ],
      [
        'page.selectOption("select", { label: "F" })',
        'app.selectOption(byCss("select"), { label: "F" })',
      ],
      ["page.waitForURL(/end$/, {timeout: 200})", "app.waitForURL(/end$/, {timeout: 200})"],
      [
        'page.screenshot({path: "a.png", fullPage: true})',
        'app.takeScreenshot("a.png", { fullPage: true })',
      ],
      [
        'page.route("**/api", route => route.fulfill({ json: [1,2] }))',
        'app.route("**/api", route => route.fulfill({ json: [1,2] }))',
      ],
      ["page.evaluate((x) => ({ a: x, b: 2 }), 42)", "app.evaluate((x) => ({ a: x, b: 2 }), 42)"],
      [
        "page.setViewportSize({ width: 800, height: 640 })",
        "app.setViewport({ width: 800, height: 640 })",
      ],
      ["page.clock.install({ time: new Date(0) })", "app.clock.install({ time: new Date(0) })"],
      ["page.clock.fastForward(1_000)", "app.clock.fastForward(1_000)"],
    ] as const;
    const result = convert(
      `test("forms", async ({ page }) => { ${calls.map(([input]) => "await " + input + ";").join("\n")} });`,
    );
    expect(result.todos).toEqual([]);
    expect(result.actionsConverted).toBe(calls.length);
    for (const [, output] of calls) expect(result.code).toContain(output);
  });

  test("preserves all compatible assertion variants", () => {
    const assertions = [
      "toBeVisible()",
      "not.toBeHidden()",
      "toHaveText(/a,b/)",
      'toContainText("A")',
      'toHaveValue("A")',
      "toBeEnabled()",
      "toBeDisabled()",
      'toHaveAttribute("href", /x/)',
      "toHaveCount(2)",
      "toBeChecked()",
    ];
    const result = convert(`test("assert", async ({page}) => {
      ${assertions.map((a) => `await expect(page.locator("input")).${a};`).join("\n")}
    });`);
    expect(result.assertionsConverted).toBe(assertions.length);
    for (const assertion of assertions)
      expect(result.code).toContain(`expect(byCss("input")).${assertion}`);
    expect(result.todos).toEqual([]);
  });

  test("does not rewrite regexes, comments, escaped quotes, nested templates or browser-side code", () => {
    const literal = 'const msg = `outer ${`inner ${ /[{}]/.test("}") }`} page.goto("x")`;';
    const lines = [
      '// page.goto("fake")',
      '/* test("not a test", () => { */',
      literal,
      String.raw`const re = /page\.click\(["/)]/ig;`,
      String.raw`const quote = "quoted \\" + 'page.locator("a")';`,
      "const n = 30 / 2 / 3;",
    ];
    const result = convert(`test("real", async ({page}) => {
      ${lines.join("\n")}
      await page.evaluate(() => { const page = { click: () => 1 }; return page.click(); });
      await page /* here */ .getByRole("link", { name: /[/,()]/ }).click();
    });`);
    for (const line of lines) expect(result.code).toContain(line);
    expect(result.code).toContain("return page.click();");
    expect(result.code).toContain("/* here */");
    expect(result.actionsConverted).toBe(2);
    expect(result.todos).toEqual([]);
  });

  test("keeps actionable diagnostics on original lines for unsupported fixtures, calls and options", () => {
    const result = convert(`test.use({ storageState: "login.json" });
test("unknown", async ({page, request, context, browser}) => {
  await page.video();
  await request.get("/");
  await expect(page.getByRole("list")).toHaveText(["one"]);
  await page.goto("/");
});`);
    expect(result.todos.map((t) => t.line)).toEqual([2, 3, 3, 3, 4, 5, 6]);
    for (const todo of result.todos) {
      expect(todo.snippet.length).toBeGreaterThan(0);
      expect(result.code).toContain("// TODO(spana-migrate): " + todo.reason);
    }
    expect(result.code).toContain('throw new Error("Incomplete Playwright migration")');
    expect(result.code).toContain('app.openLink("/")');
    expect(result.code).not.toContain("import { flow, byRole");
  });

  test("unrelated tests and mentions of Playwright are untouched", () => {
    const source = `import { test } from "bun:test"; // import { test } from "@playwright/test"
test("mentions @playwright/test", () => {});`;
    expect(migratePlaywrightTestSource(source, "unit.test.ts")).toMatchObject({
      changed: false,
      code: source,
    });
  });

  test("retains frame scopes and awaits scalar and URL checks", () => {
    const result = convert(`test("calculator", async ({ /* browser fixture */ page }) => {
      const frame = page.frameLocator("#calc");
      await frame.getByTestId("loan").fill("100");
      await expect(frame.getByTestId("answer")).toHaveText("4");
      const theme = await page.evaluate(() => "dark");
      expect(theme).not.toBe("light");
      expect(page.url()).toContain("/calculator");
    });`);
    expect(result.code).toContain('app.fill(inFrame(frame, { testID: "loan" }), "100")');
    expect(result.code).toContain('expect(inFrame(frame, { testID: "answer" })).toHaveText("4")');
    expect(result.code).toContain('await expect.poll(() => theme).not.toBe("light")');
    expect(result.code).toContain('await expect.toHaveURL("/calculator")');
    expect(result.todos).toEqual([]);
  });

  test("adapts option overloads and flags two-argument route handlers", () => {
    const result = convert(`test("options", async ({ page }) => {
      const path = "snapshot.png";
      await page.screenshot({path});
      await expect(page.getByText("total")).toContainText(/USD/);
      await expect(page.locator("a")).toHaveAttribute("href", {timeout: 200});
      await page.route("**", (route, request) => route.continue());
    });`);
    expect(result.code).toContain("app.takeScreenshot(path)");
    expect(result.code).toContain("toMatchText(/USD/)");
    expect(result.code).toContain('toHaveAttribute("href", undefined, {timeout: 200})');
    expect(result.todos.map((t) => t.reason)).toEqual(["Convert page.route manually."]);
  });

  test("keeps unsupported fixture extensions as reviewable, disabled files", () => {
    const result = convert('const custom = test.extend({}); custom("test", async () => {});');
    expect(result.code).toContain("export default flow.fixme(");
    expect(result.code).toContain("// const custom = test.extend");
    expect(result.todos[0]?.reason).toContain("test.extend");
    expect(result.flowsConverted).toBe(0);
    expect(migratePlaywrightTestSource(result.code, "checkout.flow.ts").changed).toBe(false);
  });
});

describe("config literal adversarial boundaries", () => {
  test("rejects zero ternary fallbacks for non-retries keys but accepts them for retries", () => {
    const workers = migratePlaywrightConfig(
      "export default defineConfig({workers: process.env.CI ? 2 : 0})",
      "playwright.config.ts",
    );
    expect(workers.code).not.toContain("workers: process.env.CI");
    expect(workers.todos.some((t) => t.reason.includes("workers"))).toBe(true);

    const retries = migratePlaywrightConfig(
      "export default defineConfig({retries: process.env.CI ? 2 : 0})",
      "playwright.config.ts",
    );
    expect(retries.code).toContain("retries: process.env.CI ? 2 : 0");
  });

  test("accepts numeric separators and rejects non-numeric or zero Number() env defaults", () => {
    const separators = migratePlaywrightConfig(
      "export default defineConfig({workers: 1_0, timeout: 15_000})",
      "playwright.config.ts",
    );
    expect(separators.code).toContain("workers: 1_0");

    const zeroDefault = migratePlaywrightConfig(
      "export default defineConfig({workers: Number(process.env.WORKERS || 0)})",
      "playwright.config.ts",
    );
    expect(zeroDefault.code).not.toContain("Number(process.env.WORKERS");
    expect(zeroDefault.todos.some((t) => t.reason.includes("workers"))).toBe(true);

    const nonzero = migratePlaywrightConfig(
      "export default defineConfig({workers: Number(process.env.WORKERS ?? 3)})",
      "playwright.config.ts",
    );
    expect(nonzero.code).toContain("workers: Number(process.env.WORKERS ?? 3)");
  });

  test("maps CI booleans exactly and rejects dynamic booleans", () => {
    const ci = migratePlaywrightConfig(
      "export default defineConfig({use: {headless: process.env.CI}})",
      "playwright.config.ts",
    );
    expect(ci.code).toContain("Boolean(process.env.CI)");
    const negated = migratePlaywrightConfig(
      "export default defineConfig({use: {headless: !process.env.CI}})",
      "playwright.config.ts",
    );
    expect(negated.code).toContain("headless: !process.env.CI");

    const dynamic = migratePlaywrightConfig(
      "export default defineConfig({fullyParallel: isCi()})",
      "playwright.config.ts",
    );
    expect(dynamic.code).not.toContain("isCi()");
  });

  test("never interpolates template literals or concatenations into migrated strings", () => {
    const result = migratePlaywrightConfig(
      'export default defineConfig({use: {baseURL: `http://localhost:${3000}`}, testDir: "./a" + "./b"})',
      "playwright.config.ts",
    );
    expect(result.code).not.toContain("${3000}");
    expect(result.code).not.toContain('"./a" +');
    expect(result.todos.length).toBeGreaterThanOrEqual(2);
  });

  test("reports exact todo line numbers for multiline configs", () => {
    const result = migratePlaywrightConfig(
      'const x = 1;\n\n\nexport default defineConfig({\n  testDir: "./tests",\n  reporter: compute(),\n});',
      "playwright.config.ts",
    );
    const reporterTodo = result.todos.find((t) => t.reason.includes("reporter"));
    expect(reporterTodo?.line).toBe(6);
  });

  test("warns instead of crashing on non-object and missing defineConfig shapes", () => {
    const array = migratePlaywrightConfig("export default defineConfig([1, 2])", "pw.config.ts");
    expect(array.todos.length).toBeGreaterThan(0);
    const missing = migratePlaywrightConfig("export const x = 1;", "pw.config.ts");
    expect(missing.todos.some((t) => t.reason.includes("defineConfig"))).toBe(true);
    expect(migratePlaywrightConfig(missing.code, "pw.config.ts").changed).toBe(false);
  });
});
