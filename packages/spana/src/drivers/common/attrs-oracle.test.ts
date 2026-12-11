import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseAttributes } from "./xml-tokenizer.js";

// Built by `bun run lean:verify` (verification/lean). CI without a Lean toolchain skips.
const oraclePath = join(
  import.meta.dir,
  "../../../../../verification/lean/.lake/build/bin/attrs-oracle",
);
const UNIT = "\u241F";
const RECORD = "\u241E";

describe.skipIf(!existsSync(oraclePath))("Lean attribute oracle", () => {
  let oracleOutput = "";
  let oracleExit = 1;

  beforeAll(async () => {
    const proc = Bun.spawn([oraclePath], { stdout: "pipe", stderr: "inherit" });
    oracleOutput = await new Response(proc.stdout).text();
    oracleExit = await proc.exited;
  });

  test("parseAttributes agrees with the verified Lean model", () => {
    expect(oracleExit).toBe(0);

    const lines = oracleOutput.split("\n");
    if (lines.at(-1) === "") lines.pop();
    expect(lines.length).toBeGreaterThan(0);

    for (const line of lines) {
      const [input = "", ...fields] = line.split(UNIT);
      const expected = fields.map((field) => {
        const [key = "", ...value] = field.split(RECORD);
        return [key, value.join(RECORD)] as const;
      });
      expect(Object.fromEntries(expected)).toEqual({ ...parseAttributes(input) });
    }
  });
});
