import { describe, expect, test } from "bun:test";
import { spawnWindowsUiaDaemon } from "./uia-daemon.js";

const MOCK_PS_JS = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "batch") process.stdout.write(JSON.stringify({ id: req.id, ok: true, steps: req.ops.map((o) => ({ command: o.op, status: "passed", durationMs: 0.1 })) }) + "\\n");
  else process.stdout.write(JSON.stringify({ id: req.id, ok: true, op: req.op }) + "\\n");
});
`;

describe("Windows persistent UIA daemon protocol", () => {
  test("handles tap, type, and batch over persistent JSON-lines stdio", async () => {
    const client = spawnWindowsUiaDaemon(process.execPath, ["-e", MOCK_PS_JS], 5_000);
    try {
      const r1 = await client.request<{ ok: boolean; op: string }>({ op: "tap", x: 12, y: 24 });
      expect(r1.ok).toBe(true);
      const r2 = await client.request<{ ok: boolean; steps: unknown[] }>({
        op: "batch",
        ops: [
          { op: "tap", x: 1, y: 2 },
          { op: "key", key: "{ENTER}" },
        ],
      });
      expect(r2.ok).toBe(true);
      expect(r2.steps).toHaveLength(2);
    } finally {
      await client.close();
    }
  });
});
