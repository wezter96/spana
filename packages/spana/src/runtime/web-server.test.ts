import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateFreePort } from "../core/port-allocator.js";
import {
  checkServerReady,
  isHttpUrlReady,
  isTcpPortOpen,
  startWebServer,
  startWebServers,
} from "./web-server.js";
import { rejectionOf } from "../testing/rejection-of.js";

describe("webServer auto-boot lifecycle", () => {
  it("spawns a local HTTP server, polls until ready, and shuts it down cleanly", async () => {
    const port = await allocateFreePort(18100);
    const url = `http://127.0.0.1:${port}/health`;
    const script = `const http = require('node:http'); const s = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }); s.listen(${port}, '127.0.0.1');`;

    const running = await startWebServer(
      {
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
        url,
        timeout: 10_000,
        reuseExistingServer: false,
      },
      { pollIntervalMs: 50 },
    );

    expect(running.reused).toBe(false);
    expect(running.url).toBe(url);
    expect(await isHttpUrlReady(url)).toBe(true);
    expect(await isTcpPortOpen(port)).toBe(true);

    await running.stop();
    expect(await isTcpPortOpen(port)).toBe(false);
  });

  it("reuses an already-running server when reuseExistingServer is true", async () => {
    const port = await allocateFreePort(18200);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end("existing");
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    try {
      const running = await startWebServer(
        {
          command: "echo should-not-run && exit 1",
          url: `http://127.0.0.1:${port}`,
          reuseExistingServer: true,
        },
        { isCI: false },
      );
      expect(running.reused).toBe(true);
      await running.stop();
      expect(await isTcpPortOpen(port)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails fast if the server command exits before becoming ready and rolls back earlier servers", async () => {
    const port1 = await allocateFreePort(18300);
    const port2 = await allocateFreePort(18350);
    const script1 = `const http = require('node:http'); http.createServer((_, r) => { r.writeHead(200); r.end('ok'); }).listen(${port1}, '127.0.0.1');`;

    expect(
      await rejectionOf(
        startWebServers(
          [
            {
              command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script1)}`,
              port: port1,
              reuseExistingServer: false,
            },
            {
              command: `${JSON.stringify(process.execPath)} -e "process.exit(2)"`,
              port: port2,
              reuseExistingServer: false,
            },
          ],
          { pollIntervalMs: 50 },
        ),
      ),
    ).toMatch(/exited before/);

    expect(await isTcpPortOpen(port1)).toBe(false);
  });

  it("honors ignoreHTTPSErrors for client errors but still rejects server errors", async () => {
    const port = await allocateFreePort(18400);
    const server = createServer((req, res) => {
      res.writeHead(req.url === "/server-error" ? 500 : 404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    try {
      const clientErrorUrl = `http://127.0.0.1:${port}/missing`;
      const serverErrorUrl = `http://127.0.0.1:${port}/server-error`;
      expect(await checkServerReady({ command: "unused", url: clientErrorUrl })).toBe(false);
      expect(
        await checkServerReady({ command: "unused", url: clientErrorUrl, ignoreHTTPSErrors: true }),
      ).toBe(true);
      expect(
        await checkServerReady({ command: "unused", url: serverErrorUrl, ignoreHTTPSErrors: true }),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects malformed ports, URLs, and timing inputs before spawning", async () => {
    for (const port of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 65_536]) {
      expect(
        await rejectionOf(startWebServer({ command: "echo ok", port }, { pollIntervalMs: 1 })),
      ).toContain("webServer.port must be an integer between 1 and 65535");
    }

    for (const url of ["not a url", "ftp://example.test"]) {
      expect(
        await rejectionOf(startWebServer({ command: "echo ok", url }, { pollIntervalMs: 1 })),
      ).toContain("webServer.url must");
    }

    for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        await rejectionOf(
          startWebServer({ command: "echo ok", port: 1, timeout }, { pollIntervalMs: 1 }),
        ),
      ).toContain("webServer.timeout must be a non-negative finite number");
    }

    for (const gracefulShutdownMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        await rejectionOf(
          startWebServer(
            { command: "echo ok", port: 1, gracefulShutdownMs },
            { pollIntervalMs: 1 },
          ),
        ),
      ).toContain("webServer.gracefulShutdownMs must be a non-negative finite number");
    }

    for (const pollIntervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        await rejectionOf(startWebServer({ command: "echo ok", port: 1 }, { pollIntervalMs })),
      ).toContain("webServer pollIntervalMs must be a positive finite number");
    }
  });

  it("isolates spawned server environment except explicit inherit keys and config env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spana-web-server-env-"));
    const output = join(dir, "env.json");
    const port = await allocateFreePort(18500);
    process.env["SPANA_WEB_SERVER_FORWARD"] = "forwarded";
    process.env["SPANA_WEB_SERVER_DROP"] = "dropped";
    try {
      const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ forward: process.env.SPANA_WEB_SERVER_FORWARD, drop: process.env.SPANA_WEB_SERVER_DROP, custom: process.env.SPANA_WEB_SERVER_CUSTOM, path: process.env.PATH })); require('node:http').createServer((_, r) => r.end('ok')).listen(${port}, '127.0.0.1');`;
      const running = await startWebServer(
        {
          command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
          port,
          inheritEnv: false,
          inheritEnvKeys: ["SPANA_WEB_SERVER_FORWARD"],
          env: { SPANA_WEB_SERVER_CUSTOM: "custom" },
          reuseExistingServer: false,
        },
        { pollIntervalMs: 20 },
      );

      expect(JSON.parse(readFileSync(output, "utf-8"))).toEqual({
        forward: "forwarded",
        custom: "custom",
      });
      await running.stop();
    } finally {
      delete process.env["SPANA_WEB_SERVER_FORWARD"];
      delete process.env["SPANA_WEB_SERVER_DROP"];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
