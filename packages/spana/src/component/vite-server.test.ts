import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startComponentServer, type ComponentServer } from "./vite-server.js";

function get(
  origin: string,
  path: string,
  host?: string,
): Promise<{ status: number; body: string }> {
  const url = new URL(origin);
  return new Promise((done, fail) => {
    const req = http.request(
      { host: url.hostname, port: url.port, path, headers: host ? { host } : {} },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => done({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", fail);
    req.end();
  });
}

describe("component server without Vite", () => {
  const outer = mkdtempSync(join(tmpdir(), "spana-ct-server-"));
  const rootDir = join(outer, "root");
  let server: ComponentServer;

  beforeAll(async () => {
    mkdirSync(rootDir);
    writeFileSync(join(rootDir, "a.js"), "export default 1;");
    writeFileSync(join(outer, "secret.txt"), "secret");
    server = await startComponentServer({ rootDir, viteConfig: false });
  });
  afterAll(async () => {
    await server.dispose();
    rmSync(outer, { recursive: true, force: true });
  });

  test("serves rootDir files and registered entries", async () => {
    expect(server.mode).toBe("static");
    expect(await get(server.origin, "/a.js")).toEqual({ status: 200, body: "export default 1;" });
    server.register("7", { html: "<p>h</p>", module: "export {};" });
    expect((await get(server.origin, "/@spana-ct/harness.html?id=7")).body).toBe("<p>h</p>");
    expect((await get(server.origin, "/@spana-ct/mount.js?id=7")).body).toBe("export {};");
  });

  test("refuses paths outside rootDir and foreign Host headers", async () => {
    expect((await get(server.origin, "/%2e%2e/secret.txt")).status).toBe(404);
    expect((await get(server.origin, "/a.js", "attacker.example")).status).toBe(403);
    expect(() => server.fileUrl(join(outer, "secret.txt"))).toThrow("outside rootDir");
  });
});
