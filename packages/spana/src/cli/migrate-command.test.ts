import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadTestSource } from "../core/runner.js";
import { loadConfig } from "./config-loader.js";
import { runMigrateCommand } from "./migrate-command.js";

let dir = "";
const spec = `import { test, expect } from "@playwright/test";
test("sign in", async ({page}) => { await page.goto("/login"); await expect(page.getByRole("button")).toBeVisible(); });
test.skip("offline", async () => {});`;
const config = `import {defineConfig} from "@playwright/test";
throw new Error("never import the source");
export default defineConfig({ testDir: "./e2e", use: {baseURL: "http://localhost:3000"}, workers: 3, timeout: 12_500 });`;
const path = (name: string) => join(dir, name);
const read = (file: string) => readFileSync(path(file), "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "spana-migrate-"));
  mkdirSync(path("e2e"));
  writeFileSync(path("playwright.config.mjs"), config);
  writeFileSync(path("e2e/login.spec.ts"), spec);
  writeFileSync(
    path("e2e/unrelated.test.js"),
    'import {test} from "bun:test"; test("other", () => {});',
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(args: string[], status = 0) {
  const lines: string[] = [];
  const result = runMigrateCommand(args, dir, (line) => lines.push(line));
  expect(result, lines.join("\n")).toBe(status);
  return lines.join("\n");
}

test("writes siblings by default, keeps inputs, skips existing output unless --overwrite", async () => {
  expect(cli([])).toContain("2 flows");
  expect(read("e2e/login.spec.ts")).toBe(spec);
  expect(read("playwright.config.mjs")).toBe(config);
  expect(existsSync(path("e2e/unrelated.flow.ts"))).toBe(false);
  // Load generated modules against the same lightweight API the CLI resolves.
  mkdirSync(path("node_modules/spana-test"), { recursive: true });
  writeFileSync(
    path("node_modules/spana-test/index.ts"),
    `export * from ${JSON.stringify(resolve(import.meta.dirname, "../flow-core.ts"))};`,
  );
  const loaded = await loadConfig({ cwd: dir });
  expect(loaded.config.apps?.web?.url).toBe("http://localhost:3000");
  expect(loaded.config.defaults?.workers).toBe(3);
  expect(loaded.config.execution?.web).toMatchObject({
    freshContextPerFlow: true,
    contextIsolation: "fresh",
    autoLaunch: false,
  });
  const flows = await loadTestSource(path("e2e/login.flow.ts"));
  expect(flows.map((flow) => flow.name)).toEqual(["sign in", "offline"]);
  expect(flows[0]?.config.timeout).toBe(12500);
  expect(flows[1]?.config.skip).toBe(true);
  writeFileSync(path("e2e/login.flow.ts"), "manual");
  writeFileSync(path("spana.config.ts"), "manual config");
  expect(cli(["--write"])).toContain("skipped");
  expect(read("e2e/login.flow.ts")).toBe("manual");
  expect(read("spana.config.ts")).toBe("manual config");
  cli(["--overwrite"]);
  expect(read("e2e/login.flow.ts")).toContain("app.openLink");
  expect(read("spana.config.ts")).toContain("defineConfig");
});

test("dry run performs no writes and reports counts, warning snippets and planned paths", () => {
  writeFileSync(path("e2e/unknown.test.mjs"), spec.replace("page.goto", "page.pause"));
  const report: unknown = JSON.parse(
    cli([".", "--from", "playwright", "--out", "preview", "--dry-run", "--json"]),
  );
  expect(report).toMatchObject({
    schemaVersion: 1,
    command: "migrate",
    success: true,
    data: {
      dryRun: true,
      flowsConverted: 4,
      locatorsConverted: 2,
      actionsConverted: 1,
      assertionsConverted: 2,
      todos: 1,
      files: expect.arrayContaining([
        expect.objectContaining({
          source: "e2e/unknown.test.mjs",
          status: "planned",
          todos: [
            expect.objectContaining({ line: 2, snippet: expect.stringContaining("page.pause") }),
          ],
        }),
      ]),
    },
  });
  expect(existsSync(path("preview"))).toBe(false);
  expect(existsSync(path("spana.config.ts"))).toBe(false);
  expect(existsSync(path("e2e/login.flow.ts"))).toBe(false);
});

test("mirrors test directories, ignores generated and dependency trees and honors --no-config", () => {
  for (const folder of ["node_modules", "dist", ".git", "generated"]) {
    mkdirSync(path(folder));
    writeFileSync(path(folder + "/ignore.spec.js"), spec);
  }
  writeFileSync(path("e2e/cart.test.js"), 'import "./helper.js";\n' + spec);
  cli(["--out", "generated", "--no-config", "--write"]);
  expect(read("generated/e2e/cart.flow.ts")).toContain("flow.skip");
  expect(read("generated/e2e/cart.flow.ts")).toContain('import "../../e2e/helper.js"');
  expect(read("generated/e2e/login.flow.ts")).not.toContain("settings");
  expect(existsSync(path("generated/spana.config.ts"))).toBe(false);
  for (const folder of ["node_modules", "dist", ".git", "generated"])
    expect(existsSync(path("generated/" + folder))).toBe(false);
  expect(existsSync(path("e2e/cart.flow.ts"))).toBe(false);
});

test("matches exact source extensions and reports same-root test discovery todos", () => {
  for (const name of [
    "alpha.test.tsx",
    "beta.spec.mts",
    "gamma.spec.cjs",
    "delta.spec.mjs",
    "epsilon.test.cts",
    "todo.test.ts",
  ]) {
    writeFileSync(path("e2e/" + name), spec);
  }
  for (const name of [
    "near.test.ts5",
    "near.spec.jsxbackup",
    "xplaywright.config.ts",
    "playwright.config.ts.bak",
  ]) {
    writeFileSync(path("e2e/" + name), spec);
  }
  mkdirSync(path("nested"));
  writeFileSync(path("nested/playwright.config.ts"), "export default {};\n");
  writeFileSync(path("nested/deep.spec.ts"), spec);

  const output = cli(["--dry-run", "--json"]);
  for (const name of [
    "alpha.test.tsx",
    "beta.spec.mts",
    "gamma.spec.cjs",
    "delta.spec.mjs",
    "epsilon.test.cts",
  ]) {
    expect(output).toContain(name);
  }
  for (const name of [
    "near.test.ts5",
    "near.spec.jsxbackup",
    "xplaywright.config.ts",
    "playwright.config.ts.bak",
  ]) {
    expect(output).not.toContain(name);
  }
  expect(output).toContain("nested/spana.config.ts");
  expect(output).toContain("Spana discovers .test.ts originals too");
});

test("preserves exact relative imports when writing sibling outputs", () => {
  mkdirSync(path("e2e/nested"));
  writeFileSync(path("e2e/helper.js"), "export const helper = true;\n");
  writeFileSync(path("e2e/imports.test.js"), 'import "./nested/../helper.js";\n' + spec);

  cli([]);
  expect(read("e2e/imports.flow.ts")).toContain('import "./nested/../helper.js";');
});

test("omits skipped file todos and conversion counts", () => {
  writeFileSync(
    path("e2e/pause.spec.ts"),
    'import {test} from "@playwright/test"; test("pause", async ({page}) => { await page.pause(); });',
  );
  const first = cli([]);
  expect(first).toContain("Convert page.pause manually.");

  const second = cli([]);
  expect(second).not.toContain("Convert page.pause manually.");
  const json: unknown = JSON.parse(cli(["--json"]));
  expect(json).toMatchObject({
    data: {
      flowsConverted: 0,
      actionsConverted: 0,
      assertionsConverted: 0,
      locatorsConverted: 0,
      todos: 0,
    },
  });
});

test("detects source collisions and refuses to overwrite a link to the original", () => {
  symlinkSync(path("e2e/login.spec.ts"), path("e2e/login.flow.ts"));
  expect(cli(["--overwrite", "--json"], 1)).toContain("Refusing to overwrite");
  expect(read("e2e/login.spec.ts")).toBe(spec);
  writeFileSync(path("e2e/login.test.ts"), spec);
  expect(cli(["--json"], 1)).toContain("Multiple sources");
  expect(existsSync(path("spana.config.ts"))).toBe(false);
});

test("shows usage and fails safely for unsupported or contradictory flags and missing targets", () => {
  expect(cli(["--help"])).toContain("--overwrite");
  for (const args of [["--dry-run", "--write"], ["--out"], ["--bad"], ["missing"]]) {
    expect(cli([...args, "--json"], 1)).toContain("MIGRATION_FAILED");
  }
  expect(existsSync(path("spana.config.ts"))).toBe(false);
});
