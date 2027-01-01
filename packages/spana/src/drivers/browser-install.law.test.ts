import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { powershellExpandArchiveCommand } from "./browser-install.js";

function parseSingleQuotedPowerShellArgs(command: string): string[] {
  const args: string[] = [];
  let current: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (current === null) {
      if (char === "'") current = "";
      continue;
    }
    if (char !== "'") {
      current += char;
      continue;
    }
    if (command[i + 1] === "'") {
      current += "'";
      i += 1;
    } else {
      args.push(current);
      current = null;
    }
  }
  return args;
}

describe("browser install PowerShell quoting laws", () => {
  test("single-quoted archive paths round-trip arbitrary adversarial input", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (zipPath, into) => {
        const command = powershellExpandArchiveCommand(zipPath, into);
        expect(parseSingleQuotedPowerShellArgs(command)).toEqual([zipPath, into]);
      }),
    );
  });
});
