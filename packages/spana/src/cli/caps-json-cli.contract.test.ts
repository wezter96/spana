import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function requireResult(result: CliResult | undefined): CliResult {
  if (!result) throw new Error("missing CLI result");
  return result;
}

describe("--caps-json CLI parsing contracts", () => {
  let workDir: string | undefined;
  let emptyCapsResult: CliResult | undefined;

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "spana-caps-json-cli-"));
    writeFileSync(join(workDir, "spana.config.ts"), "export default {};\n");
    const cliEntry = resolve(import.meta.dirname, "index.ts");
    const run = spawnSync("bun", [cliEntry, "test", "--caps-json", ""], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (run.error) throw run.error;
    emptyCapsResult = { status: run.status, stdout: run.stdout, stderr: run.stderr };
  }, 30_000);

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test("an explicitly empty value is validated instead of becoming a flow path", () => {
    const result = requireResult(emptyCapsResult);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Invalid JSON in --caps-json flag.");
    expect(result.stdout).not.toContain("No flow files found.");
  });
});
