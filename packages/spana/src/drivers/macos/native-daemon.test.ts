import { describe, expect, test } from "bun:test";
import { spawnMacNativeDaemonClient } from "./native-daemon.js";

const MOCK_DAEMON_JS = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.op === "ping") process.stdout.write(JSON.stringify({ id: req.id, ok: true, pong: true }) + "\\n");
  else if (req.op === "batch") process.stdout.write(JSON.stringify({ id: req.id, ok: true, steps: req.ops.map((o) => ({ command: o.op, status: "passed", durationMs: 0.1 })) }) + "\\n");
  else process.stdout.write(JSON.stringify({ id: req.id, ok: true, op: req.op }) + "\\n");
});
`;

describe("macOS persistent native daemon protocol", () => {
  test("handles ping, tap, and batch over one persistent stdio process", async () => {
    const client = spawnMacNativeDaemonClient(process.execPath, ["-e", MOCK_DAEMON_JS], 5_000);
    try {
      const ping = await client.request<{ ok: boolean; pong: boolean }>({ op: "ping" });
      expect(ping.ok).toBe(true);
      expect(ping.pong).toBe(true);
      const tap = await client.request<{ ok: boolean; op: string }>({ op: "tap", x: 100, y: 200 });
      expect(tap.ok).toBe(true);
      const batch = await client.request<{ ok: boolean; steps: unknown[] }>({
        op: "batch",
        ops: [
          { op: "tap", x: 10, y: 20 },
          { op: "type", text: "hi" },
        ],
      });
      expect(batch.ok).toBe(true);
      expect(batch.steps).toHaveLength(2);
    } finally {
      await client.close();
    }
  });
});
