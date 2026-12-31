import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { loadCustomReporter } from "./test-command-reporters.js";
import { rejectionOf } from "../testing/rejection-of.js";

const tmpDir = resolve(import.meta.dir, "__test-reporters__");

function setup() {
  mkdirSync(tmpDir, { recursive: true });
}

function cleanup() {
  rmSync(tmpDir, { recursive: true, force: true });
}

describe("custom reporter loading", () => {
  test("loads a reporter object from a module path", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "object-reporter.ts");
    writeFileSync(reporterPath, `export default { onRunComplete(summary) { /* noop */ } };`);

    const reporter = await loadCustomReporter(reporterPath, tmpDir);
    expect(reporter).toBeDefined();
    expect(typeof reporter.onRunComplete).toBe("function");
    cleanup();
  });

  test("loads a reporter factory function from a module path", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "factory-reporter.ts");
    writeFileSync(
      reporterPath,
      `export default function(opts) { return { onRunComplete(summary) {} }; };`,
    );

    const reporter = await loadCustomReporter(reporterPath, tmpDir);
    expect(reporter).toBeDefined();
    expect(typeof reporter.onRunComplete).toBe("function");
    cleanup();
  });

  test("throws on missing module", async () => {
    await rejectionOf(loadCustomReporter("./nonexistent-reporter.ts", "/tmp"));
  });

  test("throws on module with no default export", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "bad-reporter.ts");
    writeFileSync(reporterPath, `export const foo = 42;`);

    expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toMatch(/default export/);
    cleanup();
  });

  test("rejects factories that do not return reporter objects", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "invalid-factory-reporter.ts");
    writeFileSync(reporterPath, `export default () => ({ notAReporter: true });`);

    expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toBe(
      'Custom reporter "' +
        reporterPath +
        '" factory must return a Reporter object with onRunComplete().',
    );
    cleanup();
  });

  test("rejects non-reporter default exports with their runtime type", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "primitive-reporter.ts");
    writeFileSync(reporterPath, `export default 42;`);

    expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toBe(
      'Custom reporter "' +
        reporterPath +
        '" default export must be a Reporter object or factory function, got number.',
    );
    cleanup();
  });

  test("rejects reporter objects whose completion hook is not callable", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "invalid-hook-reporter.ts");
    writeFileSync(reporterPath, `export default { onRunComplete: 42 };`);

    expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toContain(
      "default export must be a Reporter object or factory function",
    );
    cleanup();
  });

  test("wraps factory failures with the reporter module context", async () => {
    setup();
    const reporterPath = resolve(tmpDir, "throwing-factory-reporter.ts");
    writeFileSync(reporterPath, `export default () => { throw new Error("factory exploded"); };`);

    expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toBe(
      'Custom reporter "' + reporterPath + '" factory threw: factory exploded',
    );
    cleanup();
  });

  test("rejects null and object defaults without callable completion hooks", async () => {
    setup();
    const cases: Array<readonly [string, string]> = [
      ["null-reporter.ts", "export default null;"],
      ["empty-object-reporter.ts", "export default {};"],
    ];
    for (const [name, source] of cases) {
      const reporterPath = resolve(tmpDir, name);
      writeFileSync(reporterPath, source);
      expect(await rejectionOf(loadCustomReporter(reporterPath, tmpDir))).toContain(
        "default export must be a Reporter object or factory function",
      );
    }
    cleanup();
  });
});
