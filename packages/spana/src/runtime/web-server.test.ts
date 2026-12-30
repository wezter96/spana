import { describe, expect, it } from "bun:test";
import { createServer } from "node:http";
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
});
