import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimViteCacheDir,
  startComponentServer,
  toViteImportPath,
  type ComponentServer,
} from "./vite-server.js";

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

  test("returns 404 for malformed percent-encoded paths", async () => {
    expect((await get(server.origin, "/%")).status).toBe(404);
    expect((await get(server.origin, "/%zz")).status).toBe(404);
    expect((await get(server.origin, "/a.js")).status).toBe(200);
  });
});

describe("toViteImportPath", () => {
  test.each([
    ["/repo/src/Btn.tsx", "/repo", "/src/Btn.tsx"],
    ["src/Btn.tsx", "/repo", "/src/Btn.tsx"],
    ["/other/Btn.tsx", "/repo", "/@fs/other/Btn.tsx"],
    ["../repo-sibling/Btn.tsx", "/repo", "/@fs/repo-sibling/Btn.tsx"],
    ["C:\\repo\\src\\Btn.tsx", "C:\\repo", "/src/Btn.tsx"],
    ["src\\Btn.tsx", "C:\\repo", "/src/Btn.tsx"],
    ["C:\\other\\Btn.tsx", "C:\\repo", "/@fs/C:/other/Btn.tsx"],
    ["D:\\lib\\Btn.tsx", "C:\\repo", "/@fs/D:/lib/Btn.tsx"],
    ["C:/repo/src/Btn.tsx", "c:\\REPO", "/src/Btn.tsx"],
    ["\\\\host\\share\\repo\\Btn.tsx", "\\\\host\\share\\repo", "/Btn.tsx"],
    ["\\\\host\\share\\lib\\Btn.tsx", "C:\\repo", "/@fs///host/share/lib/Btn.tsx"],
  ])("%s from %s → %s", (filePath, rootDir, url) => {
    expect(toViteImportPath(filePath, rootDir)).toBe(url);
  });

  test("a backslash in a POSIX file name is not a separator", () => {
    expect(toViteImportPath("/repo/a\\b.tsx", "/repo")).toBe("/a\\b.tsx");
  });
});

describe("claimViteCacheDir", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "spana-ct-cache-"));
  const shared = join(rootDir, "node_modules/.vite-spana-ct");
  afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

  test("one holder gets the shared cache; a concurrent claim gets a private one", async () => {
    const first = await claimViteCacheDir(rootDir);
    const second = await claimViteCacheDir(rootDir);
    expect(first.cacheDir).toBe(shared);
    expect(readFileSync(`${shared}.lock`, "utf8")).toBe(String(process.pid));
    expect(second.cacheDir).toBe(`${shared}-${process.pid}`);
    mkdirSync(second.cacheDir, { recursive: true });
    await second.release();
    expect(existsSync(second.cacheDir)).toBe(false);
    await first.release();
    expect(existsSync(`${shared}.lock`)).toBe(false);
    const again = await claimViteCacheDir(rootDir);
    expect(again.cacheDir).toBe(shared);
    await again.release();
  });

  test("a dead process's lock is cleared for the next claim", async () => {
    writeFileSync(`${shared}.lock`, "999999999");
    expect((await claimViteCacheDir(rootDir)).cacheDir).toBe(`${shared}-${process.pid}`);
    const next = await claimViteCacheDir(rootDir);
    expect(next.cacheDir).toBe(shared);
    await next.release();
  });
});
