import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rejectionOf } from "../testing/rejection-of.js";
import { assertValidStudioPort, startStudio } from "./server.js";

function boundStudioPort(studio: Awaited<ReturnType<typeof startStudio>>): number {
  const address = studio.server.address();
  if (!address || typeof address === "string") throw new Error("Studio server has no TCP port");
  return address.port;
}

describe("startStudio", () => {
  let root = "";
  let baseUrl = "";
  let port = 0;
  let studio: Awaited<ReturnType<typeof startStudio>>;
  let shutdownStudio: Awaited<ReturnType<typeof startStudio>>;
  let shutdownBaseUrl = "";
  let initialSigintListeners = 0;
  let initialSigtermListeners = 0;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "studio-server-"));
    const staticDir = join(root, "static");
    const secretPath = join(root, "secret.html");
    mkdirSync(staticDir);
    writeFileSync(secretPath, "SECRET");
    writeFileSync(join(staticDir, "index.html"), "INDEX");
    writeFileSync(join(staticDir, "local.js"), "console.log('local')");
    writeFileSync(join(staticDir, "style.css"), "body{}");
    writeFileSync(join(staticDir, "data.json"), "{}");
    writeFileSync(join(staticDir, "image.png"), "png");
    writeFileSync(join(staticDir, "image.svg"), "<svg />");
    writeFileSync(join(staticDir, "favicon.ico"), "ico");
    writeFileSync(join(staticDir, "archive.bin"), "bin");
    symlinkSync(secretPath, join(staticDir, "escape.html"));
    const artifactDir = join(root, "artifacts");
    mkdirSync(artifactDir);
    writeFileSync(join(artifactDir, "a b.mp4"), "abcdef");
    studio = await startStudio({
      port: 0,
      open: false,
      config: { artifacts: { outputDir: artifactDir } },
      staticDir,
    });
    port = boundStudioPort(studio);
    baseUrl = `http://127.0.0.1:${port}`;
    initialSigintListeners = process.listenerCount("SIGINT");
    initialSigtermListeners = process.listenerCount("SIGTERM");
    shutdownStudio = await startStudio({ port: 0, open: false, config: {} });
    shutdownBaseUrl = `http://127.0.0.1:${boundStudioPort(shutdownStudio)}`;
  });

  afterAll(async () => {
    await studio.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  test("accepts the full valid port range", () => {
    expect(() => assertValidStudioPort(0)).not.toThrow();
    expect(() => assertValidStudioPort(1)).not.toThrow();
    expect(() => assertValidStudioPort(65_535)).not.toThrow();
    expect(() => assertValidStudioPort(1.5)).toThrow(
      "Studio port must be an integer between 0 and 65535 (got 1.5)",
    );
    expect(() => assertValidStudioPort(-1)).toThrow(
      "Studio port must be an integer between 0 and 65535 (got -1)",
    );
  });

  test("rejects malformed ports before binding", async () => {
    expect(await rejectionOf(startStudio({ port: Number.NaN, open: false, config: {} }))).toBe(
      "Studio port must be an integer between 0 and 65535 (got NaN)",
    );
    expect(await rejectionOf(startStudio({ port: 65_536, open: false, config: {} }))).toBe(
      "Studio port must be an integer between 0 and 65535 (got 65536)",
    );
  });

  test("serves ephemeral-port static assets only to loopback hosts", async () => {
    const res = await fetch(`${baseUrl}/local.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/javascript");
    expect(await res.text()).toBe("console.log('local')");

    expect(
      (await fetch(`${baseUrl}/local.js`, { headers: { host: `evil.test:${port}` } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/local.js`, { headers: { origin: "http://evil.test" } })).status,
    ).toBe(403);
  });

  test("accepts case-insensitive loopback host names and matching loopback CORS origins", async () => {
    expect(
      (await fetch(`${baseUrl}/local.js`, { headers: { host: `LOCALHOST:${port}` } })).status,
    ).toBe(200);
    const preflight = await fetch(`${baseUrl}/local.js`, {
      method: "OPTIONS",
      headers: {
        origin: `http://127.0.0.1:${port}`,
        "access-control-request-method": "GET",
      },
    });
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(`http://127.0.0.1:${port}`);
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    const localhostPreflight = await fetch(`${baseUrl}/local.js`, {
      method: "OPTIONS",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        "access-control-request-method": "GET",
      },
    });
    expect(localhostPreflight.headers.get("Access-Control-Allow-Origin")).toBe(
      `http://localhost:${port}`,
    );
  });

  test("returns not found for unmatched RPC routes", async () => {
    expect((await fetch(`${baseUrl}/rpc`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/rpc/not-a-procedure`)).status).toBe(404);
  });

  test("streams configured artifacts with exact paths and byte ranges", async () => {
    const res = await fetch(`${baseUrl}/artifacts/a%20b.mp4`, {
      headers: { range: "bytes=1-3" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 1-3/6");
    expect(await res.text()).toBe("bcd");
    const traversal = await fetch(`${baseUrl}/artifacts/..%2Fsecret.html`);
    expect([403, 404].includes(traversal.status)).toBe(true);
    expect(await traversal.text()).not.toBe("SECRET");
  });

  test("serves exact static media types and SPA fallbacks", async () => {
    for (const [path, type] of [
      ["/local.js", "application/javascript"],
      ["/style.css", "text/css"],
      ["/data.json", "application/json"],
      ["/image.png", "image/png"],
      ["/image.svg", "image/svg+xml"],
      ["/favicon.ico", "image/x-icon"],
      ["/archive.bin", "application/octet-stream"],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe(type);
    }
    expect((await fetch(`${baseUrl}/index.html`)).headers.get("Content-Type")).toBe("text/html");
    expect(await (await fetch(`${baseUrl}/`)).text()).toBe("INDEX");
    expect(await (await fetch(`${baseUrl}/deep/client/route`)).text()).toBe("INDEX");
    expect((await fetch(`${baseUrl}/data.json`)).headers.get("Content-Type")).toBe(
      "application/json",
    );
  });

  test("programmatic shutdown is idempotent and removes signal listeners", async () => {
    expect((await fetch(`${shutdownBaseUrl}/artifacts/missing.mp4`)).status).toBe(404);
    expect(process.listenerCount("SIGINT")).toBe(initialSigintListeners + 1);
    expect(process.listenerCount("SIGTERM")).toBe(initialSigtermListeners + 1);
    await shutdownStudio.shutdown();
    await shutdownStudio.shutdown();
    expect(process.listenerCount("SIGINT")).toBe(initialSigintListeners);
    expect(process.listenerCount("SIGTERM")).toBe(initialSigtermListeners);
  });

  test("does not follow static symlinks outside the frontend root", async () => {
    const res = await fetch(`${baseUrl}/escape.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("INDEX");
  });

  test("rejects a missing explicit static root before listening", async () => {
    const missing = join(root, "missing-static");
    expect(
      await rejectionOf(startStudio({ port: 0, open: false, config: {}, staticDir: missing })),
    ).toContain("ENOENT");
  });
});
